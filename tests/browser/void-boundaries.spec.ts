import { test, expect, type Page } from "@playwright/test";
import { createMeetingWorld, localMeetingView, meetingCell, type MeetingMessage, type MeetingView } from "../../lib/meeting";
import { createMeetingCodec } from "../../lib/meeting-wire";
import { flatTerrain, LEVEL } from "../../lib/terrain";
import { ARCHIVE_PATH } from "../../lib/archive-protocol";
import type { World } from "../../lib/world";
import { savedWorld, seedRoundTerrain } from "./world-storage";
import { probePd, pdMessages } from "./pd-probe";

test.setTimeout(150_000);

async function prepare(page: Page, world: World) {
  await probePd(page);
  let view: MeetingView | undefined;
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("websocket", socket => {
    if (!socket.url().includes("/whistle/meeting?")) return;
    const codec = createMeetingCodec();
    socket.on("framereceived", ({ payload }) => {
      const message = codec.decode<MeetingMessage>(payload.toString());
      if (message?.type === "state") view = message.view;
      if (message?.type === "error") errors.push(message.message);
    });
  });
  await page.route(/\/components\/whistle\/Scene\.tsx(\?|$)/, async route => {
    const response = await route.fetch();
    const marker = "const portalScene = createPortalScene(world.size);";
    const source = await response.text();
    expect(source).toContain(marker);
    const body = source.replace(marker, `
      if (mode === "play") globalThis.__boundaryPose = (x, z, yaw) => {
        player.x = x; player.z = z; player.yaw = targetYaw = yaw;
      };
      ${marker}`).replace("pixelRenderer.render(scene, camera);", `
      if (mode === "play") {
        globalThis.__boundaryElapsed = (globalThis.__boundaryElapsed ?? 0) + dt;
        globalThis.__boundaryState = { x: player.x, z: player.z, falling: !!falling,
          elapsed: globalThis.__boundaryElapsed,
          ground: floorHeight(worldRef.current, player.x, player.z, structures) };
        if (falling) globalThis.__boundaryFalls = (globalThis.__boundaryFalls ?? 0) + 1;
      }
      pixelRenderer.render(scene, camera);`);
    await route.fulfill({ response, body });
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, "devicePixelRatio", { value: .5 });
    localStorage.setItem("whistle.language", "ko");
  });
  await seedRoundTerrain(page,world);
  return { view: () => view!, errors };
}

async function ready(page: Page) {
  await page.bringToFront();
  await expect(page.locator("main")).toHaveAttribute("data-meeting-status", "online");
  await expect(page.locator(".live-preview canvas")).toHaveAttribute("data-ready", "true");
}
async function play(page: Page) {
  await page.bringToFront();
  await page.getByRole("button", { name: "플레이", exact: true }).click();
  await expect(page.locator(".play-shell canvas")).toHaveAttribute("data-ready", "true");
}
const pose = (page: Page, x: number, z: number, yaw: number) => page.evaluate(
  p => (globalThis as any).__boundaryPose(p.x, p.z, p.yaw), { x, z, yaw });
const state = (page: Page): Promise<{ x: number; z: number; falling: boolean; elapsed: number; ground: number | null }> =>
  page.evaluate(() => (globalThis as any).__boundaryState);
const falls = (page: Page) => page.evaluate(() => (globalThis as any).__boundaryFalls ?? 0);
async function advance(page: Page, seconds: number) {
  const end = (await state(page)).elapsed + seconds;
  await expect.poll(async () => (await state(page)).elapsed, { timeout: 20_000 }).toBeGreaterThanOrEqual(end);
}

