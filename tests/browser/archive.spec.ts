import { test, expect, type Page } from "@playwright/test";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomInt } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createMeetingWorld } from "../../lib/meeting";
import { ARCHIVE_PATH, MAX_ARCHIVE_INTRO, type ArchivePage } from "../../lib/archive-protocol";
import { savedWorld } from "./world-storage";

const objects = new Map<string, { body: Buffer; metadata: IncomingHttpHeaders; date: Date }>();
const legacyPin = String(randomInt(1000, 10000));
const editPin = "0042", playPin = "0719";
const pinPrompt = "삭제용 암호 숫자 네 자리를 입력하세요.";
const pinHeader = (pin: string) => ({ "X-Whistle-Archive-Password": pin });
const introHeader = (intro: string) => ({ "X-Whistle-Archive-Intro": encodeURIComponent(intro) });
const etag = (body: Buffer) => '"' + createHash("sha256").update(body).digest("hex") + '"';
let failWrites = false;
const storage = createServer(async (req, res) => {
  const url = new URL(req.url!, "http://localhost");
  if (!req.headers.authorization?.startsWith("AWS4-HMAC-SHA256 Credential=archive-test/") ||
      !url.pathname.startsWith("/test-bucket/")) { res.writeHead(403).end(); return; }
  if (url.searchParams.get("list-type") === "2") {
    const keys = [...objects.keys()].sort().filter(key => key.startsWith(url.searchParams.get("prefix") ?? ""));
    const start = Number(url.searchParams.get("continuation-token") ?? 0);
    const end = start + Number(url.searchParams.get("max-keys"));
    const contents = keys.slice(start, end).map(key => "<Contents><Key>" + key + "</Key><LastModified>" +
      objects.get(key)!.date.toISOString() + "</LastModified></Contents>");
    res.setHeader("Content-Type", "application/xml");
    res.end("<ListBucketResult>" + contents.join("") +
      (end < keys.length ? "<NextContinuationToken>" + end + "</NextContinuationToken>" : "") + "</ListBucketResult>");
    return;
  }
  const key = url.pathname.slice("/test-bucket/".length);
  if (req.method === "DELETE") { objects.delete(key); res.writeHead(204).end(); return; }
  if (req.method === "PUT") {
    const prior = objects.get(key);
    if (req.headers["if-none-match"] === "*" && prior) { res.writeHead(412).end(); return; }
    if (req.headers["if-match"] && (!prior || req.headers["if-match"] !== etag(prior.body))) {
      res.writeHead(412).end(); return;
    }
    if (failWrites) { res.writeHead(403).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const metadata = Object.fromEntries(Object.entries(req.headers).filter(([key]) => key.startsWith("x-amz-meta-")));
    objects.set(key, { body: Buffer.concat(chunks), metadata, date: new Date() });
    res.writeHead(200).end();
    return;
  }
  const item = objects.get(key);
  if (!item) { res.writeHead(404).end(); return; }
  res.writeHead(200, { ...item.metadata, ETag: etag(item.body), "Content-Length": item.body.length, "Last-Modified": item.date.toUTCString() });
  res.end(req.method === "HEAD" ? undefined : item.body);
});

let app: ChildProcess, url: string;
test.beforeAll(async () => {
  storage.listen(0, "127.0.0.1");
  await once(storage, "listening");
  app = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", "0"], {
    env: { ...process.env, WHISTLE_ARCHIVE_PASSWORD: legacyPin, R2_BUCKET: "test-bucket", R2_ACCESS_KEY_ID: "archive-test", R2_SECRET_ACCESS_KEY: "local-testing",
      R2_ENDPOINT: "http://127.0.0.1:" + (storage.address() as AddressInfo).port, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "inherit"],
  });
  url = await new Promise<string>((resolve, reject) => {
    app.stdout!.on("data", chunk => {
      const address = /http:\/\/127\.0\.0\.1:\d+/.exec(String(chunk));
      if (address) resolve(address[0]);
    });
    app.once("exit", () => reject(new Error("Archive test server exited.")));
    app.once("error", reject);
  });
});
test.afterAll(async () => {
  if (app && app.exitCode === null && !app.signalCode) { const exited = once(app, "exit"); app.kill(); await exited; }
  storage.closeAllConnections();
  await new Promise<void>(resolve => storage.close(() => resolve()));
});

