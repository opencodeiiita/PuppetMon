import crypto from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  batteryCartridge,
  counterCartridge,
  testCartridge,
} from "./test-cartridge.mjs";

// Read the first contrasting pixel in the top scanline, in native pixels.
function marker(page) {
  return page.locator("canvas").evaluate((canvas) => {
    const row = canvas
      .getContext("2d")
      .getImageData(0, 0, canvas.width, 1).data;
    for (let i = 4; i < row.length; i += 4)
      if (Math.abs(row[i] - row[0]) > 80) return i / 4;
    return -1;
  });
}

test.describe("screen and input", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await expect(page.getByLabel("Local ROM")).toBeEnabled();
    await page.getByLabel("Local ROM").setInputFiles(testCartridge());
    await expect.poll(() => marker(page)).toBe(144);
  });

  test("native framebuffer stays stable, shows detected model, and stays proportional across resizes", async ({
    page,
  }, testInfo) => {
    await expect(page.getByTestId("detected-model")).toContainText(
      "DMG (Game Boy)",
    );
    const canvas = page.locator("canvas");
    const pixels = () =>
      canvas.evaluate((c) =>
        Array.from(
          c
            .getContext("2d")
            .getImageData(0, 0, c.width, c.height)
            .data.filter((_, i) => i % 4 === 0),
          (v) => v >> 5,
        ).join(""),
      );
    const initial = await pixels();
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 960 });
      const info = await canvas.evaluate((c) => ({
        width: c.width,
        height: c.height,
        ratio: c.clientWidth / c.clientHeight,
        rendering: getComputedStyle(c).imageRendering,
        smoothing: c.getContext("2d").imageSmoothingEnabled,
        fits: document.documentElement.scrollWidth <= innerWidth,
      }));
      console.log("Canvas", width, info);
      expect(info).toMatchObject({
        width: 160,
        height: 144,
        rendering: "pixelated",
        smoothing: false,
        fits: true,
      });
      expect(info.ratio).toBeCloseTo(160 / 144, 2);
      expect(await pixels()).toBe(initial);
    }
    await testInfo.attach("SameBoy screen with detected model", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
  });

  test("every mapped key reaches the Game Boy on press and release", async ({
    page,
  }) => {
    for (const [button, key, mask] of [
      ["Right", "ArrowRight", 1],
      ["Left", "ArrowLeft", 2],
      ["Up", "ArrowUp", 4],
      ["Down", "ArrowDown", 8],
      ["A", "z", 16],
      ["B", "x", 32],
      ["Select", "Backspace", 64],
      ["Start", "Enter", 128],
    ]) {
      await page.keyboard.down(key);
      await expect
        .poll(() => marker(page), { message: button + " down" })
        .toBe(144 - mask);
      await page.keyboard.up(key);
      await expect
        .poll(() => marker(page), { message: button + " up" })
        .toBe(144);
    }
  });

  for (const action of ["blur", "pause"]) {
    test(action + " releases all held buttons", async ({ page }) => {
      await page.keyboard.down("ArrowRight");
      await page.keyboard.down("z");
      await expect.poll(() => marker(page)).toBe(127);
      if (action === "blur")
        await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      else {
        await page.getByRole("button", { name: "Pause" }).click();
        await page.keyboard.press("x");
        await expect.poll(() => marker(page)).toBe(127);
        await page.getByRole("button", { name: "Resume" }).click();
      }
      await expect.poll(() => marker(page)).toBe(144);
    });
  }
});

test("pause freezes game state, resume continues it, and reset restarts the ROM", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByLabel("Local ROM")).toBeEnabled();
  await page
    .getByLabel("Local ROM")
    .setInputFiles(counterCartridge({ name: "Counter.gb", cgbFlag: 0x00 }));

  // Wait until the frame counter has advanced past 12 pixels.
  await expect.poll(() => marker(page)).toBeGreaterThan(12);

  // Pause must freeze the displayed frame without destroying state.
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(page.getByRole("button", { name: "Resume" })).toBeVisible();
  const pausedAt = await marker(page);
  await page.waitForTimeout(250);
  expect(await marker(page)).toBe(pausedAt);

  // Resume must continue from the paused state (marker moves past pausedAt).
  await page.getByRole("button", { name: "Resume" }).click();
  await expect.poll(() => marker(page)).toBeGreaterThan(pausedAt);

  // Wait a bit more, then Reset must restart the ROM back near the beginning.
  await expect.poll(() => marker(page)).toBeGreaterThan(20);
  await page.getByRole("button", { name: "Pause" }).click();
  await page.getByRole("button", { name: "Reset" }).click();
  const afterPausedReset = await marker(page);
  expect(afterPausedReset).toBeLessThanOrEqual(3);

  // Resuming after reset continues cleanly from the restarted ROM.
  await page.getByRole("button", { name: "Resume" }).click();
  await expect.poll(() => marker(page)).toBeGreaterThan(8);
});

