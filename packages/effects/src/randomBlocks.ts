export const VALID_PIECES = [
  "I", "O", "T", "S", "Z", "J", "L",
] as const;

export type Piece = (typeof VALID_PIECES)[number];

export type RandomSource = () => number;

export function selectRandomPiece(
  random: RandomSource = Math.random,
): Piece {
  const value = random();

  if (!Number.isFinite(value) || value < 0 || value >= 1) {
    throw new RangeError("Random source must return a value in [0, 1)");
  }

  return VALID_PIECES[Math.floor(value * VALID_PIECES.length)];
}

export function createSeededRandom(seed: number): RandomSource {
  let state = seed >>> 0;

  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}