const save = (page: Page) => page.getByRole("button", { name: "파일 저장", exact: true });
async function enter(page: Page, room: string) {
  await page.goto(url + "/whistle/?meeting=" + room);
  await expect(save(page)).toHaveAttribute("aria-description", "이 브라우저에 저장됨");
  await expect(save(page)).toHaveText("파일 저장");
  for (const name of ["다시 시작", "불러오기", "파일 저장"]) {
    await expect(page.getByRole("button", { name, exact: true })).toHaveCSS("font-size", "13px");
  }
  await expect(page.locator(".topbar").getByRole("button", { name: "아카이브", exact: true })).toHaveCount(0);
}
async function openArchive(page: Page) {
  const open = page.getByRole("button", { name: "불러오기", exact: true });
  await open.click();
  const sources = page.getByRole("dialog", { name: "불러오기", exact: true });
  const archive = sources.getByRole("button", { name: "아카이브", exact: true });
  await expect(sources.getByRole("button", { name: "로컬 파일", exact: true })).toBeVisible();
  for (const property of ["font-size", "color"]) {
    await expect(archive).toHaveCSS(property, await open.evaluate((el, prop) => getComputedStyle(el).getPropertyValue(prop), property));
  }
  await archive.click();
}
const nextUpload = (page: Page) => page.waitForResponse(response =>
  response.request().method() === "POST" && new URL(response.url()).pathname === ARCHIVE_PATH);
async function download(page: Page) {
  await save(page).click();
  await page.getByRole("button", { name: "로컬 저장", exact: true }).click();
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "만들기용 (JSON)", exact: true }).click()]);
  return readFile((await file.path())!);
}
async function upload(page: Page, pin = editPin) {
  await save(page).click();
  await page.getByRole("button", { name: "아카이브 저장", exact: true }).click();
  await page.getByLabel(pinPrompt, { exact: true }).fill(pin);
  const [response] = await Promise.all([nextUpload(page), page.getByRole("dialog").getByRole("button", { name: "만들기용", exact: true }).click()]);
  await expect(page.locator(".toast")).toHaveCount(0);
  if (response.ok()) await expect(page.locator(".editor-message")).toHaveCount(0);
  return response;
}

