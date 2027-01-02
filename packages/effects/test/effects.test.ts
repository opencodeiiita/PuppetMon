import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  EFFECT_PACK_FORMAT_VERSION,
  EffectPackValidationError,
  MAX_MANIFEST_BYTES,
  NO_COMPATIBLE_PACK_MESSAGE,
  createEffectPackRegistry,
  isAllowedMemoryAddress,
  matchEffectPack,
  parseEffectPackYaml,
  safeParseEffectPackYaml,
} from "../src/index.ts";
import {
  counterCartridge,
  testCartridge,
} from "../../../apps/web/test-cartridge.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SAMPLE_PACK_PATH = resolve(__dirname, "../packs/summit-demo.yaml");
const SAMPLE_PACK_YAML = readFileSync(SAMPLE_PACK_PATH, "utf8");

function sha256Hex(buffer: Uint8Array): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function buildValidYaml(overrides: {
  hardware?: string;
  romSha256?: string;
  effectBody?: string;
  extraTopLevel?: string;
} = {}): string {
  const hardware = overrides.hardware ?? "dmg";
  const romSha256 =
    overrides.romSha256 ??
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const effectBody =
    overrides.effectBody ??
    `  - id: set-flag
    label: "Set Flag"
    cooldown: 10
    duration: 0
    guard:
      type: always
    operation:
      type: write8
      address: 0xC000
      value: 1`;
  const extraTopLevel = overrides.extraTopLevel
    ? `\n${overrides.extraTopLevel}`
    : "";

  return `formatVersion: ${EFFECT_PACK_FORMAT_VERSION}
packVersion: "1.0.0"
name: "Test Pack"
hardware: ${hardware}
romSha256: "${romSha256}"${extraTopLevel}
effects:
${effectBody}
`;
}

test("valid sample manifest parses YAML, passes Zod validation, and matches Summit.gb SHA-256", () => {
  const pack = parseEffectPackYaml(SAMPLE_PACK_YAML);
  const summitHash = sha256Hex(testCartridge().buffer);

  assert.equal(pack.formatVersion, 1);
  assert.equal(pack.packVersion, "1.0.0");
  assert.equal(pack.hardware, "dmg");
  assert.equal(pack.romSha256, summitHash);
  assert.equal(pack.effects.length, 3);
  assert.deepEqual(
    pack.effects.map((e) => e.id),
    ["invert-dpad", "boost-wram-counter", "freeze-hram-flag"],
  );
});

test("allowlist accepts WRAM and HRAM boundary addresses and rejects all other regions", () => {
  const allowed = [0xc000, 0xcfff, 0xd000, 0xdfff, 0xff80, 0xfffe];
  for (const addr of allowed) {
    assert.equal(isAllowedMemoryAddress(addr), true, `Expected 0x${addr.toString(16)} to be allowed`);
  }

  const blocked = [
    -1,
    0x0000,
    0x0100,
    0x7fff, // ROM / MBC
    0x8000,
    0x9fff, // VRAM
    0xa000,
    0xbfff, // External SRAM
    0xe000,
    0xfdff, // Echo RAM
    0xfe00,
    0xfe9f, // OAM
    0xfea0,
    0xfeff, // Unusable
    0xff00,
    0xff40,
    0xff7f, // MMIO / I/O
    0xffff, // IE
    0x10000,
  ];
  for (const addr of blocked) {
    assert.equal(isAllowedMemoryAddress(addr), false, `Expected 0x${addr.toString(16)} to be blocked`);
  }
});

