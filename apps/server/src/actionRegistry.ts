import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ApprovedCrowdAction {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly cooldown: number;
  readonly duration: number;
  readonly operationType: string;
  readonly packName: string;
}

export interface ActionRegistry {
  get(actionId: string): ApprovedCrowdAction | undefined;
  list(): ApprovedCrowdAction[];
}

const ACTION_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DEFAULT_PACKS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/effects/packs",
);

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Parses approved effect metadata entries from a validated pack YAML manifest. */
export function parsePackActions(yamlText: string): ApprovedCrowdAction[] {
  const lines = yamlText.split(/\r?\n/);
  let packName = "unknown";
  let inEffects = false;
  let section: "root" | "operation" | "guard" | null = null;
  let current: {
    id?: string;
    label?: string;
    description?: string;
    cooldown?: number;
    duration?: number;
    operationType?: string;
  } | null = null;

  const parsed: ApprovedCrowdAction[] = [];

  const flush = () => {
    if (!current || !current.id) {
      return;
    }
    if (
      !ACTION_ID_REGEX.test(current.id) ||
      !current.label ||
      current.cooldown === undefined ||
      current.duration === undefined ||
      !current.operationType
    ) {
      throw new Error(`Incomplete approved action definition for "${current.id}"`);
    }
    parsed.push({
      id: current.id,
      label: current.label,
      ...(current.description ? { description: current.description } : {}),
      cooldown: current.cooldown,
      duration: current.duration,
      operationType: current.operationType,
      packName,
    });
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    if (!inEffects) {
      if (indent === 0 && trimmed.startsWith("name:")) {
        packName = unquoteYamlScalar(trimmed.slice("name:".length));
      } else if (indent === 0 && trimmed === "effects:") {
        inEffects = true;
      }
      continue;
    }

    if (indent === 0 && !trimmed.startsWith("-")) {
      break;
    }

    const idMatch = /^\s*-\s+id:\s*(.+)$/.exec(rawLine);
    if (idMatch) {
      flush();
      current = { id: unquoteYamlScalar(idMatch[1]) };
      section = "root";
      continue;
    }

    if (!current) {
      continue;
    }

    if (indent === 4) {
      section = "root";
      if (trimmed === "operation:") {
        section = "operation";
      } else if (trimmed === "guard:") {
        section = "guard";
      } else if (trimmed.startsWith("label:")) {
        current.label = unquoteYamlScalar(trimmed.slice("label:".length));
      } else if (trimmed.startsWith("description:")) {
        current.description = unquoteYamlScalar(trimmed.slice("description:".length));
      } else if (trimmed.startsWith("cooldown:")) {
        const value = Number(trimmed.slice("cooldown:".length).trim());
        if (Number.isInteger(value) && value >= 0) {
          current.cooldown = value;
        }
      } else if (trimmed.startsWith("duration:")) {
        const value = Number(trimmed.slice("duration:".length).trim());
        if (Number.isInteger(value) && value >= 0) {
          current.duration = value;
        }
      }
      continue;
    }

    if (indent === 6 && section === "operation" && trimmed.startsWith("type:")) {
      current.operationType = unquoteYamlScalar(trimmed.slice("type:".length));
    }
  }

  flush();
  return parsed;
}

/** Builds an immutable allowlist registry keyed by approved crowd action ID. */
export function createActionRegistry(
  actions: readonly ApprovedCrowdAction[],
): ActionRegistry {
  const byId = new Map<string, ApprovedCrowdAction>();
  for (const action of actions) {
    if (!ACTION_ID_REGEX.test(action.id)) {
      throw new Error(`Invalid crowd action id "${action.id}"`);
    }
    if (!byId.has(action.id)) {
      byId.set(action.id, action);
    }
  }

  return {
    get(actionId: string): ApprovedCrowdAction | undefined {
      return byId.get(actionId);
    },
    list(): ApprovedCrowdAction[] {
      return [...byId.values()];
    },
  };
}

/** Loads approved crowd actions from the server's YAML effect packs directory. */
export function loadDefaultActionRegistry(
  packsDir: string = DEFAULT_PACKS_DIR,
): ActionRegistry {
  const files = readdirSync(packsDir)
    .filter((file) => file.endsWith(".yaml") || file.endsWith(".yml"))
    .sort((a, b) => a.localeCompare(b));

  const actions: ApprovedCrowdAction[] = [];
  for (const file of files) {
    const content = readFileSync(resolve(packsDir, file), "utf8");
    actions.push(...parsePackActions(content));
  }

  return createActionRegistry(actions);
}
