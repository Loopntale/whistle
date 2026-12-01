import { expect, test, type Locator } from "@playwright/test";
import { terrainFixtures } from "../terrain-fixtures";
import { withEmptyContent } from "./content-fixture";
import { savedWorld } from "./world-storage";
import { wavFile } from "../../lib/audio/pd-sounds";

for (const [device, width, height, touch] of [
  ["desktop", 1280, 900, false], ["tablet", 820, 1180, true], ["phone", 390, 844, true],
] as const) {
  test.describe(device, () => {
    test.use({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    const press = (control: Locator) => touch ? control.tap() : control.click();

    test.beforeEach(async ({ page }) => {
      const world = withEmptyContent(terrainFixtures().flat, "image");
      const samples = Float32Array.from({ length: 8000 * 8 }, (_, i) => .5 * Math.sin(i * Math.PI / 10));
      const data = "data:audio/wav;base64," + Buffer.from(wavFile([samples], 8000)).toString("base64");
      world.assets.push(
        { id: "text", name: "text", shape: "sphere", solid: false, color: "#111111", text: "글", textColor: "#2468ac" },
        { id: "sound", name: "sound", shape: "sphere", solid: false, color: "#111111", sound: { data, duration: 8, volume: .5, mode: "loop" } },
      );
      world.objects.push(
        { id: "text-site", asset: "text", x: 6, z: 9, scale: 1, rotation: 0 },
        { id: "sound-site", asset: "sound", x: 7, z: 9, scale: 1, rotation: 0 },
      );
      await page.addInitScript(world => {
        localStorage.setItem("whistle.world.v2", JSON.stringify(world));
        localStorage.setItem("whistle.language", "ko");
      }, world);
      await page.goto(".");
    });

    test("brush and text accept custom colors through native inputs", async ({ page }) => {
      await press(page.getByRole("button", { name: "텍스트 편집" }));
      const textColor = page.getByLabel("글자 색", { exact: true });
      await expect(textColor).toHaveAttribute("type", "color");
      await expect(textColor).toHaveValue("#2468ac");
      await textColor.fill("#37a64e");
      await expect(page.getByRole("textbox", { name: "텍스트 입력" })).toHaveCSS("color", "rgb(55, 166, 78)");
      await press(page.getByRole("button", { name: "저장", exact: true }));
      await expect.poll(async () => (await savedWorld(page)).assets.find(a => a.id === "text")?.textColor).toBe("#37a64e");

      await press(page.getByRole("button", { name: "이미지 입력" }));
      const brush = page.getByLabel("붓 색", { exact: true });
      await expect(brush).toHaveAttribute("type", "color");
      await brush.fill("#2753a1");
      const canvas = page.locator(".photo-canvas-wrap canvas");
      await press(canvas);
      expect(await canvas.evaluate(el => Array.from((el as HTMLCanvasElement).getContext("2d")!.getImageData(128, 128, 1, 1).data))).toEqual([39, 83, 161, 255]);
    });

    test("sound controls seek, adjust preview output and save playback settings", async ({ page }, testInfo) => {
      await press(page.getByRole("button", { name: "사운드 편집" }));
      const dialog = page.getByRole("dialog", { name: "사운드", exact: true });
      await expect(dialog.getByRole("button", { name: "사운드 불러오기" })).toBeVisible();
      await dialog.screenshot({ path: testInfo.outputPath("sound.png") });
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const position = dialog.getByRole("slider", { name: "재생 위치" });
      const volume = dialog.getByRole("slider", { name: "볼륨" });
      await expect(volume).toHaveCSS("appearance", "none");
      await position.fill("2");
      await expect.poll(() => page.locator("audio").evaluate(el => (el as HTMLAudioElement).currentTime)).toBeCloseTo(2);
      await page.evaluate(() => {
        const original = AudioContext.prototype.createGain;
        AudioContext.prototype.createGain = function () {
          const gain = original.call(this), meter = this.createAnalyser();
          gain.connect(meter);
          (window as Window & { previewPeak?: () => number }).previewPeak = () => {
            const samples = new Float32Array(meter.fftSize);
            meter.getFloatTimeDomainData(samples);
            return Math.max(...samples);
          };
          return gain;
        };
      });
      const peak = () => page.evaluate(() => (window as Window & { previewPeak?: () => number }).previewPeak?.() ?? 0);
      await press(dialog.getByRole("button", { name: "미리 듣기", exact: true }));
      await expect.poll(peak).toBeGreaterThan(.15);
      await volume.fill("0");
      await expect.poll(peak).toBe(0);
      await volume.fill("0.8");
      await expect.poll(peak).toBeGreaterThan(.32);
      await press(dialog.getByRole("button", { name: "미리 듣기 일시정지" }));
      await expect(page.locator("audio")).toHaveJSProperty("paused", true);
      await press(dialog.getByRole("button", { name: "한 번" }));
      await press(dialog.getByRole("button", { name: "저장", exact: true }));
      await expect.poll(async () => (await savedWorld(page)).assets.find(a => a.id === "sound")?.sound).toMatchObject({ volume: .8, mode: "approach" });
    });
  });
}
