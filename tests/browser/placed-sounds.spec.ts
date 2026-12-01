import { savedWorld } from "./world-storage";
import { test, expect, type Page } from "@playwright/test";
import { terrainFixtures } from "../terrain-fixtures";
import { probePd, pdProbe } from "./pd-probe";
import { withEmptyContent } from "./content-fixture";

test.setTimeout(90_000);

function wav(seconds = 0.5) {
  const rate = 44100, count = Math.floor(rate * seconds), bytes = Buffer.alloc(44 + count * 2);
  bytes.write("RIFF"); bytes.writeUInt32LE(36 + count * 2, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++) bytes.writeInt16LE(Math.round(Math.sin(i / rate * Math.PI * 880) * 8000), 44 + i * 2);
  return bytes;
}
type Probe = { contexts: AudioContext[]; split?: ChannelSplitterNode; analysers?: Map<number, AnalyserNode> };
const probe = (page: Page) => page.evaluate(() => {
  const w = window as typeof window & { soundProbe: Probe; Pd4WebAudioWorkletNode?: AudioWorkletNode;
    pdProbe: { messages: { bus: string; value: (number | string)[] }[] } };
  const p = w.soundProbe, slots = new Map<number, { patch: string; channels: number[] }>();
  let started = 0;
  for (const message of w.pdProbe.messages) {
    const [slot, patch, , left, right] = message.value;
    if (message.bus === "whistle-slot on") {
      slots.set(Number(slot), { patch: String(patch), channels: [Number(left) - 1, Number(right) - 1] });
      if (patch === "placed_sound") started++;
    } else if (message.bus === "whistle-slot off") slots.delete(Number(slot));
  }
  const active = [...slots.values()].filter(slot => slot.patch === "placed_sound");
  const node = w.Pd4WebAudioWorkletNode;
  let rms = 0, peakHz = 0;
  if (node && active.length) {
    if (!p.split) { p.split = node.context.createChannelSplitter(32); node.connect(p.split); p.analysers = new Map(); }
    for (const channel of active.flatMap(slot => slot.channels)) {
      let analyser = p.analysers!.get(channel);
      if (!analyser) { analyser = node.context.createAnalyser(); analyser.fftSize = 2048; analyser.smoothingTimeConstant = 0; p.split.connect(analyser, channel); p.analysers!.set(channel, analyser); }
      const wave = new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(wave);
      const level = Math.sqrt(wave.reduce((sum, value) => sum + value * value, 0) / wave.length);
      if (level > rms) {
        rms = level;
        const bins = new Float32Array(analyser.frequencyBinCount);
        analyser.getFloatFrequencyData(bins);
        peakHz = bins.indexOf(Math.max(...bins)) * node.context.sampleRate / analyser.fftSize;
      }
    }
  }
  return { contexts: p.contexts.map(c => c.state), started, active: active.length, rms, peakHz };
});
test.beforeEach(async ({ page }) => {
  await page.addInitScript(world => {
    if (!localStorage.getItem("whistle.world.v2")) localStorage.setItem("whistle.world.v2", JSON.stringify(world));
    localStorage.setItem("whistle.language", "ko");
    const state = window as typeof window & { soundProbe: Probe };
    state.soundProbe = { contexts: [] };
    const Original = window.AudioContext;
    window.AudioContext = class extends Original {
      constructor(options?: AudioContextOptions) { super(options); state.soundProbe.contexts.push(this); }
    };
  }, withEmptyContent(terrainFixtures().flat, "sound"));
  await probePd(page);
  await page.goto(".");
  await expect(page.getByRole("button", { name: "파일 저장", exact: true })).toHaveAttribute("aria-description", "이 브라우저에 저장됨");
});