test("two players stop at rounded void edges on desktop and mobile; only a hole causes falling", async ({ browser, baseURL }) => {
  const ca = await browser.newContext({ baseURL, viewport: { width: 640, height: 480 } });
  const cb = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  const a = await ca.newPage(), b = await cb.newPage();
  const world = createMeetingWorld(17);
  world.timeOfDay = "noon";
  world.terrain!.tiles.forEach(tile => { if (!tile.void && tile.surface === "plain") tile.height = -5; });
  world.terrain!.tiles[(world.start.z - 1) * world.size + world.start.x].hole = true;
  const aa = await prepare(a, world), bb = await prepare(b, world);
  try {
    const url = `?meeting=void-corners-${Date.now()}`;
    await a.goto(url); await ready(a);
    await b.goto(url); await ready(b);
    await expect(a.locator(".presence-number")).toHaveText("2");
    for (const page of [a, b]) {
      await play(page);
      await pose(page, 19.34, 10.34, Math.PI * .75);
      await page.keyboard.down("KeyW");
      await advance(page, .4);
      const edge = await state(page);
      expect(edge.x).toBeGreaterThan(19.25);
      expect(edge.z).toBeGreaterThan(10.25);
      expect(edge.ground).toBeCloseTo(-5 * LEVEL);
      await page.keyboard.press("Space");
      await advance(page, 1.1);
      await page.keyboard.up("KeyW");
      expect(await falls(page)).toBe(0);
      expect((await state(page)).ground).not.toBeNull();
      await pose(page, 19.4, 10.4, 0);
      await advance(page, .25);
      await expect.poll(async () => (await state(page)).ground).not.toBeNull();
      expect(await falls(page)).toBe(0);
      await pose(page, 19, 9.65, 0);
      await page.keyboard.down("KeyW");
      try { await expect.poll(() => falls(page)).toBeGreaterThan(0); }
      finally { await page.keyboard.up("KeyW"); }
      await page.keyboard.press("Escape");
    }
    expect([...aa.errors, ...bb.errors]).toEqual([]);
  } finally { await ca.close(); await cb.close(); }
});

test("losing my relay connection returns me safely and removes the black footing after I walk home offline", async ({ page }) => {
  const world=createMeetingWorld(17);
  world.terrain={...flatTerrain(world.size),floating:true};
  const observed=await prepare(page,world);
  let disconnect=()=>{};
  await page.routeWebSocket(/\/whistle\/meeting\?/,socket=>{
    const id=new URL(socket.url()).searchParams.get("id")!;
    const view=localMeetingView(id,world);
    const gate={id:"offline-return",members:[id,"peer"] as [string,string],x:12,z:4,built:true,opened:true,online:true};
    view.connections=[gate];view.joined=[id,"peer"];
    view.ownWorld.connectionFootings=[{id:gate.id,side:0,row:4,built:true,created:1}];
    for(const x of [11,12])view.world.terrain!.tiles[meetingCell(x,4)]={height:0,surface:"plain"};
    view.reset={id:1,player:{x:11,z:4,yaw:Math.PI/2,grounded:true}};
    socket.send(JSON.stringify({type:"state",view,presence:{peers:[{id,online:true},{id:"peer",online:true}],canWhistle:true,onlineCount:2}}));
    disconnect=()=>socket.close({code:4002});
  });
  await page.goto(`?meeting=offline-footing-${Date.now()}`);await ready(page);await play(page);
  await expect.poll(async()=>(await state(page)).x).toBeCloseTo(11,1);
  await advance(page,.25);disconnect();
  await expect(page.locator("main")).toHaveAttribute("data-meeting-status","offline");
  await expect.poll(async()=>(await state(page)).x).toBeCloseTo(12,1);
  expect((await state(page)).ground).not.toBeNull();
  await pose(page,12,4,Math.PI/2);await page.keyboard.down("KeyW");
  try{await expect.poll(async()=>(await state(page)).x).toBeGreaterThan(13.1);}
  finally{await page.keyboard.up("KeyW");}
  expect(await falls(page)).toBe(0);
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-connection], [data-approach]')).toHaveCount(0);
  await expect.poll(async()=>(await savedWorld(page)).connectionFootings?.length).toBe(0);
  expect(observed.errors).toEqual([]);
});