test("local saves stay private and archive saves update the owner's entry and let another browser save a copy", async ({ page, browser }) => {
  objects.clear();
  const original = createMeetingWorld(123);
  original.title = "갈대의 세계";
  const title = original.assets.find(asset=>asset.prompt?.title)!;
  title.text = original.title;
  const keepsake = {...title,id:"received-keepsake",prompt:undefined,received:true,text:"받은 기호"};
  original.assets.push(keepsake);
  original.receivedMaterialIds = [keepsake.id];
  original.rules.push({id:"replace-title",enabled:false,subject:title.id,source:"*",replacement:title.id,
    token:"표시",result:"표시",trigger:"approach",radius:2,action:"change"});
  await page.addInitScript(world => localStorage.setItem("whistle.world.v2", JSON.stringify(world)), original);
  await enter(page, "archive-owner");
  await openArchive(page);
  await expect(page.getByRole("dialog")).toContainText("아직 공개된 세계가 없습니다.");
  await page.getByRole("button", { name: "닫기", exact: true }).click();
  let downloads = 0, posts = 0;
  page.on("download", () => downloads++);
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === ARCHIVE_PATH) posts++; });
  await save(page).click();
  await page.getByRole("dialog").getByRole("button", { name: "닫기", exact: true }).click();
  const file = await download(page);
  expect(posts).toBe(0);
  expect(objects.size).toBe(0);
  expect((await upload(page)).ok()).toBe(true);
  expect(downloads).toBe(1);
  const [key] = objects.keys();
  expect(objects.get(key)?.body.equals(file)).toBe(true);
  await page.reload();
  await page.locator(".presence-count").click();
  await expect(page.locator("main")).toHaveAttribute("data-meeting-status","online");
  let fileRequests = 0;
  page.on("request", req => {
    if (new URL(req.url()).pathname.startsWith(ARCHIVE_PATH + "/")) fileRequests++;
  });
  await openArchive(page);
  await page.getByRole("dialog").getByRole("button", { name: /갈대의 세계/ }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(async () => (await savedWorld(page)).title).toBe(original.title);
  await expect(page.locator(".presence-count")).toHaveAttribute("aria-pressed","true");
  expect(fileRequests).toBe(1);
  const neighbor=await browser.newPage();
  await neighbor.goto(page.url());
  await expect(page.locator(".workspace [data-turn]")).toBeVisible();
  await openArchive(page);
  await page.getByRole("dialog").getByRole("button", {name:/갈대의 세계/}).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "함께하기", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".workspace [data-turn]")).toBeVisible();
  expect(fileRequests).toBe(2);
  await neighbor.close();
  expect((await upload(page)).ok()).toBe(true);
  expect([...objects.keys()]).toEqual([key]);
  const ownerBytes = objects.get(key)!.body;

  const other = await browser.newContext({ viewport: { width: 320, height: 568 } });
  try {
    const guest = await other.newPage();
    await enter(guest, "archive-guest");
    for (const label of ["English", "한국어"]) {
      await guest.getByRole("button", { name: label, exact: true }).click();
      for (const [left, right] of [[".presence-number", ".display-tools"], [".view-tabs", ".file-actions"]]) {
        const before = (await guest.locator(left).boundingBox())!;
        const after = (await guest.locator(right).boundingBox())!;
        expect(before.x + before.width).toBeLessThanOrEqual(after.x + 1);
        expect(after.x + after.width).toBeLessThanOrEqual(321);
      }
    }
    await guest.getByRole("button", { name: "함께하기", exact: true }).click();
    await openArchive(guest);
    await guest.getByRole("dialog").getByRole("button", { name: /갈대의 세계/ }).click();
    await expect(guest.getByRole("dialog")).toHaveCount(0);
    await expect.poll(async () => (await savedWorld(guest)).title).toBe(original.title);
    const guestWorld = await savedWorld(guest);
    expect(guestWorld.workshop!.id).not.toBe(original.workshop!.id);
    const guestTitle = guestWorld.assets.find(asset=>asset.text===title.text)!;
    expect(guestTitle.id).not.toBe(title.id);
    expect(guestWorld.objects.some(object=>object.asset===guestTitle.id)).toBe(true);
    expect(guestWorld.rules.find(rule=>rule.id==="replace-title")).toMatchObject({subject:guestTitle.id,source:"*",replacement:guestTitle.id});
    expect(guestWorld.assets.find(asset=>asset.id===keepsake.id)?.received).toBe(true);
    await guest.getByRole("button", { name: "높이기", exact: true }).click();
    await guest.locator('[data-cell="0"]').click();
    const fork = await download(guest);
    expect((await upload(guest)).ok()).toBe(true);
    expect(objects.size).toBe(2);
    expect(objects.get(key)!.body.equals(ownerBytes)).toBe(true);
    expect([...objects.values()].some(item => item.body.equals(fork))).toBe(true);
  } finally { await other.close(); }
});

test("retries the failed archive snapshot without a local download", async ({ page, request }) => {
  objects.clear();
  await enter(page, "archive-retry");
  let downloads = 0;
  page.on("download", () => downloads++);
  failWrites = true;
  const snapshot = await savedWorld(page);
  try {
    expect((await upload(page)).ok()).toBe(false);
    await expect(page.getByRole("alert")).toContainText("아카이브 요청에 실패했습니다.");
    await expect(page.getByRole("alert")).toHaveCSS("position", "static");
  } finally { failWrites = false; }
  expect(objects.size).toBe(0);
  await page.getByRole("button", { name: "높이기", exact: true }).click();
  await page.locator('[data-cell="0"]').click();
  const [retried] = await Promise.all([nextUpload(page), page.getByRole("button", { name: "아카이브 저장 재시도" }).click()]);
  expect(retried.ok()).toBe(true);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.locator(".editor-message")).toHaveCount(0);
  expect(downloads).toBe(0);
  expect(JSON.parse([...objects.values()][0].body.toString())).toEqual(snapshot);
  expect((await upload(page, playPin)).status()).toBe(403);
  await expect(page.getByRole("alert")).toContainText("암호가 맞지 않아요.");
  expect(JSON.parse([...objects.values()][0].body.toString())).toEqual(snapshot);
  await page.getByRole("button", { name: "아카이브 저장 재시도" }).click();
  await page.getByLabel(pinPrompt).fill(editPin);
  const [corrected] = await Promise.all([nextUpload(page), page.getByRole("dialog").getByRole("button", { name: "저장", exact: true }).click()]);
  expect(corrected.ok()).toBe(true);
  expect(JSON.parse([...objects.values()][0].body.toString())).toEqual(await savedWorld(page));
  const api = url + ARCHIVE_PATH;
  expect((await request.post(api, { data: {} })).status()).toBe(403);
  const writer = { Authorization: "Bearer " + "a".repeat(64) };
  for (const pin of ["", "123", "12345", "abcd"]) {
    expect((await request.post(api, { data: snapshot, headers: { ...writer, ...pinHeader(pin) } })).status()).toBe(422);
  }
  expect((await request.post(api, { data: {}, headers: { ...writer, ...pinHeader(editPin) } })).status()).toBe(400);
  expect((await request.get(api + "/" + "0".repeat(64))).status()).toBe(404);
});

