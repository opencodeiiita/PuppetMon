import assert from "node:assert/strict";
import test from "node:test";
import {
  VALID_PIECES,
  selectRandomPiece,
  createSeededRandom,
  effectOperationSchema,
} from "../src/index.ts";

test("all seven valid pieces can be selected", () => {
  const selected = VALID_PIECES.map((_, index) =>
    selectRandomPiece(() => (index + 0.5) / 7),
  );

  assert.deepEqual(selected, VALID_PIECES);
});

test("seeded randomness produces repeatable results", () => {
  const first = createSeededRandom(42);
  const second = createSeededRandom(42);

  const a = Array.from({ length: 100 }, () =>
    selectRandomPiece(first),
  );

  const b = Array.from({ length: 100 }, () =>
    selectRandomPiece(second),
  );

  assert.deepEqual(a, b);
  assert.ok(a.every((piece) => VALID_PIECES.includes(piece)));
});

test("invalid random values are rejected", () => {
  for (const value of [-1, 1, NaN, Infinity]) {
    assert.throws(() => selectRandomPiece(() => value));
  }
});

test("spawn operation rejects arbitrary addresses", () => {
  assert.equal(
    effectOperationSchema.safeParse({
      type: "spawnRandomPiece",
    }).success,
    true,
  );

  assert.equal(
    effectOperationSchema.safeParse({
      type: "spawnRandomPiece",
      address: 0xc000,
    }).success,
    false,
  );
});
