import {
  effectPackSchema,
  type EffectDefinition,
  type EffectGuard,
  type EffectPack,
} from "./schema.ts";

export interface EffectRuntime {
  readonly romSha256: string;
  readonly hardware: "dmg" | "cgb";
  gameplayActive?(): boolean;
  readByte(address: number, bank?: number): number | undefined;
  start(effect: EffectDefinition): boolean;
  update(effect: EffectDefinition): void;
  stop(effect: EffectDefinition): void;
}

export interface ActiveEffect {
  id: string;
  label: string;
  startFrame: number;
  endFrame: number;
}

export function evaluateGuard(
  guard: EffectGuard,
  runtime: EffectRuntime,
): boolean {
  if (guard.type === "always") return true;

  if (guard.type === "gameplayActive") {
    return runtime.gameplayActive?.() === true;
  }

  if (guard.type === "all") {
    return guard.conditions.every((condition) =>
      evaluateGuard(condition, runtime),
    );
  }

  const value = runtime.readByte(guard.address, guard.wramBank);

  if (
    value === undefined ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 255
  ) {
    return false;
  }

  switch (guard.type) {
    case "memEquals":
      return value === guard.value;
    case "memNotEquals":
      return value !== guard.value;
    case "memRange":
      return value >= guard.min && value <= guard.max;
  }
}

export class EffectScheduler {
  private readonly pack: EffectPack;
  private readonly pending = new Set<string>();
  private readonly active = new Map<string, ActiveEffect>();
  private readonly cooldowns = new Map<string, number>();
  private frame = -1;

  constructor(
    pack: EffectPack,
    private readonly runtime: EffectRuntime,
    private readonly frameRate: number,
  ) {
    this.pack = effectPackSchema.parse(pack);

    if (!Number.isFinite(frameRate) || frameRate <= 0) {
      throw new Error("Invalid emulator frame rate");
    }
  }

  private compatible(): boolean {
    return (
      this.pack.romSha256 === this.runtime.romSha256 &&
      (this.pack.hardware === "any" ||
        this.pack.hardware === this.runtime.hardware)
    );
  }

  private frames(seconds: number): number {
    return Math.ceil(seconds * this.frameRate);
  }

  private definition(id: string): EffectDefinition {
    return this.pack.effects.find((effect) => effect.id === id)!;
  }

  queue(id: string): boolean {
    if (!this.compatible()) return false;
    if (!this.pack.effects.some((effect) => effect.id === id)) return false;
    if (this.pending.has(id) || this.active.has(id)) return false;

    if (this.frame + 1 < (this.cooldowns.get(id) ?? 0)) {
      return false;
    }

    this.pending.add(id);
    return true;
  }

  tick(): void {
    this.frame++;

    if (!this.compatible()) {
      this.clear();
      return;
    }

    for (const [id, state] of this.active) {
      const effect = this.definition(id);

      if (
        this.frame >= state.endFrame ||
        !evaluateGuard(effect.guard, this.runtime)
      ) {
        this.finish(id);
      } else {
        this.runtime.update(effect);
      }
    }

    const queued = [...this.pending];
    this.pending.clear();

    for (const id of queued) {
      const effect = this.definition(id);

      if (this.frame < (this.cooldowns.get(id) ?? 0)) continue;
      if (!evaluateGuard(effect.guard, this.runtime)) continue;
      if (!this.runtime.start(effect)) continue;

      const endFrame = this.frame + this.frames(effect.duration);

      this.active.set(id, {
        id,
        label: effect.label,
        startFrame: this.frame,
        endFrame,
      });

      if (effect.duration === 0) this.finish(id);
    }
  }

  private finish(id: string): void {
    const effect = this.definition(id);

    this.active.delete(id);
    this.cooldowns.set(
      id,
      this.frame + this.frames(effect.cooldown),
    );

    this.runtime.stop(effect);
  }

  get activeEffects(): readonly ActiveEffect[] {
    return [...this.active.values()].map((effect) => ({ ...effect }));
  }

  status(id: string): string {
    if (!this.compatible()) return "Unavailable";
    if (this.active.has(id)) return "Active";
    if (this.pending.has(id)) return "Queued";
    if (this.frame + 1 < (this.cooldowns.get(id) ?? 0)) {
      return "Cooldown";
    }
    return "Ready";
  }

  get currentFrame(): number {
    return this.frame;
  }

  clear(): void {
    for (const id of this.active.keys()) {
      this.runtime.stop(this.definition(id));
    }

    this.active.clear();
    this.pending.clear();
    this.cooldowns.clear();
  }
}
