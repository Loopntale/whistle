import { test, expect } from "@playwright/test";
import { terrainFixtures } from "../terrain-fixtures";

test.beforeEach(async ({ page }) => {
  await page.addInitScript((world) => {
    localStorage.setItem("whistle.world.v2", JSON.stringify(world));
    localStorage.setItem("whistle.language", "ko");
  }, terrainFixtures().flat);
  await page.goto(".");
  await expect(page.getByRole("button", { name: "파일 저장", exact: true }))
    .toHaveAttribute("aria-description", "이 브라우저에 저장됨");
});

test("toolbar and palette keep language, dialogs, and file selection connected", async ({ page, browser }) => {
  await page.getByRole("button", { name: "English", exact: true }).click();
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Raise", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "한국어", exact: true }).click();
  await expect(page.getByRole("button", { name: "공유", exact: true })).toHaveCount(0);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "파일 저장", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "로컬 저장", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "만들기용 (JSON)", exact: true }).click();
  expect((await download).suggestedFilename()).toMatch(/\.whistle\.json$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "다시 시작", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("현재 작업이 삭제됩니다.");
  await page.getByRole("dialog").getByRole("button", { name: "닫기", exact: true }).click();
  await page.getByRole("button", { name: "높이기", exact: true }).click();
  await page.locator('[data-cell="0"]').click();
  await page.locator('[data-cell="0"]').click();
  await page.getByRole("button", { name: "장면 제목 입력", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("textbox", { name: "텍스트 입력" }).fill("처음 자리");
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await page.getByRole("button", {name: "배치: 처음 자리", exact: true}).click();
  await page.locator('[data-cell="0"]').click();
  await expect(page.locator('[data-cell="0"] [data-symbol-site] g')).toHaveAttribute("fill", "currentColor");
  await expect(page.getByRole("button", { name: "시작점", exact: true })).toHaveCount(0);
  await expect(page.locator('[data-cell="126"]')).toHaveAccessibleName(/시작점/);
  await page.locator(".presence-count").click();
  await expect(page.locator("main")).toHaveAttribute("data-meeting-status","online");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "불러오기", exact: true }).click();
  await page.getByRole("dialog", { name: "불러오기" }).getByRole("button", { name: "로컬 파일" }).click();
  const imported = terrainFixtures().flat;
  imported.terrain!.tiles[0].height = 2;
  await (await chooser).setFiles({
    name: "world.whistle.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(imported)),
  });
  await expect(page.locator('[data-cell="0"]')).toHaveAccessibleName(/높이 2/);
  await expect(page.locator(".presence-count")).toHaveAttribute("aria-pressed","true");
  const neighbor=await browser.newPage();
  await neighbor.goto(page.url());
  await expect(page.locator(".workspace [data-turn]")).toBeVisible();
  imported.terrain!.tiles[0].height=3;
  await page.locator('input[accept*="application/json"]').setInputFiles({
    name:"paired.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(imported)),
  });
  const together = page.locator(".presence-count");
  await expect(together).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator('[data-cell="0"]')).toHaveAccessibleName(/높이 3/);
  await neighbor.close();
});