test("legacy entries use the previous code and newly protected entries accept only their own code", async ({ request }) => {
  objects.clear();
  const world = createMeetingWorld(98);
  const writer = "b".repeat(64);
  const id = createHmac("sha256", writer).update(world.workshop!.id).digest("hex");
  const api = url + ARCHIVE_PATH;
  for (const [kind, prefix] of [["edit", "worlds"], ["play", "play"]]) {
    const key = prefix + "/" + id + ".json";
    objects.set(key, { body: Buffer.from(JSON.stringify(world)), date: new Date(),
      metadata: { "x-amz-meta-title": Buffer.from(world.title).toString("base64url"), "x-amz-meta-workshop": world.workshop!.id } });
    const path = api + "/" + id + "?kind=" + kind;
    expect((await request.delete(path, { headers: pinHeader(editPin) })).status()).toBe(403);
    if (kind === "play") {
      const uploaded = new Date("2024-03-15T09:00:00Z");
      objects.get(key)!.date = uploaded;
      const patch = (data: Record<string, string>, pin = legacyPin) => request.patch(path, { headers: pinHeader(pin), data });
      expect((await patch({ title: "다른 이름" }, editPin)).status()).toBe(403);
      expect((await patch({ title: "기존 세계" })).status()).toBe(200);
      expect((await patch({ intro: "가".repeat(MAX_ARCHIVE_INTRO + 1) })).status()).toBe(422);
      expect((await patch({ intro: "  " })).status()).toBe(422);
      const added = await patch({ intro: " 오래된 길을 걷는 세계 " });
      expect(await added.json()).toEqual({ title: "기존 세계", intro: "오래된 길을 걷는 세계" });
      const listing: ArchivePage = await (await request.get(api + "?kind=play")).json();
      expect(listing.items.find(item => item.id === id)).toMatchObject({ title: "기존 세계", intro: "오래된 길을 걷는 세계", updatedAt: uploaded.toISOString() });
      expect((await request.delete(path, { headers: pinHeader(legacyPin) })).status()).toBe(204);
    } else {
      const saved = await request.post(api, { data: world, headers: { Authorization: "Bearer " + writer, ...pinHeader(editPin) } });
      expect((await saved.json()).id).toBe(id);
      const verifier = objects.get(key)!.metadata["x-amz-meta-deletepin"];
      expect(verifier).toMatch(/^[a-f0-9]{32}:[a-f0-9]{64}$/);
      expect(await (await request.get(path)).json()).toEqual(world);
      const listing: ArchivePage = await (await request.get(api)).json();
      expect(Object.keys(listing.items[0]).sort()).toEqual(["id", "owned", "title", "updatedAt"]);
      expect((await request.delete(path, { headers: pinHeader(legacyPin) })).status()).toBe(403);
      expect((await request.delete(path, { headers: pinHeader(editPin) })).status()).toBe(204);
    }
    expect(objects.has(key)).toBe(false);
  }
});

test("overlapping uploads cannot replace an entry's deletion code", async ({ request }) => {
  const world = createMeetingWorld(99);
  const api = url + ARCHIVE_PATH;
  const pins = [editPin, playPin];
  const posts = await Promise.all(pins.map(pin => request.post(api, {
    headers: { Authorization: "Bearer " + "c".repeat(64), ...pinHeader(pin) }, data: world,
  })));
  expect(posts.filter(result => result.ok())).toHaveLength(1);
  const winner = posts.findIndex(result => result.ok());
  const path = api + "/" + (await posts[winner].json()).id;
  expect((await request.delete(path, { headers: pinHeader(pins[1 - winner]) })).status()).toBe(403);
  expect((await request.delete(path, { headers: pinHeader(pins[winner]) })).status()).toBe(204);
});

