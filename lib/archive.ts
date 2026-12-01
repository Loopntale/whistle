import { ARCHIVE_FILE_LIMIT, ARCHIVE_PATH, archiveIdPattern, archivePinPattern, archivePinPrompt, type ArchiveKind, type ArchivePage, type PlayArchiveDetails } from "./archive-protocol";
import { archiveWriterKey } from "./browser-world";
import { contentKind, MAX_LIBRARY_SIZE } from "./content-limits";
import { upgradeTerrain } from "./terrain";
import { uid, validateWorld } from "./world";

async function request(url: string, options: RequestInit) {
  const response = await fetch(url, { ...options, cache: "no-store", redirect: "error" });
  if (response.status === 503) throw new Error("아카이브가 아직 연결되지 않았습니다.");
  if (response.status === 429) throw new Error("잠시 후 다시 시도해 주세요.");
  if (response.status === 403 && options.headers && new Headers(options.headers).has("X-Whistle-Archive-Password")) throw new Error("암호가 맞지 않아요.");
  if (response.status === 422 && !archivePinPattern.test(new Headers(options.headers).get("X-Whistle-Archive-Password") ?? "")) throw new Error(archivePinPrompt);
  if (response.status === 413) throw new Error("아카이브에는 32MiB 이하의 파일을 저장할 수 있습니다.");
  if (response.status === 400 && options.method === "POST") throw new Error("지원하지 않는 파일 형식입니다.");
  if (response.status === 404) throw new Error("이 세계를 찾을 수 없습니다.");
  if (!response.ok) throw new Error("아카이브 요청에 실패했습니다.");
  return response;
}

function archiveUrl(kind: ArchiveKind, id = "", cursor?: string) {
  const query = new URLSearchParams();
  if (kind === "play") query.set("kind", kind);
  if (cursor) query.set("cursor", cursor);
  return ARCHIVE_PATH + (id ? "/" + id : "") + (query.size ? "?" + query : "");
}

async function writerHeaders(): Promise<Record<string, string>> {
  const writer = await archiveWriterKey().catch(() => undefined);
  return writer ? { Authorization: "Bearer " + writer } : {};
}

export async function publishWorld(file: Blob, kind: ArchiveKind, pin: string, { intro, source }: { intro?: string; source?: "file" } = {}) {
  if (!archivePinPattern.test(pin)) throw new Error(archivePinPrompt);
  if (file.size > ARCHIVE_FILE_LIMIT) throw new Error("아카이브에는 32MiB 이하의 파일을 저장할 수 있습니다.");
  const key = await archiveWriterKey();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5 * 60000);
  try {
    const url = new URL(archiveUrl(kind), location.origin);
    if (source === "file") url.searchParams.set("source", source);
    const response = await request(url.href, { method: "POST", body: file, signal: controller.signal,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key, "X-Whistle-Archive-Password": pin,
        ...(kind === "play" && intro ? { "X-Whistle-Archive-Intro": encodeURIComponent(intro) } : {}) },
    });
    const { id, updatedAt } = await response.json();
    if (typeof id !== "string" || !archiveIdPattern.test(id)) throw new Error("아카이브 요청에 실패했습니다.");
    return { id, updatedAt: typeof updatedAt === "string" ? updatedAt : new Date().toISOString() };
  } finally { clearTimeout(timer); }
}

export async function listWorlds(kind: ArchiveKind, cursor: string | undefined, signal: AbortSignal): Promise<ArchivePage> {
  const result = await request(archiveUrl(kind, "", cursor), { signal, headers: await writerHeaders() });
  const page = await result.json() as ArchivePage;
  if (!Array.isArray(page.items)) throw new Error("아카이브 요청에 실패했습니다.");
  return page;
}

export async function deleteArchivedWorld(kind: ArchiveKind, id: string, pin: string, signal: AbortSignal) {
  await request(archiveUrl(kind, id), { method: "DELETE", headers: { "X-Whistle-Archive-Password": pin }, signal });
}

export async function updateArchivedPlay(id: string, changes: Partial<PlayArchiveDetails>, pin: string, signal: AbortSignal): Promise<PlayArchiveDetails> {
  const response = await request(archiveUrl("play", id), { method: "PATCH", body: JSON.stringify(changes),
    headers: { "Content-Type": "application/json", "X-Whistle-Archive-Password": pin }, signal });
  return response.json();
}

export async function openArchivedPlay(id: string, signal: AbortSignal) {
  if (!archiveIdPattern.test(id)) throw new Error("이 세계를 찾을 수 없습니다.");
  const response = await request(archiveUrl("play", id), { signal });
  return upgradeTerrain(validateWorld(await response.json(), "playback"));
}

export async function openArchivedWorld(id: string, signal: AbortSignal) {
  const result = await request(archiveUrl("edit", id), { signal, headers: await writerHeaders() });
  const world = upgradeTerrain(validateWorld(await result.json(), MAX_LIBRARY_SIZE));
  if (result.headers.get("X-Whistle-Archive-Owner") !== "1") {
    if (world.workshop) world.workshop.id = uid();
    const received = new Set(world.receivedMaterialIds);
    const ids = new Map<string,string>();
    for (const asset of world.assets) {
      if (asset.received || received.has(asset.id) || !(asset.prompt || contentKind(asset))) continue;
      const id = uid();
      ids.set(asset.id,id);
      asset.id=id;
    }
    for (const object of world.objects) object.asset=ids.get(object.asset) ?? object.asset;
    for (const rule of world.rules) {
      if (rule.subject!=="*") rule.subject=ids.get(rule.subject) ?? rule.subject;
      if (rule.source!=="*") rule.source=ids.get(rule.source) ?? rule.source;
      rule.replacement=ids.get(rule.replacement) ?? rule.replacement;
    }
  }
  return world;
}