async function upload(page: Page, seconds = 0.5) {
  await page.getByRole("button", { name: "사운드 입력", exact: true }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "사운드 불러오기", exact: true }).click();
  await (await chooser).setFiles({ name: "목소리.wav", mimeType: "audio/wav", buffer: wav(seconds) });
  await expect(page.getByRole("button", { name: "저장", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "미리 듣기", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await page.locator('[data-symbol-kind="sound"][data-empty-symbol="false"]').click();
  await page.getByRole("button", {name: "배치 삭제", exact: true}).click();
  await page.getByRole("button", {name: "배치: 1", exact: true}).click();
}

test("upload, place, save, reload, mix with Pd, pause, resume and remove", async ({ page }) => {
  await upload(page);
  await page.locator('[data-cell="126"]').click();
  await expect(page.locator('[data-cell="126"] [data-symbol-site][data-symbol-kind=sound][data-empty-symbol=false]')).toBeVisible();
  await expect.poll(() => page.locator(".sound-range").evaluateAll(cells =>
    cells.map(cell => Number(cell.getAttribute("data-cell"))))).toEqual([114, 125, 126, 127, 138]);
  await expect(page.getByRole("button", { name: "파일 저장", exact: true })).toHaveAttribute("aria-description", "이 브라우저에 저장됨");
  await page.reload();
  await expect(page.getByRole("button", { name: "배치: 1", exact: true })).toBeVisible();
  await expect(page.locator('[data-cell="126"] [data-symbol-site][data-symbol-kind=sound][data-empty-symbol=false]')).toBeVisible();
  await page.getByRole("button", { name: "플레이", exact: true }).click();
  await expect.poll(async () => (await probe(page)).active).toBe(1);
  await expect.poll(async () => (await probe(page)).rms).toBeGreaterThan(0.01);
  expect((await probe(page)).contexts).toEqual(["running"]);
  expect((await pdProbe(page)).modules).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect.poll(async () => (await probe(page)).active).toBe(0);
  await page.keyboard.press("a");
  await expect.poll(async () => (await probe(page)).active).toBe(1);
  await page.keyboard.press("Escape");
  await expect.poll(async () => (await probe(page)).active).toBe(0);
  await page.getByRole("button", { name: "배치: 1", exact: true }).click();
  await page.getByRole("button", { name: "편집", exact: true }).click();
  await page.getByRole("button", { name: "사운드 삭제" }).click();
  await expect(page.getByRole("button", { name: "배치: 1", exact: true })).toHaveCount(0);
  await expect(page.locator('[data-cell="126"] [data-symbol-site][data-symbol-kind=sound][data-empty-symbol=false]')).toHaveCount(0);
  await page.getByRole("button", { name: "되돌리기", exact: true }).click();
  await expect(page.locator('[data-cell="126"] [data-symbol-site][data-symbol-kind=sound][data-empty-symbol=false]')).toBeVisible();
});

test("rejects large, invalid and long uploads without saving", async ({ page }) => {
  await page.getByRole("button", { name: "사운드 입력", exact: true }).click();
  const file = page.getByLabel("사운드 파일", { exact: true });
  await file.setInputFiles({ name: "large.wav", mimeType: "audio/wav", buffer: Buffer.alloc(10_000_001) });
  await expect(page.getByRole("alert")).toHaveText("파일 용량이 10MB를 초과했습니다.");
  await expect(page.getByRole("alert")).toHaveCount(0, { timeout: 7000 });
  await file.setInputFiles({ name: "invalid.wav", mimeType: "audio/wav", buffer: Buffer.from("invalid") });
  await expect(page.getByRole("alert")).toContainText("재생할 수 없습니다.");
  await file.setInputFiles({ name: "long.wav", mimeType: "audio/wav", buffer: wav(61) });
  await expect(page.getByRole("alert")).toContainText("1분을 초과");
  await expect(page.getByRole("button", { name: "저장", exact: true })).toBeDisabled();
});

test("sound placement limit and portable world file roundtrip", async ({ page }) => {
  await upload(page);
  const cells = await page.locator('[data-cell]').filter({hasNot:page.locator('[data-empty-symbol="true"]')}).evaluateAll(nodes=>nodes.slice(0,21).map(node=>node.getAttribute("data-cell")));
  for (const cell of cells) await page.locator(`[data-cell="${cell}"]`).click();
  await expect(page.locator("[data-symbol-site][data-symbol-kind=sound][data-empty-symbol=false]")).toHaveCount(20);
  const limit = page.getByRole("status").filter({ hasText: "20개" });
  await expect(limit).toBeVisible();
  await expect(limit).toHaveCSS("position", "static");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "파일 저장", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "로컬 저장", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "만들기용 (JSON)", exact: true }).click();
  const path = await (await download).path();
  await page.getByRole("button", { name: "편집", exact: true }).click();
  await page.getByRole("button", { name: "사운드 삭제" }).click();
  await expect(page.locator("[data-symbol-site][data-symbol-kind=sound][data-empty-symbol=false]")).toHaveCount(0);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "불러오기", exact: true }).click();
  await page.getByRole("dialog", { name: "불러오기" }).getByRole("button", { name: "로컬 파일" }).click();
  await (await chooser).setFiles(path!);
  await expect(page.locator("[data-symbol-site][data-symbol-kind=sound][data-empty-symbol=false]")).toHaveCount(20);
  await expect(page.getByRole("button", { name: "배치: 1", exact: true })).toBeVisible();
});