test("crossing a lemon footing unlocks both editors, keeps turn deliveries and returns disconnected visitors safely", async ({ browser, baseURL }, info) => {
  test.setTimeout(310_000);
  const ca = await browser.newContext({ baseURL, viewport: { width: 640, height: 480 } });
  const cb = await browser.newContext({ baseURL, viewport: { width: 640, height: 480 } });
  const cc = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  const a = await ca.newPage(), b = await cb.newPage();
  const world = createMeetingWorld(17);
  world.terrain = { ...flatTerrain(world.size), floating: true };
  world.timeOfDay = "noon";
  const aa = await prepare(a, world), bb = await prepare(b, world);
  try {
    const url = `?meeting=void-footing-${Date.now()}`;
    await a.goto(url); await ready(a);
    await b.goto(url); await ready(b);
    await expect(b.locator('.workspace [data-turn]')).toHaveAttribute("data-turn", "other");
    await a.getByRole("button", { name: "장면 제목 입력", exact: true }).click();
    await a.getByRole("textbox", { name: "텍스트 입력", exact: true }).fill("건너갈 장면");
    await a.getByRole("button", { name: "저장", exact: true }).click();
    await play(a); await a.keyboard.press("Escape");
    await expect(b.locator('.received-material')).toHaveCount(0);
    await b.getByRole("button", { name: "장면 제목 입력", exact: true }).click();
    await b.getByRole("textbox", { name: "텍스트 입력", exact: true }).fill("연결 직후 보내는 장면");
    await b.getByRole("button", { name: "저장", exact: true }).click();
    await play(b);
    await expect(b.getByRole("button", {name: "휘슬", exact: true})).toBeDisabled();
    await expect(b.locator('.meeting-whistle circle')).toHaveCSS("fill", "rgb(17, 17, 17)");
    await expect.poll(() => bb.view()?.approaches.length).toBe(1);
    const outline = bb.view().approaches[0];
    await pose(b, 13.15, outline.z, -Math.PI / 2);
    await b.keyboard.down("KeyW");
    await advance(b, .6);
    await b.keyboard.up("KeyW");
    expect((await state(b)).x).toBeGreaterThanOrEqual(12.58);
    expect(await falls(b)).toBe(0);
    await b.keyboard.press("Escape");
    await expect(b.locator('.workspace [data-turn]')).toHaveAttribute("data-turn", "own", { timeout: 65_000 });
    await expect(b.getByRole("button", { name: "배치: 건너갈 장면", exact: true })).toBeVisible();
    await b.getByRole("button", { name: "배치: 건너갈 장면", exact: true }).click();
    await b.locator('[data-cell="126"]').click();
    await expect.poll(() => bb.view().connections.length).toBe(1);
    const gate = bb.view().connections[0];
    await expect(a.locator('.workspace [data-turn]')).toHaveAttribute("data-turn", "other");
    await play(b);
    await pose(b, 13.15, gate.z, -Math.PI / 2);
    await b.keyboard.down("KeyW");
    try { await expect.poll(async () => (await state(b)).x, { timeout: 10_000 }).toBeLessThan(11.3); }
    finally { await b.keyboard.up("KeyW"); }
    expect(bb.view().joined).toHaveLength(2);
    expect(await falls(b)).toBe(0);
    await expect(b.getByRole("button", {name: "휘슬", exact: true})).toBeEnabled();
    await expect(b.locator('.meeting-whistle circle')).toHaveCSS("fill", "rgb(243, 239, 145)");
    await b.getByRole("button", {name: "휘슬", exact: true}).click();
    await expect.poll(async () => (await pdMessages(b, "whistle-blow")).length).toBe(1);
    await b.keyboard.press("Escape");
    for (const [page, observed] of [[a, aa], [b, bb]] as const) {
      await expect(page.locator('.turn-status')).toHaveCount(0);
      await expect(page.getByRole("button", { name: "높이기", exact: true })).toBeEnabled();
      await page.getByRole("button", { name: "높이기", exact: true }).click();
      await page.locator('[data-cell="0"]').click({position:{x:2,y:2}});
      await expect.poll(() => observed.view().ownWorld.terrain!.tiles[0].height).toBe(1);
      await page.getByRole("button", { name: "되돌리기", exact: true }).click();
      await expect.poll(() => observed.view().ownWorld.terrain!.tiles[0].height).toBe(0);
    }
    await expect(a.getByRole("button", { name: "배치: 연결 직후 보내는 장면", exact: true })).toBeVisible({timeout:70_000});
    const prompt = a.locator('[data-symbol-kind="image"][data-empty-symbol="true"]');
    await prompt.click();
    await a.getByRole("dialog").locator('input[type="file"]').setInputFiles({
      name: "after-connection.png", mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64"),
    });
    await a.getByRole("button", { name: "저장", exact: true }).click();
    await expect(b.locator('.received-material')).toHaveCount(2,{timeout:70_000});
    await expect.poll(async () => (await savedWorld(b)).assets.filter(a => a.received).length).toBe(2);
    await expect(a.locator('.turn-status')).toHaveCount(0);
    await a.screenshot({ path: info.outputPath("connected-free-editor.png"), fullPage: true });
    // Only B has crossed. Both sides can open a file while keeping their original pair.
    const local = {...createMeetingWorld(52),title:"연결 뒤 연 로컬 파일"};
    local.terrain = world.terrain;
    await a.getByRole("button",{name:"불러오기",exact:true}).click();
    const chooser = a.waitForEvent("filechooser");
    await a.getByRole("button",{name:"로컬 파일",exact:true}).click();
    await (await chooser).setFiles({name:"linked.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(local))});
    await expect.poll(() => aa.view().ownWorld.title).toBe(local.title);
    await expect.poll(async () => (await savedWorld(a)).title).toBe(local.title);
    expect(bb.view().ownWorld.title).toBe("연결 직후 보내는 장면");
    const archived = {...createMeetingWorld(83),terrain:world.terrain,title:"연결 뒤 연 아카이브"};
    const archiveId = "a".repeat(64);
    await b.route("**"+ARCHIVE_PATH,route=>route.fulfill({json:{items:[{id:archiveId,title:archived.title,updatedAt:"2026-01-01"}]}}));
    await b.route("**"+ARCHIVE_PATH+"/"+archiveId,route=>route.fulfill({json:archived}));
    await b.getByRole("button",{name:"불러오기",exact:true}).click();
    await b.getByRole("button",{name:"아카이브",exact:true}).click();
    await b.getByRole("button",{name:new RegExp(archived.title)}).click();
    await expect.poll(() => bb.view().ownWorld.title).toBe(archived.title);
    await expect.poll(async () => (await savedWorld(b)).title).toBe(archived.title);
    for (const page of [a,b]) await expect(page.locator(".presence-count")).toHaveAttribute("aria-pressed","true");
    expect(aa.view().ownWorld.title).toBe(local.title);
    expect(bb.view().connections[0].id).toBe(gate.id);
    await play(b);
    await pose(b, 11, gate.z, -Math.PI / 2);
    await advance(b, .25);
    await a.close();
    await expect.poll(() => bb.view().reset.reason).toBe("disconnect");
    await expect(b.getByRole("button", {name: "휘슬", exact: true})).toBeDisabled();
    await expect(b.locator('.meeting-whistle circle')).toHaveCSS("fill", "rgb(17, 17, 17)");
    await expect.poll(async () => (await state(b)).x).toBeCloseTo(12, 1);
    expect((await state(b)).ground).not.toBeNull();
    await pose(b, 12, gate.z, -Math.PI / 2);
    await b.keyboard.down("KeyW");
    await advance(b, .6);
    await b.keyboard.press("Space");
    await advance(b, 1.1);
    await b.keyboard.up("KeyW");
    expect((await state(b)).x).toBeGreaterThanOrEqual(11.58);
    expect((await state(b)).ground).not.toBeNull();
    expect(await falls(b)).toBe(0);
    await expect.poll(() => bb.view().connections.length).toBe(1);
    expect(bb.view().connections[0].online).toBe(false);
    const c = await cc.newPage(), observedC = await prepare(c, world);
    await c.goto(url); await ready(c);
    await expect.poll(() => bb.view().recipients, {timeout:65_000}).toEqual([observedC.view().id]);
    expect(bb.view().approaches).toHaveLength(0);
    expect(bb.view().connections[0].id).toBe(gate.id);
    expect((await state(b)).ground).not.toBeNull();
    await b.bringToFront();
    await pose(b, 12, gate.z, Math.PI / 2);
    await b.keyboard.down("KeyW");
    try { await expect.poll(async () => (await state(b)).x).toBeGreaterThan(13.1); }
    finally { await b.keyboard.up("KeyW"); }
    await expect.poll(() => bb.view().connections.length).toBe(0);
    await expect.poll(() => bb.view().approaches.length).toBe(1);
    expect((await state(b)).ground).not.toBeNull();
    expect(await falls(b)).toBe(0);
    await b.keyboard.press("Escape");
    await expect(b.locator('[data-connection]')).toHaveCount(0);
    await expect(b.locator('[data-approach-online="true"]')).toHaveCount(1);
    await expect.poll(async () => (await savedWorld(b)).connectionFootings?.length).toBe(1);
    await b.locator("input[type=file]").setInputFiles({name:"previous.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(local))});
    await expect.poll(async()=>(await savedWorld(b)).title).toBe(local.title);
    expect(bb.view().recipients).toEqual([observedC.view().id]);
    await b.getByRole("button", { name: "함께하기", exact: true }).click();
    await expect(b.locator('[data-connection], [data-approach]')).toHaveCount(0);
    await expect.poll(async () => (await savedWorld(b)).connectionFootings?.length).toBe(0);
    await play(b);
    await expect.poll(async () => (await state(b)).ground).not.toBeNull();
    expect(await falls(b)).toBe(0);
    expect([...aa.errors, ...bb.errors, ...observedC.errors]).toEqual([]);
  } finally { await ca.close(); await cb.close(); await cc.close(); }
});
