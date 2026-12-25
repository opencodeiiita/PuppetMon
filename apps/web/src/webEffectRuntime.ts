import {
  VALID_PIECES,
  selectRandomPiece,
  type EffectDefinition,
  type EffectRuntime,
  type GameBoyButton,
  type Piece,
} from "@pocket-party/effects";
import type { SameBoyModule } from "../../../packages/sameboy-wasm";

const BLOCK_SAMPLE_HASH =
  "c6223a71e8083835554a20af5054ac2a1fe53fc057886350aed078467ecdd7b9";

const buttonIds: Record<GameBoyButton, number> = {
  right: 0,
  left: 1,
  up: 2,
  down: 3,
  a: 4,
  b: 5,
  select: 6,
  start: 7,
};

export class WebEffectRuntime implements EffectRuntime {
  private running = false;
  private frames = 0;
  private applied = new Set<number>();
  private pulse: number[] = [];
  private pulseFrames = 0;
  private mappings = new Map<number, number | null>();
  private remapId: string | null = null;

  selectedPiece: Piece | null = null;

  constructor(
    private readonly core: SameBoyModule,
    private readonly handle: number,
    readonly romSha256: string,
    private readonly physicalKeys: Set<number>,
  ) {}

  get hardware(): "dmg" | "cgb" {
    return this.core._sb_is_cgb(this.handle) ? "cgb" : "dmg";
  }

  gameplayActive(): boolean {
    return (
      this.running &&
      this.frames >= 2 &&
      this.hardware === "dmg" &&
      this.romSha256 === BLOCK_SAMPLE_HASH
    );
  }

  readByte(): undefined {
    // Memory operations are deliberately unavailable until a
    // trusted, restricted memory API is provided by the core.
    return undefined;
  }

  supports(effect: EffectDefinition): boolean {
    return (
      effect.operation.type === "inputRemap" ||
      (
        effect.operation.type === "spawnRandomPiece" &&
        this.romSha256 === BLOCK_SAMPLE_HASH
      )
    );
  }

  start(effect: EffectDefinition): boolean {
    const operation = effect.operation;

    if (operation.type === "spawnRandomPiece") {
      if (!this.gameplayActive()) return false;

      this.selectedPiece = selectRandomPiece();

      const command = VALID_PIECES.indexOf(this.selectedPiece) + 1;

      this.pulse = [4, 5, 6].filter(
        (_, bit) => (command & (1 << bit)) !== 0,
      );

      this.pulseFrames = 2;
      this.syncKeys();
      return true;
    }

    if (operation.type === "inputRemap") {
      if (this.remapId !== null) return false;

      for (const [source, target] of Object.entries(operation.mappings)) {
        this.mappings.set(
          buttonIds[source as GameBoyButton],
          target === null ? null : buttonIds[target as GameBoyButton],
        );
      }

      this.remapId = effect.id;
      this.syncKeys();
      return true;
    }

    return false;
  }

  update(): void {
    // No repeated spawn: each activation starts exactly once.
  }

  stop(effect: EffectDefinition): void {
    if (effect.operation.type === "spawnRandomPiece") {
      this.pulse = [];
      this.pulseFrames = 0;
      this.selectedPiece = null;
    }

    if (this.remapId === effect.id) {
      this.mappings.clear();
      this.remapId = null;
    }

    this.syncKeys();
  }

  setRunning(running: boolean): void {
    this.running = running;
    this.syncKeys();
  }

  afterFrame(): void {
    this.frames++;

    if (this.pulseFrames > 0 && --this.pulseFrames === 0) {
      this.pulse = [];
      this.syncKeys();
    }
  }

  syncKeys(): void {
    const desired = new Set<number>();

    if (this.running) {
      for (const key of this.physicalKeys) {
        // The sample reserves A/B/Select for its spawn command.
        if (
          this.romSha256 === BLOCK_SAMPLE_HASH &&
          [4, 5, 6].includes(key)
        ) continue;

        const mapped = this.mappings.has(key)
          ? this.mappings.get(key)!
          : key;

        if (mapped !== null) desired.add(mapped);
      }

      for (const key of this.pulse) desired.add(key);
    }

    for (const key of this.applied) {
      if (!desired.has(key)) this.core._sb_set_key(this.handle, key, 0);
    }

    for (const key of desired) {
      if (!this.applied.has(key)) this.core._sb_set_key(this.handle, key, 1);
    }

    this.applied = desired;
  }

  reset(): void {
    this.frames = 0;
    this.physicalKeys.clear();
    this.pulse = [];
    this.pulseFrames = 0;
    this.mappings.clear();
    this.remapId = null;
    this.selectedPiece = null;
    this.syncKeys();
  }
}