test("sound editor fits mobile and updates the existing material", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await upload(page, 5);
  for (const cell of [125, 126]) await page.locator(`[data-cell="${cell}"]`).click();
  await page.getByRole("button", { name: "배치: 1", exact: true }).click();
  await page.locator('[data-cell="126"] [data-symbol-site][data-symbol-kind=sound][data-empty-symbol=false]').click();
  await expect(page.getByLabel("사운드 이름", { exact: true })).toHaveValue("1");
  await expect(page.getByLabel("사운드 이름", { exact: true })).toHaveAttribute("maxlength", "12");
  await page.getByLabel("사운드 이름", { exact: true }).fill("물소리");
  await expect(page.getByRole("dialog")).not.toContainText("10MB");
  const radius = page.getByRole("slider", { name: "들리는 거리", exact: true });
  const volume = page.getByRole("slider", { name: "볼륨", exact: true });
  await expect(radius).toHaveValue("1");
  await expect(radius).toHaveAttribute("min", "1");
  await expect(radius).toHaveAttribute("max", "6");
  await expect(radius).toHaveAttribute("step", "1");
  await radius.fill("6");
  await expect(radius).toHaveAttribute("aria-valuetext", "6칸");
  await volume.fill("0.4");
  await page.getByRole("button", { name: "미리 듣기", exact: true }).click();
  await expect(page.locator("audio")).toHaveJSProperty("paused", false);
  await expect(page.locator(".sound-sliders output")).toHaveText(["40%", "6칸"]);
  await page.getByRole("button", { name: "미리 듣기 일시정지", exact: true }).click();
  await expect(page.locator("audio")).toHaveJSProperty("paused", true);
  await expect(page.getByRole("button", { name: "반복", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "한 번", exact: true }).click();
  await expect(page.getByRole("button", { name: "한 번", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "반복", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("dialog")).toBeVisible();
  for (const width of [320, 820, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const track = (await volume.boundingBox())!;
    const distanceTrack = (await radius.boundingBox())!;
    expect(distanceTrack.x).toBeCloseTo(track.x, 0);
    expect(distanceTrack.width).toBeCloseTo(track.width, 0);
    expect(await page.getByRole("dialog").evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
  }
  const playbackSize = await page.getByRole("button", { name: "한 번", exact: true }).boundingBox();
  expect(playbackSize!.width).toBeLessThan(65);
  await page.screenshot({ path: "/tmp/whistle-sound-editor-mobile.png" });
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByRole("button", { name: "파일 저장", exact: true })).toHaveAttribute("aria-description", "이 브라우저에 저장됨");
  const sounds = (await savedWorld(page)).assets.filter(a=>a.sound).map(a=>[a.name,a.sound!.radius,a.sound!.mode,a.sound!.volume]);
  expect(sounds).toEqual([["물소리", 6, "approach", 0.4]]);
  await page.reload();
  await page.getByRole("button", { name: "배치: 물소리", exact: true }).click();
  await expect(page.locator('[data-cell="54"]')).toHaveClass(/sound-range/);
  await expect(page.locator('[data-cell="42"]')).not.toHaveClass(/sound-range/);
  await page.getByRole("button", { name: "편집", exact: true }).click();
  await expect(radius).toHaveValue("6");
});

test("the sound two tiles away plays slower on lowered terrain and faster on raised terrain", async ({ page }) => {
  await upload(page, 1);
  const tile = page.locator('[data-cell="102"]');
  await tile.click();
  await tile.locator('[data-symbol-kind="sound"][data-empty-symbol="false"]').click();
  await page.getByRole("slider", { name: "들리는 거리", exact: true }).fill("3");
  await page.getByRole("button", { name: "저장", exact: true }).click();
  const listen = async (hz: number) => {
    await page.getByRole("button", { name: "플레이", exact: true }).click();
    await expect.poll(async () => Math.abs((await probe(page)).peakHz - hz)).toBeLessThan(20);
    await page.keyboard.press("Escape");
  };
  await listen(440);
  await page.getByRole("button", { name: "낮추기", exact: true }).click();
  for (let i = 0; i < 6; i++) await tile.click({ position: { x: 2, y: 2 } });
  await expect(tile).toHaveAccessibleName(/높이 -5/);
  await listen(220);
  await page.getByRole("button", { name: "높이기", exact: true }).click();
  for (let i = 0; i < 11; i++) await tile.click({ position: { x: 2, y: 2 } });
  await expect(tile).toHaveAccessibleName(/높이 5/);
  await listen(880);
});

test("uploaded stereo WAV is compressed, keeps stereo and can be previewed", async ({ page }) => {
  const rate = 44100, count = rate * 2, bytes = Buffer.alloc(44 + count * 4);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 4, 28); bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(count * 4, 40);
  for (let i = 0; i < count; i++) {
    bytes.writeInt16LE(Math.round(Math.sin(i / rate * Math.PI * 880) * 8000), 44 + i * 4);
    bytes.writeInt16LE(Math.round(Math.sin(i / rate * Math.PI * 1320) * 4000), 46 + i * 4);
  }
  await page.getByRole("button", { name: "사운드 입력", exact: true }).click();
  await page.getByLabel("사운드 파일", { exact: true }).setInputFiles({ name: "stereo.wav", mimeType: "audio/wav", buffer: bytes });
  await expect(page.getByRole("button", { name: "저장", exact: true })).toBeEnabled();
  const result = await page.locator("audio").evaluate(async element => {
    const data = (element as HTMLAudioElement).src;
    const encoded = await (await fetch(data)).arrayBuffer();
    const buffer = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(encoded.slice(0));
    const left = buffer.getChannelData(0), right = buffer.getChannelData(1);
    let difference = 0;
    for (let i = 0; i < left.length; i++) difference += Math.abs(left[i] - right[i]);
    return { dataPrefix: data.slice(0, 23), bytes: encoded.byteLength, channels: buffer.numberOfChannels, duration: buffer.duration, difference };
  });
  expect(result.dataPrefix).toBe("data:audio/mpeg;base64,");
  expect(result.bytes).toBeLessThan(bytes.length / 3);
  expect(result.channels).toBe(2);
  expect(result.duration).toBeGreaterThanOrEqual(2);
  expect(result.duration).toBeLessThan(2.1);
  expect(result.difference).toBeGreaterThan(1);
  await page.getByRole("button", { name: "미리 듣기", exact: true }).click();
  await expect(page.locator("audio")).toHaveJSProperty("paused", false);
});

test("a full minute is accepted and compressed below 1 MB", async ({ page }) => {
  await page.getByRole("button", { name: "사운드 입력", exact: true }).click();
  await page.getByLabel("사운드 파일", { exact: true }).setInputFiles({ name: "minute.wav", mimeType: "audio/wav", buffer: wav(60) });
  await expect(page.getByRole("button", { name: "저장", exact: true })).toBeEnabled({ timeout: 45000 });
  const result = await page.locator("audio").evaluate(async element => {
    const audio = element as HTMLAudioElement;
    return { duration: audio.duration, bytes: (await (await fetch(audio.src)).blob()).size, mp3: audio.src.startsWith("data:audio/mpeg;") };
  });
  expect(result.mp3).toBe(true);
  expect(result.bytes).toBeLessThan(1_000_000);
  expect(result.duration).toBeGreaterThanOrEqual(60);
  expect(result.duration).toBeLessThan(60.1);
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a one-shot Pd sound one tile from spawn plays once per stationary session", async ({ page }) => {
  await upload(page, 0.3);
  await page.locator('[data-cell="114"]').click();
  await page.locator('[data-cell="114"] [data-symbol-kind=sound][data-empty-symbol=false]').click();
  await page.getByRole("button", { name: "한 번", exact: true }).click();
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await page.getByRole("button", { name: "플레이", exact: true }).click();
  await expect.poll(async () => (await probe(page)).started, { timeout: 30_000 }).toBe(1);
  await expect.poll(async () => (await probe(page)).active).toBe(0);
  await page.waitForTimeout(300);
  expect((await probe(page)).started).toBe(1);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "플레이", exact: true }).click();
  await expect.poll(async () => (await probe(page)).started).toBe(2);
  await expect.poll(async () => (await probe(page)).active).toBe(0);
});

