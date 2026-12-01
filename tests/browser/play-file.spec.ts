import { expect, test } from "@playwright/test";
import { pathToFileURL } from "node:url";
import { MEETING_START } from "../../lib/meeting";
import { terrainFixtures } from "../terrain-fixtures";
import { withEmptyContent } from "./content-fixture";
import { wavFile } from "../../lib/audio/pd-sounds";

test("a local play file runs offline, plays placed sound, and saves edits into a new HTML file", async ({ page, browser }, info) => {
  test.setTimeout(90_000);
  const world = withEmptyContent(terrainFixtures().flat, "image");
  world.title = "나의 세계";
  world.description = "별 </script> & 달";
  const wave = Float32Array.from({ length: 8000 }, (_, i) => Math.sin(i * .21) * .6);
  const data = "data:audio/wav;base64," + Buffer.from(wavFile([wave], 8000)).toString("base64");
  world.assets.push({ id: "voice", shape: "sphere", solid: false, name: "1", color: "#333333",
    sound: { data, volume: 1, duration: 1, mode: "loop", radius: 3 } });
  world.objects.push({ id: "voice-site", asset: "voice", x: MEETING_START.x, z: MEETING_START.z - 2, scale: 1, rotation: 0 });
  await page.addInitScript(w => localStorage.setItem("whistle.world.v2", JSON.stringify(w)), world);
  await page.goto(".");
  await page.getByRole("button", { name: "파일 저장", exact: true }).click();
  const fileName = "워크숍 플레이";
  await expect(page.getByLabel("파일 이름")).toHaveValue(world.title);
  await page.getByLabel("파일 이름").fill(fileName);
  await page.getByRole("button", { name: "로컬 저장", exact: true }).click();
  await expect(page.getByLabel("파일 이름")).toHaveValue(fileName);
  await expect(page.getByRole("dialog").locator(".file-choices button")).toHaveText(["만들기용 (JSON)", "플레이용 (HTML)"]);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "플레이용 (HTML)", exact: true }).click()]);
  expect(download.suggestedFilename().normalize("NFC")).toBe(fileName + ".html");
  const path = info.outputPath("world.html");
  await download.saveAs(path);

  const context = await browser.newContext({ offline: true });
  try {
    await context.addInitScript(() => {
      const connect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
        if (args[0] instanceof AudioDestinationNode) {
          const meter = this.context.createAnalyser();
          Reflect.apply(connect, this, [meter]);
          const samples = new Float32Array(meter.fftSize);
          Object.assign(window, { playFilePeak: () => {
            meter.getFloatTimeDomainData(samples);
            return samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
          } });
        }
        return Reflect.apply(connect, this, args);
      } as typeof connect;
    });
    const player = await context.newPage();
    const requests: string[] = [], errors: string[] = [];
    player.on("request", req => { if (/^https?:/.test(req.url())) requests.push(req.url()); });
    player.on("websocket", ws => requests.push(ws.url()));
    player.on("pageerror", error => errors.push(error.message));
    await player.goto(pathToFileURL(path).href);
    await expect(player.getByRole("button", { name: "만들기로 돌아가기" })).toBeVisible();
    await expect(player).toHaveTitle(fileName);
    await player.keyboard.press("Backquote");
    const debug = player.locator(".play-shell pre");
    await expect(debug).toContainText("오디오 running", { timeout: 20_000 });
    await expect(debug).toContainText("배치한 소리 1");
    await expect.poll(() => player.evaluate(() => (window as Window & {playFilePeak?: () => number}).playFilePeak?.() ?? 0))
      .toBeGreaterThan(.001);
    await player.getByRole("button", { name: "만들기로 돌아가기" }).click();
    await player.getByRole("button", { name: "사운드 편집", exact: true }).click();
    await expect(player.getByRole("slider", { name: "들리는 거리" })).toHaveValue("3");
    const replacement = Float32Array.from({ length: 44100 }, (_, i) => Math.sin(i * .14) * .3);
    await player.getByLabel("사운드 파일", { exact: true }).setInputFiles({
      name: "edit.wav", mimeType: "audio/wav", buffer: Buffer.from(wavFile([replacement], 44100)),
    });
    await expect.poll(() => player.locator("audio").evaluate(el => (el as HTMLAudioElement).src.split(",")[0])).toBe("data:audio/mpeg;base64");
    await player.getByRole("button", { name: "저장", exact: true }).click();
    const tile = player.locator('[data-cell="0"]');
    await player.getByRole("button", { name: "높이기" }).click();
    await tile.click({ position: { x: 2, y: 2 } });
    await expect(tile).toHaveAccessibleName(/높이 1/);
    await player.getByRole("button", { name: "파일 저장", exact: true }).click();
    await expect(player.getByLabel("파일 이름")).toHaveValue(fileName);
    await player.getByLabel("파일 이름").fill("두 번째");
    const [copy] = await Promise.all([player.waitForEvent("download"), player.getByRole("button", { name: "플레이용 (HTML)", exact: true }).click()]);
    expect(copy.suggestedFilename().normalize("NFC")).toBe("두 번째.html");
    const copyPath = info.outputPath("edited.html");
    await copy.saveAs(copyPath);
    await player.goto(pathToFileURL(copyPath).href);
    await expect(player.getByRole("button", { name: "만들기로 돌아가기" })).toBeVisible();
    const saved = JSON.parse((await player.locator("#whistle-world").textContent())!);
    expect(saved.description).toBe(world.description);
    expect(saved.terrain.tiles[0].height).toBe(1);
    const recording = saved.assets.find((a: {id:string}) => a.id === "voice").sound;
    expect(recording.data).toMatch(/^data:audio\/mpeg;base64,/);
    expect(recording.radius).toBe(3);
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});