test("rejects malformed YAML (syntax errors, empty, multi-doc, aliases, duplicate keys, custom tags, __proto__, oversized)", () => {
  // Empty
  assert.equal(safeParseEffectPackYaml("").ok, false);
  assert.equal(safeParseEffectPackYaml("   \n  ").ok, false);

  // Broken YAML syntax
  assert.equal(safeParseEffectPackYaml("formatVersion: 1\n  bad: [unclosed").ok, false);

  // Multi-document YAML
  const multiDoc = `${SAMPLE_PACK_YAML}\n---\n${SAMPLE_PACK_YAML}`;
  const multiRes = safeParseEffectPackYaml(multiDoc);
  assert.equal(multiRes.ok, false);
  if (!multiRes.ok) {
    assert.match(multiRes.errors.join("\n"), /single YAML document/i);
  }

  // YAML anchors & aliases
  const withAlias = `formatVersion: 1
packVersion: "1.0.0"
name: "Alias Pack"
romSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
effects:
  - &eff
    id: first
    label: "First"
    cooldown: 5
    duration: 0
    guard:
      type: always
    operation:
      type: write8
      address: 0xC000
      value: 1
  - *eff
`;
  const aliasRes = safeParseEffectPackYaml(withAlias);
  assert.equal(aliasRes.ok, false);

  // Duplicate keys
  const dupKey = `formatVersion: 1
packVersion: "1.0.0"
name: "First Name"
name: "Second Name"
romSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
effects:
  - id: one
    label: "One"
    cooldown: 5
    duration: 0
    guard:
      type: always
    operation:
      type: write8
      address: 0xC000
      value: 1
`;
  assert.equal(safeParseEffectPackYaml(dupKey).ok, false);

  // Custom YAML tag
  const customTag = buildValidYaml({ extraTopLevel: "description: !custom hello" });
  assert.equal(safeParseEffectPackYaml(customTag).ok, false);

  // Prototype pollution key
  const protoYaml = buildValidYaml({ extraTopLevel: "__proto__:\n  polluted: true" });
  const protoRes = safeParseEffectPackYaml(protoYaml);
  assert.equal(protoRes.ok, false);
  if (!protoRes.ok) {
    assert.match(protoRes.errors.join("\n"), /__proto__/);
  }

  // Oversized manifest
  const oversized = `${SAMPLE_PACK_YAML}\n# ${"x".repeat(MAX_MANIFEST_BYTES + 100)}`;
  const sizeRes = safeParseEffectPackYaml(oversized);
  assert.equal(sizeRes.ok, false);
  if (!sizeRes.ok) {
    assert.match(sizeRes.errors.join("\n"), /maximum size/i);
  }
});

test("rejects unknown operations, unknown guards, and invalid schema fields", () => {
  // Unknown operation
  const unknownOp = buildValidYaml({
    effectBody: `  - id: arbitrary-exec
    label: "Arbitrary Exec"
    cooldown: 5
    duration: 0
    guard:
      type: always
    operation:
      type: evalScript
      code: "alert(1)"`,
  });
  assert.throws(() => parseEffectPackYaml(unknownOp), EffectPackValidationError);

  // Unknown guard
  const unknownGuard = buildValidYaml({
    effectBody: `  - id: expr-guard
    label: "Expression Guard"
    cooldown: 5
    duration: 0
    guard:
      type: jsExpression
      expr: "true"
    operation:
      type: write8
      address: 0xC000
      value: 1`,
  });
  assert.equal(safeParseEffectPackYaml(unknownGuard).ok, false);

  // Duplicate effect IDs
  const dupIds = buildValidYaml({
    effectBody: `  - id: dup-effect
    label: "First"
    cooldown: 5
    duration: 0
    guard:
      type: always
    operation:
      type: write8
      address: 0xC000
      value: 1
  - id: dup-effect
    label: "Second"
    cooldown: 5
    duration: 0
    guard:
      type: always
    operation:
      type: write8
      address: 0xC001
      value: 2`,
  });
  const dupRes = safeParseEffectPackYaml(dupIds);
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) {
    assert.match(dupRes.errors.join("\n"), /Duplicate effect id/i);
  }

  // Invalid romSha256 (uppercase or short)
  assert.equal(
    safeParseEffectPackYaml(
      buildValidYaml({
        romSha256: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      }),
    ).ok,
    false,
  );
  assert.equal(safeParseEffectPackYaml(buildValidYaml({ romSha256: "abcd1234" })).ok, false);

  // freeze8 with duration 0
  const zeroFreeze = buildValidYaml({
    effectBody: `  - id: bad-freeze
    label: "Bad Freeze"
    cooldown: 10
    duration: 0
    guard:
      type: always
    operation:
      type: freeze8
      address: 0xC010
      value: 5`,
  });
  assert.equal(safeParseEffectPackYaml(zeroFreeze).ok, false);

  // Unknown extra property
  const extraProp = buildValidYaml({ extraTopLevel: "unexpectedField: 123" });
  assert.equal(safeParseEffectPackYaml(extraProp).ok, false);
});