test("battery save persists in IndexedDB under ROM SHA-256 and restores after full page reload without storing ROM bytes", async ({
  page,
}, testInfo) => {
  const rom = batteryCartridge({ name: "BatteryCounter.gb" });
  const expectedSha256 = crypto
    .createHash("sha256")
    .update(rom.buffer)
    .digest("hex");

  await page.goto("/");
  await expect(page.getByLabel("Local ROM")).toBeEnabled();
  await page.getByLabel("Local ROM").setInputFiles(rom);

  // Fresh boot starts at marker x = 5.
  await expect.poll(() => marker(page)).toBe(5);

  // Advance gameplay via Button A (Z) twice -> marker moves to 25 and writes SRAM.
  await page.keyboard.press("z", { delay: 100 });
  await expect.poll(() => marker(page)).toBe(15);
  // Allow the cartridge to observe the released button.
  await page.waitForTimeout(100);
  await page.keyboard.press("z", { delay: 100 });
  await expect.poll(() => marker(page)).toBe(25);

  await page.getByRole("button", { name: "Save Battery" }).click();
  await expect(page.getByTestId("battery-status")).toContainText(
    "Saved battery data (8 KiB)",
  );

  // Verify IndexedDB key matches exact ROM SHA-256 and no ROM contents are stored.
  const idbAudit = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("puppet-mon-saves", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction("battery", "readonly");
    const records = await new Promise((resolve, reject) => {
      const req = tx.objectStore("battery").getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return records.map((r) => ({
      romSha256: r.romSha256,
      byteLength: r.bytes.byteLength,
      keys: Object.keys(r).sort(),
    }));
  });
  expect(idbAudit).toEqual([
    {
      romSha256: expectedSha256,
      byteLength: 8192,
      keys: ["bytes", "romSha256", "updatedAt"],
    },
  ]);

  // Reload the page completely and load the same ROM -> must restore SRAM to x=25.
  await page.reload();
  await expect(page.getByLabel("Local ROM")).toBeEnabled();
  await page.getByLabel("Local ROM").setInputFiles(rom);

  await expect(page.getByTestId("battery-status")).toContainText(
    "Restored battery save",
  );
  await expect.poll(() => marker(page)).toBe(25);

  await testInfo.attach("Restored battery save UI", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});

test("save state captures, isolates per ROM, validates core version/corruption, and loads back to exact gameplay point", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  await expect(page.getByLabel("Local ROM")).toBeEnabled();
  await page
    .getByLabel("Local ROM")
    .setInputFiles(counterCartridge({ name: "Counter.gb" }));

  // Let counter advance past 6, pause, and capture Save State.
  await expect.poll(() => marker(page)).toBeGreaterThan(6);
  await page.getByRole("button", { name: "Pause" }).click();
  const savedMarker = await marker(page);

  await page.getByRole("button", { name: "Save State" }).click();
  await expect(page.getByTestId("save-state-status")).toContainText(
    "Saved state",
  );
  await expect(page.getByTestId("save-state-status")).toContainText(
    "SameBoy v1.0.5",
  );

  // Resume gameplay well past savedMarker, pause, then Load State without reloading ROM.
  await page.getByRole("button", { name: "Resume" }).click();
  await expect.poll(() => marker(page)).toBeGreaterThan(savedMarker + 15);
  await page.getByRole("button", { name: "Pause" }).click();
  expect(await marker(page)).toBeGreaterThan(savedMarker + 15);

  await page.getByRole("button", { name: "Load State" }).click();
  await expect(page.getByTestId("save-state-status")).toContainText(
    "Loaded saved state (SameBoy v1.0.5)",
  );
  const restoredMarker = await marker(page);
  expect(Math.abs(restoredMarker - savedMarker)).toBeLessThanOrEqual(1);

  await testInfo.attach("Save state status UI", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  // Save state belongs only to the ROM it was created for.
  await page.getByRole("button", { name: "Unload ROM" }).click();
  await page.getByLabel("Local ROM").setInputFiles(testCartridge());
  await expect(page.getByTestId("save-state-status")).toContainText(
    "No save state stored",
  );
  await page.getByRole("button", { name: "Load State" }).click();
  await expect(page.getByTestId("save-error")).toContainText(
    "No valid save state found",
  );

  await page.getByRole("button", { name: "Unload ROM" }).click();
  await page
    .getByLabel("Local ROM")
    .setInputFiles(counterCartridge({ name: "Counter.gb" }));
  await expect(page.getByTestId("save-state-status")).toContainText(
    "Save state available",
  );

  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("puppet-mon-saves", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction("savestate", "readwrite");
    const store = tx.objectStore("savestate");
    const all = await new Promise((resolve) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result);
    });
    for (const rec of all) {
      store.put({ ...rec, coreVersion: "0.99.0" });
    }
    await new Promise((resolve) => {
      tx.oncomplete = resolve;
    });
    db.close();
  });

  await page.getByRole("button", { name: "Load State" }).click();
  await expect(page.getByTestId("save-error")).toContainText(
    "Incompatible SameBoy core version",
  );

  // Corrupt save-state bytes (with matching version) must produce a useful error.
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("puppet-mon-saves", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction("savestate", "readwrite");
    const store = tx.objectStore("savestate");
    const all = await new Promise((resolve) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result);
    });
    for (const rec of all) {
      store.put({
        ...rec,
        coreVersion: "1.0.5",
        bytes: new Uint8Array([1, 2, 3, 4]),
      });
    }
    await new Promise((resolve) => {
      tx.oncomplete = resolve;
    });
    db.close();
  });

  await page.getByRole("button", { name: "Load State" }).click();
  await expect(page.getByTestId("save-error")).toContainText(
    "Invalid or corrupted save-state data",
  );
});

test("reports visible error when browser IndexedDB storage is unavailable", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", {
      value: undefined,
      configurable: true,
    });
  });

  await page.goto("/");
  await expect(page.getByLabel("Local ROM")).toBeEnabled();
  await page
    .getByLabel("Local ROM")
    .setInputFiles(batteryCartridge({ name: "BatteryCounter.gb" }));

  await expect(page.getByTestId("save-error")).toContainText(
    "IndexedDB storage is unavailable",
  );
  await page.getByRole("button", { name: "Save State" }).click();
  await expect(page.getByTestId("save-error")).toContainText(
    "IndexedDB storage is unavailable",
  );
});
