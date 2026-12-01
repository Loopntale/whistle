import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { ARCHIVE_FILE_LIMIT, ARCHIVE_PATH, MAX_ARCHIVE_INTRO, archiveIdPattern, archivePinPattern, type ArchiveEntry, type ArchiveKind, type PlayArchiveDetails } from "../lib/archive-protocol.ts";
import { MAX_WORLD_TITLE, validateWorld } from "../lib/world.ts";
import { MAX_LIBRARY_SIZE } from "../lib/content-limits.ts";
import { authoredMaterialCount, MEETING_MATERIAL_LIMIT } from "../lib/meeting.ts";

const archiveId = (writer: string, workshop: string) => createHmac("sha256", writer).update(workshop).digest("hex");
const owns = (writer: string | undefined, workshop: string | undefined, id: string) => !!(writer && workshop && archiveId(writer, workshop) === id);
type StoredPage = { items: (Omit<ArchiveEntry, "owned"> & { workshop?: string })[]; cursor?: string };

class ArchiveError extends Error {
  status: number;
  constructor(status: number) { super(); this.status = status; }
}

const derivePinKey = promisify(scrypt);
async function pinVerifier(pin: string) {
  const salt = randomBytes(16).toString("hex");
  const key = await derivePinKey(pin, salt, 32) as Buffer;
  return salt + ":" + key.toString("hex");
}

async function matchesPin(pin: string, verifier: string | undefined, legacyPin: string | undefined) {
  if (verifier === undefined) {
    if (!legacyPin) throw new ArchiveError(503);
    const supplied = Buffer.from(pin), expected = Buffer.from(legacyPin);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }
  const parts = /^([0-9a-f]{32}):([0-9a-f]{64})$/.exec(verifier);
  if (!parts) throw new ArchiveError(502);
  const supplied = await derivePinKey(pin, parts[1], 32) as Buffer;
  return timingSafeEqual(supplied, Buffer.from(parts[2], "hex"));
}

