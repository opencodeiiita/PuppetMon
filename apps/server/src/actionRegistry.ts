import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEffectPackYaml } from "@pocket-party/effects";

export interface ApprovedAction {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly cooldownSeconds: number;
  readonly durationSeconds: number;
  readonly packName: string;
  readonly romSha256: string;
}

export interface ActionRegistry {
  get(actionId: string): ApprovedAction | undefined;
  has(actionId: string): boolean;
  list(): readonly ApprovedAction[];
}

/**
 * Extracts approved effect metadata (`id`, `label`, `description`, `cooldown`,
 * `duration`) from a validated pack YAML manifest in `packages/effects/packs/`.
 */
function parsePackManifestActions(yamlText: string): ApprovedAction[] {
  const pack = parseEffectPackYaml(yamlText);
  return pack.effects.map((effect) => ({
    id: effect.id,
    label: effect.label,
    description: effect.description ?? "",
    cooldownSeconds: effect.cooldown,
    durationSeconds: effect.duration,
    packName: pack.name,
    romSha256: pack.romSha256,
  }));
}

/** Creates an immutable server-side allowlisted registry of approved crowd actions. */
export function createActionRegistry(
  actions: readonly ApprovedAction[],
): ActionRegistry {
  const byId = new Map<string, ApprovedAction>();

  for (const action of actions) {
    if (byId.has(action.id)) {
      throw new Error(`Duplicate approved action ID "${action.id}"`);
    }
    byId.set(action.id, Object.freeze({ ...action }));
  }

  const ordered = Object.freeze(Array.from(byId.values()));

  return {
    get(actionId: string): ApprovedAction | undefined {
      return byId.get(actionId);
    },
    has(actionId: string): boolean {
      return byId.has(actionId);
    },
    list(): readonly ApprovedAction[] {
      return ordered;
    },
  };
}

/** Loads all approved crowd actions from `packages/effects/packs/*.yaml`. */
export function loadDefaultActionRegistry(packsDir?: string): ActionRegistry {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const targetDir =
    packsDir ?? resolve(moduleDir, "../../../packages/effects/packs");

  const yamlFiles = readdirSync(targetDir)
    .filter((file) => file.endsWith(".yaml") || file.endsWith(".yml"))
    .sort((a, b) => a.localeCompare(b));

  const actions: ApprovedAction[] = [];
  for (const file of yamlFiles) {
    const yamlText = readFileSync(resolve(targetDir, file), "utf8");
    actions.push(...parsePackManifestActions(yamlText));
  }

  return createActionRegistry(actions);
}
