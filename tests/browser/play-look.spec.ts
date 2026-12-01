import { expect, test, type Page } from "@playwright/test";
import { terrainFixtures } from "../terrain-fixtures";
import { seedRoundTerrain } from "./world-storage";

test.use({ channel: async ({ browserName }, use) => {
  await use(browserName === "chromium" ? "chromium" : undefined);
} });

const canvas = (page: Page) => page.locator(".play-shell canvas");
const yaw = (page: Page) => canvas(page).evaluate(el => Number(el.dataset.playerYaw));

test.beforeEach(async ({ page }) => {
  await seedRoundTerrain(page, terrainFixtures().flat);
  await page.goto(`?meeting=play-look-${Date.now()}`);
  await page.getByRole("button", { name: "플레이", exact: true }).click();
  await expect(canvas(page)).toHaveAttribute("data-ready", "true");
});

test("mouse motion aims without dragging and A/D sidestep without turning", async ({ page }) => {
  const startX = Number(await canvas(page).getAttribute("data-player-x"));
  const startYaw = await yaw(page);
  await page.keyboard.down("KeyD");
  await expect.poll(async () => Number(await canvas(page).getAttribute("data-player-x"))).toBeGreaterThan(startX + .15);
  await page.keyboard.up("KeyD");
  expect(await yaw(page)).toEqual(startYaw);

  await page.mouse.move(320, 180);
  await page.mouse.move(420, 180);
  await expect.poll(() => yaw(page)).toBeCloseTo(startYaw + .2, 3);
});

test("click captures the mouse and Escape releases it for the play controls", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Tests native pointer lock in desktop Chromium");
  await page.mouse.click(420, 180);
  await expect.poll(() => page.evaluate(() => document.pointerLockElement?.tagName)).toBe("CANVAS");
  const lockedYaw = await yaw(page);
  await page.mouse.move(480, 180);
  await expect.poll(() => yaw(page)).toBeGreaterThan(lockedYaw + .05);
  await page.keyboard.press("Escape");
  await expect.poll(() => page.evaluate(() => !!document.pointerLockElement)).toBe(false);
  await expect(canvas(page)).toBeVisible();
  const releasedYaw = await yaw(page);
  await page.mouse.move(380, 200);
  await page.mouse.move(340, 205);
  expect(await yaw(page)).toBe(releasedYaw);
  await page.getByRole("button", { name: "만들기로 돌아가기" }).click();
  await expect(page.locator(".workspace")).toBeVisible();
});

for (const [name, width, height] of [["tablet", 820, 1060], ["phone", 390, 844]] as const) {
  test.describe(name, () => {
    test.use({ hasTouch: true, viewport: { width, height } });
    test.skip(({ browserName }) => browserName !== "chromium", "Uses native touch input through CDP");
    test("a swipe turns the view and lifting the finger stops it", async ({ page }) => {
      const touch = await page.context().newCDPSession(page);
      const startYaw = await yaw(page);
      const x = Math.round(width * .4), y = Math.round(height * .3);
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + 150, y }] });
      await expect.poll(() => yaw(page)).toBeCloseTo(startYaw + .3, 3);
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(350);
      expect(await yaw(page)).toBeCloseTo(startYaw + .3, 3);
      await page.touchscreen.tap(x, y);
      expect(await page.evaluate(() => !!document.pointerLockElement)).toBe(false);
      expect(await yaw(page)).toBeCloseTo(startYaw + .3, 3);
    });
  });
}