test.describe("touch screens", () => {
  test.use({ hasTouch: true });

  test("the tablet editor keeps the board and preview visible when browser bars return", async ({ page }) => {
    const board = page.getByRole("group", { name: "격자" });
    const preview = page.locator(".live-preview");
    for (const viewport of [{ width: 820, height: 1180 }, { width: 1180, height: 820 }]) {
      await page.setViewportSize(viewport);
      for (const visibleHeight of [viewport.height, viewport.height - 120, viewport.height]) {
        await page.evaluate(height => {
          const visual = window.visualViewport!;
          Object.defineProperty(visual, "height", { configurable: true, value: height });
          visual.dispatchEvent(new Event("resize"));
        }, visibleHeight);
        for (const panel of [board, preview]) {
          const bounds = (await panel.boundingBox())!;
          expect(bounds.y).toBeGreaterThanOrEqual(0);
          expect(bounds.height).toBeGreaterThan(100);
          expect(bounds.y + bounds.height).toBeLessThanOrEqual(visibleHeight);
        }
        expect(await page.evaluate(() => window.scrollY)).toBe(0);
      }
    }
  });

  test("play controls stay above browser chrome in portrait and landscape", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByRole("button", { name: "플레이", exact: true }).tap();
    const controls = page.locator(".touch-controls");
    const crouch = page.getByRole("button", { name: "기어가기", exact: true });
    for (const viewport of [{ width: 320, height: 568 }, { width: 568, height: 320 }]) {
      await page.setViewportSize(viewport);
      for (const chromeHeight of [48, 0]) {
        const visibleHeight = viewport.height - chromeHeight;
        await page.evaluate(height => {
          const visual = window.visualViewport!;
          Object.defineProperty(visual, "height", { configurable: true, value: height });
          visual.dispatchEvent(new Event("resize"));
        }, visibleHeight);
        await expect(page.locator(".play-shell")).toHaveCSS("height", `${visibleHeight}px`);
        const bounds = await controls.boundingBox();
        expect(bounds!.y).toBeGreaterThanOrEqual(0);
        expect(visibleHeight - (bounds!.y + bounds!.height)).toBeCloseTo(10);
        if (chromeHeight) {
          await crouch.tap();
          await expect(crouch).toHaveAttribute("aria-pressed", viewport.width === 320 ? "true" : "false");
        }
      }
    }
  });

  test("play follows window height when the visual viewport API is unavailable", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate(() => {
      Object.defineProperty(window, "visualViewport", { value: undefined });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 520 });
    });
    await page.getByRole("button", { name: "플레이", exact: true }).tap();
    const shell = page.locator(".play-shell");
    await expect(shell).toHaveCSS("height", "520px");
    await page.evaluate(() => {
      Object.defineProperty(window, "innerHeight", { value: 568 });
      window.dispatchEvent(new Event("resize"));
    });
    await expect(shell).toHaveCSS("height", "568px");
  });
});

for (const [name, viewport] of Object.entries({
  desktop: { width: 1280, height: 900 },
  mobile: { width: 390, height: 844 },
})) {
  test(`play controls and return preserve editor state and focus: ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const grid = page.getByRole("group", { name: "격자" });
    const startMarker = grid.getByRole("button", { name: /^G11 .*시작점/ }).locator(".start-marker");
    await expect(startMarker).toBeVisible();
    await expect(grid.locator(".start-marker")).toHaveCount(1);
    await expect(grid.locator(".meeting-map-player")).toHaveCount(0);
    await page.getByRole("button", { name: "높이기", exact: true }).click();
    await page.locator('[data-cell="0"]').click();
    await page.evaluate(() => {
      (window as Window & { boardBefore?: Element | null }).boardBefore = document.querySelector(".canvas-panel");
    });
    await page.getByRole("button", { name: "플레이", exact: true }).click();
    const canvas = page.locator(".play-shell canvas");
    await expect(canvas).toHaveAttribute("data-ready", "true");
    const startZ = Number(await canvas.getAttribute("data-player-z"));
    await page.keyboard.down("KeyW");
    try {
      await expect.poll(async () => Number(await canvas.getAttribute("data-player-z"))).toBeLessThan(startZ - .6);
    } finally {
      await page.keyboard.up("KeyW");
    }
    await expect(page.locator(".workspace")).toBeHidden();
    await page.getByRole("button", { name: "기어가기", exact: true }).click();
    await expect(page.getByRole("button", { name: "기어가기", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(page.locator(".workspace")).toBeVisible();
    await expect(startMarker).toBeVisible();
    await expect(grid.locator(".meeting-map-player")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "만들기", exact: true })).toBeFocused();
    expect(await page.evaluate(() => (window as Window & { boardBefore?: Element | null }).boardBefore === document.querySelector(".canvas-panel"))).toBe(true);
    await expect(page.locator('[data-cell="0"]')).toHaveAccessibleName(/높이 1/);
    await expect(page.getByRole("button", { name: "높이기", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "플레이", exact: true }).click();
    await expect(page.getByRole("button", { name: "기어가기", exact: true })).toHaveAttribute("aria-pressed", "false");
    await page.getByRole("button", { name: "만들기로 돌아가기", exact: true }).click();
    await expect(page.getByRole("button", { name: "만들기", exact: true })).toBeFocused();
    await page.getByRole("button", { name: "되돌리기", exact: true }).click();
    await expect(page.locator('[data-cell="0"]')).toHaveAccessibleName(/높이 0/);
  });
}
