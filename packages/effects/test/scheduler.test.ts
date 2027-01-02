import assert from "node:assert/strict";
import test from "node:test";
import { effectPackSchema } from "../src/schema.ts";
import {
  EffectScheduler,
  type EffectRuntime,
} from "../src/scheduler.ts";

function setup(hash = "a".repeat(64)) {
  const calls: string[] = [];
  let guardValue = 1;

  const pack = effectPackSchema.parse({
    formatVersion: 1,
    packVersion: "1.0.0",
    name: "Scheduler Test",
    hardware: "dmg",
    romSha256: "a".repeat(64),
    effects: [{
      id: "test-effect",
      label: "Test Effect",
      cooldown: 2,
      duration: 2,
      guard: {
        type: "memEquals",
        address: 0xc000,
        value: 1,
      },
      operation: {
        type: "inputRemap",
        mappings: { left: "right" },
      },
    }],
  });

  const runtime: EffectRuntime = {
    romSha256: hash,
    hardware: "dmg",
    readByte: () => guardValue,
    start: () => {
      calls.push("start");
      return true;
    },
    update: () => { calls.push("update"); },
    stop: () => { calls.push("stop"); },
  };

  return {
    scheduler: new EffectScheduler(pack, runtime, 1),
    calls,
    setGuard: (value: number) => { guardValue = value; },
  };
}

test("starts only once at the next frame boundary", () => {
  const { scheduler, calls } = setup();

  assert.equal(scheduler.queue("test-effect"), true);
  assert.equal(scheduler.queue("test-effect"), false);
  assert.deepEqual(calls, []);

  scheduler.tick();

  assert.deepEqual(calls, ["start"]);
  assert.equal(scheduler.activeEffects.length, 1);
  assert.equal(scheduler.activeEffects[0].startFrame, 0);
  assert.equal(scheduler.queue("test-effect"), false);
});

test("stops exactly at expiry and enforces cooldown", () => {
  const { scheduler, calls } = setup();

  scheduler.queue("test-effect");
  scheduler.tick();
  scheduler.tick();
  scheduler.tick();

  assert.deepEqual(calls, ["start", "update", "stop"]);
  assert.equal(scheduler.activeEffects.length, 0);
  assert.equal(scheduler.queue("test-effect"), false);

  scheduler.tick();
  assert.equal(scheduler.queue("test-effect"), true);
  scheduler.tick();

  assert.deepEqual(calls, ["start", "update", "stop", "start"]);
});

test("rejects activation when guard fails", () => {
  const { scheduler, calls, setGuard } = setup();

  scheduler.queue("test-effect");
  setGuard(0);
  scheduler.tick();

  assert.deepEqual(calls, []);
});

test("stops an active effect when its guard fails", () => {
  const { scheduler, calls, setGuard } = setup();

  scheduler.queue("test-effect");
  scheduler.tick();

  setGuard(0);
  scheduler.tick();

  assert.deepEqual(calls, ["start", "stop"]);
  assert.equal(scheduler.activeEffects.length, 0);
});

test("rejects a mismatched ROM hash", () => {
  const { scheduler, calls } = setup("b".repeat(64));

  assert.equal(scheduler.queue("test-effect"), false);
  scheduler.tick();

  assert.deepEqual(calls, []);
});

test("clearing scheduler stops active effects", () => {
  const { scheduler, calls } = setup();

  scheduler.queue("test-effect");
  scheduler.tick();
  scheduler.clear();
  scheduler.tick();

  assert.deepEqual(calls, ["start", "stop"]);
  assert.equal(scheduler.activeEffects.length, 0);
});