test("native Pd sound arrays can be evicted and reloaded while another sound plays", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error" || /couldn't create|no such array/.test(message.text())) errors.push(message.text()); });
  await page.goto("audio-lab/soundscape.html");
  await page.getByRole("button", { name: "오디오 시작" }).click();
  await expect(page.locator("#status")).toContainText("running", { timeout: 30_000 });
  const data = [1, 2, 3].map(value => { const bytes = wav(.25); bytes.writeInt16LE(value, 44); return `data:audio/wav;base64,${bytes.toString("base64")}`; });
  await page.evaluate(async data => {
    const { openEngine } = await import(/* @vite-ignore */ `${location.origin}/whistle/lib/audio/pd-runtime.ts`);
    const { createPdSounds } = await import(/* @vite-ignore */ `${location.origin}/whistle/lib/audio/pd-sounds.ts`);
    const engine = await openEngine("/whistle/audio/");
    const bank = createPdSounds(engine, 160_000);
    const records = data.map(data => ({ data, duration: .25, volume: 1, mode: "loop" }));
    const a = await bank.play(records[0]), b = await bank.play(records[1]);
    a.destroy();
    const c = await bank.play(records[2]);
    c.destroy();
    const again = await bank.play(records[0]);
    const analyser = engine.context.createAnalyser(); analyser.fftSize = 2048;
    again.node.connect(analyser); again.node.connect(engine.context.destination);
    const w = window as any;
    w.bankEnds = 0; again.onEnd(() => w.bankEnds++);
    w.bankLevel = () => { const wave = new Float32Array(2048); analyser.getFloatTimeDomainData(wave); return Math.sqrt(wave.reduce((sum, n) => sum + n * n, 0) / wave.length); };
    w.bankStop = () => { b.destroy(); again.destroy(); return engine.slotsInUse(); };
  }, data);
  await expect.poll(() => page.evaluate(() => (window as any).bankLevel())).toBeGreaterThan(.01);
  await expect.poll(() => page.evaluate(() => (window as any).bankEnds)).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as any).bankStop())).toBe(0);
  expect(errors).toEqual([]);
});