test("the public archive paginates and protects originals even when a local file is reuploaded", async ({ request }) => {
  objects.clear();
  const world = createMeetingWorld(456);
  const api = url + ARCHIVE_PATH;
  const published = new Set<string>();
  const writer = (n: number) => ({ Authorization: "Bearer " + n.toString(16).padStart(64, "0") });
  for (let i = 1; i <= 21; i++) {
    const response = await request.post(api, { headers: { ...writer(i), ...pinHeader(editPin) }, data: world });
    expect(response.ok()).toBe(true);
    published.add((await response.json()).id);
  }
  expect(published.size).toBe(21);
  const first = await (await request.get(api)).json();
  expect(first.items).toHaveLength(20);
  const last = await (await request.get(api, { params: { cursor: first.cursor } })).json();
  expect(last.cursor).toBeUndefined();
  expect(new Set([...first.items, ...last.items].map(item => item.id))).toEqual(published);
  const path = api + "/" + [...published][0];
  for (const n of [1, 2]) {
    const result = await request.get(path, { headers: writer(n) });
    expect(result.headers()["x-whistle-archive-owner"]).toBe(n === 1 ? "1" : "0");
    expect(await result.json()).toEqual(world);
  }
});

test("edit archives show the name chosen at upload and require a password to delete an entry", async ({ page, request }) => {
  objects.clear();
  await page.setViewportSize({ width: 320, height: 568 });
  await enter(page, "archive-manage");
  const working = await savedWorld(page);
  await save(page).click();
  await page.getByLabel("파일 이름").fill("다운로드");
  await page.getByRole("button", { name: "로컬 저장" }).click();
  await expect(page.getByLabel(pinPrompt)).toHaveCount(0);
  const [local] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "만들기용 (JSON)" }).click()]);
  expect(local.suggestedFilename().normalize("NFC")).toBe("다운로드.whistle.json");
  expect(JSON.parse(await readFile((await local.path())!, "utf8"))).toEqual({ ...working, title: "다운로드" });
  await save(page).click();
  await page.getByLabel("파일 이름").fill("기존 세계");
  await page.getByRole("button", { name: "아카이브 저장" }).click();
  const pinField = page.getByLabel(pinPrompt, { exact: true });
  const publish = page.getByRole("dialog").getByRole("button", { name: "만들기용", exact: true });
  await expect(publish).toBeDisabled();
  await pinField.fill("12ab");
  await expect(publish).toBeDisabled();
  await pinField.fill(editPin);
  const [published] = await Promise.all([nextUpload(page), publish.click()]);
  const path = url + ARCHIVE_PATH + "/" + (await published.json()).id;
  const foreign = await request.post(url + ARCHIVE_PATH, { data: { ...working, title: "다른 세계" },
    headers: { Authorization: "Bearer " + "7".repeat(64), ...pinHeader(playPin) } });
  expect(foreign.ok()).toBe(true);
  await openArchive(page);
  const row = (title: string) => page.getByRole("listitem").filter({ hasText: title });
  await expect(row("기존 세계").getByRole("button", { name: "기존 세계", exact: true })).toBeVisible();
  await expect(row("다른 세계")).toBeVisible();
  await expect(page.getByRole("button", { name: "이름 변경" })).toHaveCount(0);
  await expect(row("기존 세계").getByRole("button", { name: "수정" })).toHaveCount(0);
  const rename = await request.patch(path, { data: { title: "바꾼 이름" },
    headers: { Authorization: (await published.request().headerValue("authorization"))! } });
  expect(rename.status()).toBe(405);
  expect(await (await request.get(path)).json()).toEqual({ ...working, title: "기존 세계" });
  expect((await request.delete(path)).status()).toBe(403);
  await row("기존 세계").getByRole("button", { name: "삭제" }).click();
  await page.getByRole("button", { name: "취소" }).click();
  await row("기존 세계").getByRole("button", { name: "삭제" }).click();
  await expect(page.getByRole("button", { name: "삭제" })).toBeDisabled();
  await pinField.fill(legacyPin);
  await page.getByRole("button", { name: "삭제" }).click();
  await expect(page.getByRole("alert")).toHaveText("암호가 맞지 않아요.");
  expect((await request.delete(path, { headers: pinHeader(playPin) })).status()).toBe(403);
  expect((await request.get(path)).ok()).toBe(true);
  await pinField.fill(editPin);
  await page.getByRole("button", { name: "삭제" }).click();
  await expect(row("기존 세계")).toHaveCount(0);
  await expect(row("다른 세계")).toBeVisible();
  expect((await request.get(path)).status()).toBe(404);
  await page.getByRole("button", { name: "닫기" }).click();
  await openArchive(page);
  await expect(row("다른 세계")).toBeVisible();
  await expect(row("기존 세계")).toHaveCount(0);
  await row("다른 세계").getByRole("button", { name: "삭제" }).click();
  await pinField.fill(playPin);
  const [removed] = await Promise.all([
    page.waitForResponse(response => response.request().method() === "DELETE"),
    page.getByRole("button", { name: "삭제" }).click(),
  ]);
  expect(removed.status()).toBe(204);
  expect(await removed.request().headerValue("authorization")).toBeNull();
  await expect(row("다른 세계")).toHaveCount(0);
  expect(await savedWorld(page)).toEqual(working);
});

