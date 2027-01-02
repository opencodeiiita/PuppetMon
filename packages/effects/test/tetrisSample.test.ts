import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { blockSampleCartridge, testCartridge }
  from "../../../apps/web/test-cartridge.mjs";
import {
  createEffectPackRegistry,
  parseEffectPackYaml,
  EffectScheduler,
} from "../src/index.ts";

const yaml = readFileSync(
  new URL("../packs/tetris-sample.yaml", import.meta.url),
  "utf8",
);

const pack = parseEffectPackYaml(yaml);

test("sample pack matches only its intended cartridge", () => {
  const registry = createEffectPackRegistry([yaml]);

  const hash = createHash("sha256")
    .update(blockSampleCartridge().buffer)
    .digest("hex");

  const wrongHash = createHash("sha256")
    .update(testCartridge().buffer)
    .digest("hex");

  assert.equal(pack.romSha256, hash);
  assert.ok(registry.match(hash));
  assert.equal(registry.match(wrongHash), null);
});

test("sample pack respects gameplay guard", () => {
  let playing = false;
  let starts = 0;

  const scheduler = new EffectScheduler(pack, {
    romSha256: pack.romSha256,
    hardware: "dmg",
    gameplayActive: () => playing,
    readByte: () => undefined,
    start: () => { starts++; return true; },
    update: () => {},
    stop: () => {},
  }, 1);

  scheduler.queue("random-blocks");
  scheduler.tick();
  assert.equal(starts, 0);

  playing = true;
  scheduler.queue("random-blocks");
  scheduler.tick();

  assert.equal(starts, 1);
  assert.equal(scheduler.activeEffects.length, 1);
});