test("rejects out-of-range memory addresses in operations and guards, and enforces WRAM bank rules", () => {
  const disallowedAddresses = [
    0x0100, // ROM
    0x8000, // VRAM
    0xa000, // SRAM
    0xe000, // Echo RAM
    0xfe00, // OAM
    0xff40, // MMIO LCDC
    0xffff, // IE
  ];

  for (const addr of disallowedAddresses) {
    const badOp = buildValidYaml({
      effectBody: `  - id: bad-op
    label: "Bad Op"
    cooldown: 5
    duration: 0
    guard:
      type: always
    operation:
      type: write8
      address: 0x${addr.toString(16)}
      value: 1`,
    });
    const opRes = safeParseEffectPackYaml(badOp);
    assert.equal(opRes.ok, false, `Operation at 0x${addr.toString(16)} should fail`);

    const badGuard = buildValidYaml({
      effectBody: `  - id: bad-guard
    label: "Bad Guard"
    cooldown: 5
    duration: 0
    guard:
      type: memEquals
      address: 0x${addr.toString(16)}
      value: 1
    operation:
      type: write8
      address: 0xC000
      value: 1`,
    });
    const guardRes = safeParseEffectPackYaml(badGuard);
    assert.equal(guardRes.ok, false, `Guard at 0x${addr.toString(16)} should fail`);
  }

  // WRAMX bank 2 allowed on CGB, rejected on DMG
  const cgbBank2 = buildValidYaml({
    hardware: "cgb",
    effectBody: `  - id: cgb-bank2
    label: "CGB Bank 2 Write"
    cooldown: 5
    duration: 0
    guard:
      type: memEquals
      address: 0xD100
      wramBank: 2
      value: 0
    operation:
      type: write8
      address: 0xD100
      wramBank: 2
      value: 9`,
  });
  assert.equal(safeParseEffectPackYaml(cgbBank2).ok, true);

  const dmgBank2 = buildValidYaml({
    hardware: "dmg",
    effectBody: `  - id: dmg-bank2
    label: "DMG Bank 2 Write"
    cooldown: 5
    duration: 0
    guard:
      type: always
    operation:
      type: write8
      address: 0xD100
      wramBank: 2
      value: 9`,
  });
  assert.equal(safeParseEffectPackYaml(dmgBank2).ok, false);

  // wramBank on non-banked WRAM0 address rejected
  const bankOnWram0 = buildValidYaml({
    hardware: "cgb",
    effectBody: `  - id: bad-bank
    label: "Bad Bank"
    cooldown: 5
    duration: 0
    guard:
      type: always
    operation:
      type: write8
      address: 0xC100
      wramBank: 1
      value: 9`,
  });
  assert.equal(safeParseEffectPackYaml(bankOnWram0).ok, false);
});

test("registry matches exact ROM SHA-256 only and rejects duplicate romSha256 registrations", () => {
  const registry = createEffectPackRegistry({
    "summit-demo.yaml": SAMPLE_PACK_YAML,
  });

  const summitHash = sha256Hex(testCartridge().buffer);
  const counterHash = sha256Hex(counterCartridge().buffer);

  const matched = matchEffectPack(summitHash, registry);
  assert.ok(matched);
  assert.equal(matched.name, "Summit Test Cartridge Pack");

  // Exact match only: different ROM, uppercase hash, prefix, or empty must return null
  assert.equal(matchEffectPack(counterHash, registry), null);
  assert.equal(matchEffectPack(summitHash.toUpperCase(), registry), null);
  assert.equal(matchEffectPack(summitHash.slice(0, 32), registry), null);
  assert.equal(matchEffectPack("", registry), null);
  assert.equal(NO_COMPATIBLE_PACK_MESSAGE, "No compatible pack");

  // Duplicate romSha256 registration fails fast
  assert.throws(
    () =>
      createEffectPackRegistry({
        "a.yaml": SAMPLE_PACK_YAML,
        "b.yaml": SAMPLE_PACK_YAML,
      }),
    /Duplicate romSha256/,
  );
});
