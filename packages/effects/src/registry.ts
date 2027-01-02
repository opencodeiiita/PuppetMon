import { parseEffectPackYaml, type EffectPack } from "./schema.ts";

export const NO_COMPATIBLE_PACK_MESSAGE = "No compatible pack";

const SHA256_REGEX = /^[0-9a-f]{64}$/;

export interface EffectPackRegistry {
  readonly packs: readonly EffectPack[];
  match(romSha256: string): EffectPack | null;
}

export function createEffectPackRegistry(
  yamlSources: Record<string, string> | readonly string[],
): EffectPackRegistry {
  const entries: readonly [string, string][] = Array.isArray(yamlSources)
    ? yamlSources.map((source, index) => [`pack[${index}]`, source])
    : Object.entries(yamlSources).sort(([a], [b]) => a.localeCompare(b));

  const byHash = new Map<string, EffectPack>();
  const packs: EffectPack[] = [];

  for (const [sourceName, yamlText] of entries) {
    let pack: EffectPack;
    try {
      pack = parseEffectPackYaml(yamlText);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to register effect pack "${sourceName}": ${detail}`);
    }

    const existing = byHash.get(pack.romSha256);
    if (existing) {
      throw new Error(
        `Duplicate romSha256 "${pack.romSha256}" registered by "${sourceName}" (${pack.name}) and "${existing.name}"`,
      );
    }

    byHash.set(pack.romSha256, pack);
    packs.push(pack);
  }

  return {
    packs,
    match(romSha256: string): EffectPack | null {
      return matchEffectPack(romSha256, byHash);
    },
  };
}

export function matchEffectPack(
  romSha256: string,
  source: EffectPackRegistry | ReadonlyMap<string, EffectPack> | readonly EffectPack[],
): EffectPack | null {
  if (typeof romSha256 !== "string" || !SHA256_REGEX.test(romSha256)) {
    return null;
  }

  if (source instanceof Map) {
    return source.get(romSha256) ?? null;
  }

  if (Array.isArray(source)) {
    return source.find((pack) => pack.romSha256 === romSha256) ?? null;
  }

  return (source as EffectPackRegistry).match(romSha256);
}
