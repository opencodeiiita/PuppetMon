import { expect, test } from "@playwright/test";
import { blockSampleCartridge } from "./test-cartridge.mjs";

test("Random Blocks spawns a valid piece at a frame boundary", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  await expect(page.getByLabel("Local ROM")).toBeEnabled({
    timeout: 15000,
  });

  // Deterministic selection of the T piece.
  await page.evaluate(() => {
    Math.random = () => 0.35;
  });

  await page.getByLabel("Local ROM")
    .setInputFiles(blockSampleCartridge());

  await expect(page.getByTestId("effect-pack-status"))
    .toContainText("Tetris Sample Pack");

  const screen = page.locator("canvas");
  const status = page.getByTestId("effect-status-random-blocks");

  const activate = page.getByRole("button", {
    name: "Activate Random Blocks",
  });

  await expect(activate).toBeEnabled();

  async function visibleShape() {
    return screen.evaluate((canvas) => {
      const context = canvas.getContext("2d");
      const background = context.getImageData(0, 0, 1, 1).data;
      let shape = "";

      if (background[0] + background[1] + background[2] === 0) {
        return "initializing";
      }

      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const pixel = context.getImageData(
            68 + x * 8,
            68 + y * 8,
            1,
            1,
          ).data;

          shape += (
            pixel[0] !== background[0] ||
            pixel[1] !== background[1] ||
            pixel[2] !== background[2]
          ) ? "1" : "0";
        }
      }

      return shape;
    });
  }

  await expect.poll(visibleShape).toBe("0000000000000000");

  await activate.click();

  await expect(status).toHaveText("Active");
  await expect(page.getByText("Spawned piece: T")).toBeVisible();

  // Check actual emulator pixels, not just the status label.
  await expect.poll(visibleShape).toBe("0100111000000000");

  await expect(activate).toBeDisabled();

  const screenshot = testInfo.outputPath("random-blocks-active.png");
  await page.screenshot({ path: screenshot, fullPage: true });

  await testInfo.attach("Random Blocks active", {
    path: screenshot,
    contentType: "image/png",
  });

  await expect(status).toHaveText("Cooldown", { timeout: 10000 });
  await expect(activate).toBeDisabled();

  await expect(status).toHaveText("Ready", { timeout: 10000 });
  await expect(activate).toBeEnabled();
});