async function readBody(request: IncomingMessage, limit: number) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") throw new ArchiveError(415);
  if (Number(request.headers["content-length"]) > limit) throw new ArchiveError(413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new ArchiveError(413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function parseJson(body: Buffer) {
  try { return JSON.parse(body.toString("utf8")); } catch { throw new ArchiveError(400); }
}

function archiveText(value: unknown, limit: number) {
  if (typeof value !== "string") throw new ArchiveError(422);
  const result = value.trim();
  if (!result || result.length > limit) throw new ArchiveError(422);
  return result;
}

async function readPlayChanges(request: IncomingMessage): Promise<Partial<PlayArchiveDetails>> {
  const data: unknown = parseJson(await readBody(request, 4096));
  if (!data || typeof data !== "object" || !("title" in data || "intro" in data)) throw new ArchiveError(422);
  return {
    ...("title" in data && { title: archiveText(data.title, MAX_WORLD_TITLE) }),
    ...("intro" in data && { intro: archiveText(data.intro, MAX_ARCHIVE_INTRO) }),
  };
}

const encodeText = (value: string) => Buffer.from(value).toString("base64url");
const decodeText = (value?: string) => Buffer.from(value ?? "", "base64url").toString("utf8");

async function readWorldFile(request: IncomingMessage, kind: ArchiveKind, uploadedFile: boolean) {
  let intro: string | undefined;
  if (kind === "play") {
    const header = request.headers["x-whistle-archive-intro"];
    if (typeof header !== "string") throw new ArchiveError(422);
    try { intro = decodeURIComponent(header); } catch { throw new ArchiveError(422); }
    intro = archiveText(intro, MAX_ARCHIVE_INTRO);
  }
  const body = await readBody(request, ARCHIVE_FILE_LIMIT);
  try {
    const world = validateWorld(parseJson(body), kind === "play" ? "playback" : MAX_LIBRARY_SIZE);
    if (kind === "edit" && (world.size !== 12 || !world.workshop || authoredMaterialCount(world, new Set()) > MEETING_MATERIAL_LIMIT))
      throw new Error();
    const id = world.workshop?.id;
    const workshop = !uploadedFile && typeof id === "string" && /^[a-zA-Z0-9-]{1,40}$/.test(id)
      ? id : "file:" + createHash("sha256").update(body).digest("hex");
    return { body, workshop, title: world.title.slice(0, MAX_WORLD_TITLE), intro };
  } catch { throw new ArchiveError(400); }
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(value));
}

export function createArchiveApi(env: NodeJS.ProcessEnv = process.env) {
  const { R2_ENDPOINT: endpoint, R2_BUCKET: Bucket, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey } = env;
  const client = endpoint && Bucket && accessKeyId && secretAccessKey ? new S3Client({
    endpoint, region: "auto", credentials: { accessKeyId, secretAccessKey }, forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED", maxAttempts: 2,
  }) : undefined;
  const legacyPin = env.WHISTLE_ARCHIVE_PASSWORD;
  const failedPasswords = new Map<string, number>();
  const pendingKeys = new Set<string>();
  let activeWrites = 0, writes = 0, resetAt = 0;
  const writerCounts = new Map<string, number>();
  const firstPages = new Map<ArchiveKind, { page: StoredPage; expires: number }>();
  let revision = 0;
  return async function handleArchive(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname !== ARCHIVE_PATH && !url.pathname.startsWith(ARCHIVE_PATH + "/")) return false;
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const kind = url.searchParams.get("kind") ?? "edit";
      if (kind !== "play" && kind !== "edit") throw new ArchiveError(400);
      const prefix = kind === "play" ? "play/" : "worlds/";
      const root = url.pathname === ARCHIVE_PATH;
      const id = url.pathname.slice(ARCHIVE_PATH.length + 1);
      const Key = prefix + id + ".json";
      if (!root && !archiveIdPattern.test(id)) throw new ArchiveError(404);
      const method = request.method;
      const editPlay = method === "PATCH" && kind === "play" && !root;
      if (method !== "GET" && method !== (root ? "POST" : "DELETE") && !editPlay) throw new ArchiveError(405);
      if (!client) throw new ArchiveError(503);
      const writer = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.authorization ?? "")?.[1];
      const options = { abortSignal: AbortSignal.timeout(45000) };
      if (method !== "GET") {
        if (request.headers["sec-fetch-site"] === "cross-site") throw new ArchiveError(403);
        if (method === "POST" && !writer) throw new ArchiveError(403);
        const pin = request.headers["x-whistle-archive-password"];
        if (typeof pin !== "string" || !archivePinPattern.test(pin)) throw new ArchiveError(method === "POST" ? 422 : 403);
        const now = Date.now();
        if (now >= resetAt) { writerCounts.clear(); failedPasswords.clear(); writes = 0; resetAt = now + 60000; }
        const address = request.socket.remoteAddress ?? "";
        const actor = method === "POST" ? writer! : address + "/" + Key;
        const count = writerCounts.get(actor) ?? 0;
        if (activeWrites >= 2 || count >= 12 || writes >= 120) throw new ArchiveError(429);
        writerCounts.set(actor, count + 1);
        writes++;
        activeWrites++;
        let pendingKey: string | undefined;
        try {
          const file = method === "POST" ? await readWorldFile(request, kind, kind === "play" && url.searchParams.get("source") === "file") : undefined;
          const savedId = file ? archiveId(writer!, file.workshop) : id;
          const key = prefix + savedId + ".json";
          if (pendingKeys.has(key)) throw new ArchiveError(429);
          pendingKeys.add(key);
          pendingKey = key;
          const attemptKey = address + "/" + key;
          const failed = failedPasswords.get(attemptKey) ?? 0;
          if (failed >= 8) throw new ArchiveError(429);
          const existing = await client.send(new HeadObjectCommand({ Bucket, Key: key }), options).catch(error => {
            if (error.$metadata?.httpStatusCode === 404) return undefined;
            throw error;
          });
          const verifier = existing?.Metadata?.deletepin;
          const needsExistingPin = existing && (method !== "POST" || verifier !== undefined);
          if (needsExistingPin && !(await matchesPin(pin, verifier, legacyPin))) {
            failedPasswords.set(attemptKey, failed + 1);
            throw new ArchiveError(403);
          }
          const uploadedAt = new Date().toISOString();
          let details: PlayArchiveDetails | undefined;
          if (file) {
            if (existing && !existing.ETag) throw new ArchiveError(502);
            await client.send(new PutObjectCommand({ Bucket, Key: key, Body: file.body,
              ContentType: "application/json", Metadata: { title: encodeText(file.title),
                workshop: file.workshop, deletepin: verifier ?? await pinVerifier(pin),
                ...(file.intro !== undefined && { intro: encodeText(file.intro), uploadedat: uploadedAt }) },
              ...(existing ? { IfMatch: existing.ETag } : { IfNoneMatch: "*" }),
            }), options);
          } else if (editPlay) {
            if (!existing) throw new ArchiveError(404);
            if (!existing.ETag || (existing.ContentLength ?? 0) > ARCHIVE_FILE_LIMIT) throw new ArchiveError(502);
            const changes = await readPlayChanges(request);
            const metadata = { ...existing.Metadata };
            const object = await client.send(new GetObjectCommand({ Bucket, Key: key, IfMatch: existing.ETag }), options);
            if (!object.Body) throw new ArchiveError(502);
            let body = await object.Body.transformToByteArray();
            if (changes.title !== undefined) {
              const world = parseJson(Buffer.from(body));
              world.title = changes.title;
              body = Buffer.from(JSON.stringify(world));
              if (body.length > ARCHIVE_FILE_LIMIT) throw new ArchiveError(413);
              metadata.title = encodeText(changes.title);
            }
            if (changes.intro !== undefined) metadata.intro = encodeText(changes.intro);
            if (!metadata.uploadedat && existing.LastModified) metadata.uploadedat = existing.LastModified.toISOString();
            await client.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: "application/json",
              Metadata: metadata, IfMatch: existing.ETag }), options);
            details = { title: decodeText(metadata.title), intro: decodeText(metadata.intro) };
          } else if (existing) {
            await client.send(new DeleteObjectCommand({ Bucket, Key: key }), options);
          }
          revision++;
          firstPages.delete(kind);
          if (file) json(response, 200, { id: savedId, updatedAt: uploadedAt });
          else if (details) json(response, 200, details);
          else response.writeHead(204).end();
        } finally {
          if (pendingKey) pendingKeys.delete(pendingKey);
          activeWrites--;
        }
      } else if (root) {
        const cursor = url.searchParams.get("cursor") ?? undefined;
        if (cursor !== undefined && (!cursor.length || cursor.length > 2048)) throw new ArchiveError(400);
        const cached = firstPages.get(kind);
        let page: StoredPage;
        if (!cursor && cached && cached.expires > Date.now()) page = cached.page;
        else {
          const version = revision;
          const list = await client.send(new ListObjectsV2Command({ Bucket, Prefix: prefix, MaxKeys: 20, ContinuationToken: cursor }), options);
          const items = await Promise.all((list.Contents ?? []).flatMap(({ Key, LastModified }) => {
            const id = Key?.slice(prefix.length, -5);
            if (!id || !archiveIdPattern.test(id) || Key !== prefix + id + ".json") return [];
            return [client.send(new HeadObjectCommand({ Bucket, Key }), options).then(head => ({
              id, title: decodeText(head.Metadata?.title), workshop: head.Metadata?.workshop,
              ...(kind === "play" && { intro: decodeText(head.Metadata?.intro) }),
              updatedAt: head.Metadata?.uploadedat ?? (head.LastModified ?? LastModified)?.toISOString() ?? "",
            })).catch((error: { $metadata?: { httpStatusCode?: number } }) => {
              if (error?.$metadata?.httpStatusCode === 404) return null;
              throw error;
            })];
          }));
          page = { items: items.filter(item => item !== null), cursor: list.NextContinuationToken };
          if (!cursor && version === revision) firstPages.set(kind, { page, expires: Date.now() + 15000 });
        }
        json(response, 200, { cursor: page.cursor, items: page.items.map(({ workshop, ...item }) =>
          ({ ...item, owned: owns(writer, workshop, item.id) })) });
      } else {
        const object = await client.send(new GetObjectCommand({ Bucket, Key }), options);
        if (!(object.Body instanceof Readable)) throw new ArchiveError(502);
        if ((object.ContentLength ?? 0) > ARCHIVE_FILE_LIMIT) { object.Body.destroy(); throw new ArchiveError(502); }
        response.writeHead(200, { "Content-Type": "application/json", "X-Whistle-Archive-Owner": owns(writer, object.Metadata?.workshop, id) ? "1" : "0" });
        await pipeline(object.Body, response);
      }
    } catch (error) {
      const storageStatus = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      const status = error instanceof ArchiveError ? error.status : storageStatus === 404 ? 404 :
        storageStatus === 409 || storageStatus === 412 ? 429 : 502;
      if (!response.headersSent && !response.destroyed) json(response, status, { error: status });
    }
    return true;
  };
}