test("the play archive upload button aligns right and explains non-JSON files", async ({ page }) => {
  await enter(page, "archive-file-picker");
  const menuColor = await save(page).evaluate(el => getComputedStyle(el).color);
  await openArchive(page);
  await page.getByRole("dialog").getByRole("button", { name: "플레이용", exact: true }).click();
  const button = page.getByRole("button", { name: "파일 올리기", exact: true });
  await expect(button).toBeEnabled();
  await expect(button).toHaveCSS("color", menuColor);
  await expect(button).toHaveCSS("background-color", "rgb(245, 245, 245)");
  for (const width of [1280, 820, 375]) {
    await page.setViewportSize({ width, height: 800 });
    const tabs = (await page.locator(".archive-dialog .dialog-tabs").boundingBox())!;
    const upload = (await button.boundingBox())!;
    expect(upload.x).toBeGreaterThan(tabs.x);
    expect(upload.x + upload.width).toBeCloseTo(tabs.x + tabs.width, 0);
  }

  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), button.click()]);
  await chooser.setFiles({ name: "world.html", mimeType: "text/html", buffer: Buffer.from("<html></html>") });
  const alert = page.getByRole("alert");
  await expect(alert).toHaveText("JSON 파일로 올려주세요");
  const input = page.getByLabel("파일 올리기", { exact: true });
  await input.setInputFiles({ name: "data.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await expect(alert).toHaveText("지원하지 않는 파일 형식입니다.");
  await input.setInputFiles({ name: "broken.json", mimeType: "application/json", buffer: Buffer.from("{") });
  await expect(alert).toHaveText("JSON 파일로 올려주세요");
});

test("play archives accept a 40-symbol JSON, launch it in a separate play-only tab, and keep edit archives separate", async ({ page, request, context }) => {
  objects.clear();
  await enter(page, "archive-play");
  const working = await savedWorld(page);
  expect((await upload(page)).ok()).toBe(true);
  const world = createMeetingWorld(456);
  delete world.workshop;
  world.title = "다른 버전";
  world.description = "세계 파일 자체에 담긴 설명";
  world.terrain!.tiles[0] = { height: -5, surface: "plain", hole: false };
  world.assets = Array.from({length: 40}, (_, i) => ({
    id: "symbol-" + i, name: "기호 " + i, shape: "box", color: "#243240", solid: false, text: "글자 " + i,
  }));
  world.objects = world.assets.map((asset, i) => ({ id: "placed-" + i, asset: asset.id, x: i % 12, z: Math.floor(i / 12), scale: 1, rotation: 0 }));
  expect((await request.post(url + ARCHIVE_PATH, { data: world, headers: { Authorization: "Bearer " + "6".repeat(64), ...pinHeader(playPin) } })).status()).toBe(400);
  await save(page).click();
  await page.getByLabel("파일 이름").fill("현재 세계 재생");
  await page.getByRole("button", { name: "아카이브 저장" }).click();
  const publishDialog = page.getByRole("dialog", { name: "아카이브 저장" });
  await expect(publishDialog.locator(".file-choices button")).toHaveText(["만들기용", "플레이용"]);
  await expect(publishDialog.getByLabel("소개")).toHaveCount(0);
  await publishDialog.getByRole("button", { name: "플레이용", exact: true }).click();
  const savePlay = publishDialog.getByRole("button", { name: "저장", exact: true });
  await publishDialog.getByLabel(pinPrompt).fill(playPin);
  await expect(savePlay).toBeDisabled();
  await publishDialog.getByLabel("소개", { exact: true }).fill("함께 지은 첫 번째 길");
  const [currentPlay] = await Promise.all([nextUpload(page), savePlay.click()]);
  expect(currentPlay.ok()).toBe(true);
  await openArchive(page);
  const archive = page.getByRole("dialog", { name: "아카이브" });
  await expect(archive.locator(".dialog-tabs button")).toHaveText(["만들기용", "플레이용"]);
  await expect(archive.getByRole("listitem").getByRole("button", { name: working.title, exact: true })).toBeVisible();
  await expect(archive.locator("time")).toHaveCount(0);
  await expect(page.getByRole("listitem").filter({ hasText: "현재 세계 재생" })).toHaveCount(0);
  await archive.getByRole("button", { name: "플레이용", exact: true }).click();
  await expect(archive.getByRole("link", { name: "현재 세계 재생", exact: true })).toHaveAccessibleDescription("함께 지은 첫 번째 길");
  await expect(archive.locator("time")).toHaveCount(0);
  await page.getByLabel("파일 올리기").setInputFiles({ name: "old.whistle.JSON", mimeType: "application/octet-stream", buffer: Buffer.from(JSON.stringify(world)) });
  await expect(page.getByRole("heading", { name: "파일 올리기", exact: true })).toBeVisible();
  await expect(page.getByLabel("파일 이름")).toHaveValue(world.title);
  await page.getByLabel("파일 이름").fill("기호 마흔");
  await expect(page.getByRole("button", { name: "저장", exact: true })).toBeDisabled();
  await page.getByLabel(pinPrompt).fill(editPin);
  await expect(page.getByRole("button", { name: "저장", exact: true })).toBeDisabled();
  const intro = archive.getByLabel("소개", { exact: true });
  await expect(intro).toHaveAttribute("maxlength", String(MAX_ARCHIVE_INTRO));
  const firstIntro = "마흔 개의 기호를 따라 걷는 길 🌿";
  await intro.fill(firstIntro);
  await page.getByRole("button", { name: "저장", exact: true }).click();
  const link = page.getByRole("link", { name: "기호 마흔", exact: true });
  await expect(link).toHaveAccessibleDescription(firstIntro);
  await expect(page.getByRole("button", { name: "이름 변경" })).toHaveCount(0);
  const href = (await link.getAttribute("href"))!;
  const playId = new URL(href, url).searchParams.get("play");
  const playPath = url + ARCHIVE_PATH + "/" + playId + "?kind=play";
  const row = archive.getByRole("listitem").filter({ has: link });
  await expect(row.getByRole("button", { name: "삭제" })).toHaveCount(0);
  await row.getByRole("button", { name: "수정" }).click();
  await expect(intro).toHaveValue(firstIntro);
  await expect(archive.getByLabel("파일 이름")).toHaveValue("기호 마흔");
  await archive.getByLabel("파일 이름").fill("마흔 갈래 길");
  await archive.getByLabel(pinPrompt).fill(playPin);
  await archive.getByRole("button", { name: "저장" }).click();
  await expect(archive.getByRole("alert")).toHaveText("암호가 맞지 않아요.");
  expect(await (await request.get(playPath)).json()).toEqual({ ...world, title: "기호 마흔" });
  const latestIntro = "기호와 소리로 이어지는 길";
  const otherEdit = await request.patch(playPath, { data: { intro: latestIntro }, headers: pinHeader(editPin) });
  expect(otherEdit.ok()).toBe(true);
  await archive.getByLabel(pinPrompt).fill(editPin);
  const [renamed] = await Promise.all([page.waitForResponse(r => r.request().method() === "PATCH"), archive.getByRole("button", { name: "저장" }).click()]);
  expect(renamed.request().postDataJSON()).toEqual({ title: "마흔 갈래 길" });
  const renamedLink = page.getByRole("link", { name: "마흔 갈래 길", exact: true });
  await expect(renamedLink).toHaveAccessibleDescription(latestIntro);
  await expect(renamedLink).toHaveAttribute("href", href);
  await archive.getByRole("listitem").filter({ has: renamedLink }).getByRole("button", { name: "수정" }).click();
  const finalIntro = "길 사이에 숨은 소리를 찾아보세요.";
  await intro.fill(finalIntro);
  await archive.getByLabel(pinPrompt).fill(editPin);
  await archive.getByRole("button", { name: "저장" }).click();
  await expect(renamedLink).toHaveAccessibleDescription(finalIntro);
  await archive.getByRole("button", { name: "닫기" }).click();
  await openArchive(page);
  await archive.getByRole("button", { name: "플레이용", exact: true }).click();
  await expect(renamedLink).toHaveAccessibleDescription(finalIntro);
  const editedRow = archive.getByRole("listitem").filter({ has: renamedLink });
  for (const width of [375, 820]) {
    await page.setViewportSize({ width, height: 800 });
    const description = editedRow.getByText(finalIntro, { exact: true });
    const editButton = editedRow.getByRole("button", { name: "수정" });
    await expect(description).toBeInViewport();
    await expect(editButton).toBeInViewport();
    const bounds = (await description.boundingBox())!;
    expect(bounds.x + bounds.width).toBeLessThanOrEqual((await editButton.boundingBox())!.x);
  }
  const [player] = await Promise.all([context.waitForEvent("page"), renamedLink.click()]);
  try {
    await player.bringToFront();
    await expect(player).toHaveTitle("마흔 갈래 길");
    await expect(player.locator(".play-shell canvas[data-ready=true]")).toBeVisible({timeout: 20000});
    await expect(player.getByRole("button", { name: /만들기|파일 저장|불러오기/ })).toHaveCount(0);
    expect(new URL(player.url()).searchParams.get("play")).toBe(playId);
    const stored = await (await request.get(playPath)).json();
    expect(stored).toEqual({ ...world, title: "마흔 갈래 길" });
    expect((await request.delete(playPath, { headers: pinHeader(playPin) })).status()).toBe(403);
    expect((await request.get(url + ARCHIVE_PATH + "/" + playId)).status()).toBe(404);
  } finally { await player.close(); }
  await expect(renamedLink).toBeVisible();
  const headers = { Authorization: (await currentPlay.request().headerValue("authorization"))!, ...pinHeader(playPin) };
  for (const header of [{}, introHeader(" "), introHeader("가".repeat(MAX_ARCHIVE_INTRO + 1))]) {
    const invalid = await request.post(url + ARCHIVE_PATH + "?kind=play&source=file", { headers: { ...headers, ...header }, data: working });
    expect(invalid.status()).toBe(422);
  }
  const playCopy = await request.post(url + ARCHIVE_PATH + "?kind=play&source=file", {
    headers: { ...headers, ...introHeader("다른 파일의 소개") },
    data: { ...working, title: "같은 세계의 다른 파일" },
  });
  expect(playCopy.ok()).toBe(true);
  const editorPlayId = (await currentPlay.json()).id;
  for (const [kind, prefix] of [["edit", "worlds"], ["play", "play"]]) {
    const response = await request.get(url + ARCHIVE_PATH, { params: { kind } });
    const listing: ArchivePage = await response.json();
    const entry = listing.items.find(item => item.id === editorPlayId)!;
    const stored = objects.get(prefix + "/" + editorPlayId + ".json")!;
    if (kind === "play") expect(entry.updatedAt).toBe((await currentPlay.json()).updatedAt);
    else expect(new Date(entry.updatedAt).toUTCString()).toBe(stored.date.toUTCString());
  }
  expect((await playCopy.json()).id).not.toBe(editorPlayId);
  await expect(page.getByRole("listitem").filter({ hasText: "현재 세계 재생" })).toBeVisible();
  const playRow = page.getByRole("listitem").filter({ hasText: "현재 세계 재생" });
  await playRow.getByRole("button", { name: "수정" }).click();
  await page.getByLabel("파일 이름").fill("");
  await expect(page.getByRole("button", { name: "삭제", exact: true })).toBeDisabled();
  await page.getByLabel(pinPrompt).fill(playPin);
  await page.getByRole("button", { name: "삭제" }).click();
  await expect(renamedLink).toBeVisible();
  expect((await request.get(url + ARCHIVE_PATH + "/" + editorPlayId + "?kind=play")).status()).toBe(404);
  expect((await request.get(url + ARCHIVE_PATH + "/" + editorPlayId)).ok()).toBe(true);
  expect(await savedWorld(page)).toEqual(working);
});
