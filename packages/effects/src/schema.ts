import { isAlias, isMap, isPair, isScalar, isSeq, parseAllDocuments } from "yaml";
import { z } from "zod";
import {
  ALLOWED_GAME_STATES,
  ALLOWED_HARDWARE_TARGETS,
  GAMEBOY_BUTTONS,
  TETROMINO_PIECES,
  describeMemoryRegion,
  formatHexAddress,
  isAllowedMemoryAddress,
  validateWramBank,
  type HardwareTarget,
} from "./allowlist";

export const EFFECT_PACK_FORMAT_VERSION = 1 as const;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_EFFECTS_PER_PACK = 64;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SHA256_REGEX = /^[0-9a-f]{64}$/;
const SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const EFFECT_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const byteSchema = z.number().int().min(0).max(255);
const wramBankSchema = z.number().int().min(1).max(7).optional();

const allowedAddressSchema = z
  .number()
  .int()
  .superRefine((address, ctx) => {
    if (!isAllowedMemoryAddress(address)) {
      ctx.addIssue({
        code: "custom",
        message: `Address ${formatHexAddress(address)} is in ${describeMemoryRegion(address)}, which is outside the approved WRAM (0xC000-0xDFFF) and HRAM (0xFF80-0xFFFE) allowlist`,
      });
    }
  });

const leafGuardSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("always"),
  }),
  z.strictObject({
    type: z.literal("stateFlag"),
    flag: z.enum(ALLOWED_GAME_STATES),
    equals: z.boolean().default(true),
  }),
  z.strictObject({
    type: z.literal("memEquals"),
    address: allowedAddressSchema,
    wramBank: wramBankSchema,
    value: byteSchema,
  }),
  z.strictObject({
    type: z.literal("memNotEquals"),
    address: allowedAddressSchema,
    wramBank: wramBankSchema,
    value: byteSchema,
  }),
  z
    .strictObject({
      type: z.literal("memRange"),
      address: allowedAddressSchema,
      wramBank: wramBankSchema,
      min: byteSchema,
      max: byteSchema,
    })
    .superRefine((guard, ctx) => {
      if (guard.min > guard.max) {
        ctx.addIssue({
          code: "custom",
          path: ["min"],
          message: `Guard memRange min (${guard.min}) cannot be greater than max (${guard.max})`,
        });
      }
    }),
]);

export const effectGuardSchema = z.discriminatedUnion("type", [
  ...leafGuardSchema.options,
  z.strictObject({
    type: z.literal("all"),
    conditions: z.array(leafGuardSchema).min(1).max(8),
  }),
]);

const buttonTargetSchema = z.enum(GAMEBOY_BUTTONS).nullable();

const buttonMapSchema = z
  .strictObject({
    up: buttonTargetSchema.optional(),
    down: buttonTargetSchema.optional(),
    left: buttonTargetSchema.optional(),
    right: buttonTargetSchema.optional(),
    a: buttonTargetSchema.optional(),
    b: buttonTargetSchema.optional(),
    start: buttonTargetSchema.optional(),
    select: buttonTargetSchema.optional(),
  })
  .superRefine((mappings, ctx) => {
    if (Object.keys(mappings).length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "inputRemap must remap or disable at least one Game Boy button",
      });
    }
  });

export const effectOperationSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("write8"),
    address: allowedAddressSchema,
    wramBank: wramBankSchema,
    value: byteSchema,
  }),
  z
    .strictObject({
      type: z.literal("add8"),
      address: allowedAddressSchema,
      wramBank: wramBankSchema,
      delta: z
        .number()
        .int()
        .min(-255)
        .max(255)
        .refine((v) => v !== 0, "delta must be non-zero"),
      clamp: z
        .strictObject({
          min: byteSchema,
          max: byteSchema,
        })
        .superRefine((clamp, ctx) => {
          if (clamp.min > clamp.max) {
            ctx.addIssue({
              code: "custom",
              path: ["min"],
              message: `clamp.min (${clamp.min}) cannot exceed clamp.max (${clamp.max})`,
            });
          }
        })
        .optional(),
    }),
  z.strictObject({
    type: z.literal("bit8"),
    address: allowedAddressSchema,
    wramBank: wramBankSchema,
    bit: z.number().int().min(0).max(7),
    mode: z.enum(["set", "clear", "toggle"]),
  }),
  z.strictObject({
    type: z.literal("freeze8"),
    address: allowedAddressSchema,
    wramBank: wramBankSchema,
    value: byteSchema,
  }),
  z.strictObject({
    type: z.literal("inputRemap"),
    mappings: buttonMapSchema,
  }),
  z.strictObject({
    type: z.literal("spawnRandomPiece"),
    pieces: z
      .array(z.enum(TETROMINO_PIECES))
      .min(1)
      .max(TETROMINO_PIECES.length)
      .refine(
        (items) => new Set(items).size === items.length,
        "pieces must not contain duplicate tetromino ids",
      )
      .default([...TETROMINO_PIECES]),
    intervalFrames: z.number().int().min(1).max(600).default(60),
    maxSpawns: z.number().int().min(1).max(64).optional(),
  }),
]);

export const effectDefinitionSchema = z
  .strictObject({
    id: z
      .string()
      .regex(
        EFFECT_ID_REGEX,
        "Effect id must be a lowercase slug (letters, digits, '-' or '_')",
      ),
    label: z.string().trim().min(1).max(80),
    description: z.string().trim().min(1).max(200).optional(),
    cooldown: z.number().int().min(0).max(3600),
    cooldownFrames: z.number().int().min(0).max(216000).optional(),
    duration: z.number().int().min(0).max(600),
    durationFrames: z.number().int().min(0).max(36000).optional(),
    guard: effectGuardSchema,
    operation: effectOperationSchema,
  })
  .superRefine((effect, ctx) => {
    const effectiveDuration = effect.durationFrames ?? effect.duration;
    if (
      (effect.operation.type === "freeze8" ||
        effect.operation.type === "inputRemap" ||
        effect.operation.type === "spawnRandomPiece") &&
      effectiveDuration <= 0
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["duration"],
        message: `Operation "${effect.operation.type}" requires duration > 0`,
      });
    }
  });

function checkGuardWramBanks(
  guard: z.infer<typeof effectGuardSchema>,
  hardware: HardwareTarget,
  basePath: (string | number)[],
  ctx: z.RefinementCtx,
): void {
  if (guard.type === "always" || guard.type === "stateFlag") return;
  if (guard.type === "all") {
    guard.conditions.forEach((condition, idx) => {
      checkGuardWramBanks(
        condition,
        hardware,
        [...basePath, "conditions", idx],
        ctx,
      );
    });
    return;
  }

  const bankError = validateWramBank(guard.address, guard.wramBank, hardware);
  if (bankError) {
    ctx.addIssue({
      code: "custom",
      path: [...basePath, "wramBank"],
      message: bankError,
    });
  }
}

export const effectPackSchema = z
  .strictObject({
    formatVersion: z.literal(EFFECT_PACK_FORMAT_VERSION),
    packVersion: z
      .string()
      .regex(SEMVER_REGEX, "packVersion must follow SemVer (e.g. 1.0.0)"),
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().min(1).max(300).optional(),
    hardware: z.enum(ALLOWED_HARDWARE_TARGETS).default("any"),
    romSha256: z
      .string()
      .regex(
        SHA256_REGEX,
        "romSha256 must be a 64-character lowercase hexadecimal SHA-256 digest",
      ),
    effects: z.array(effectDefinitionSchema).min(1).max(MAX_EFFECTS_PER_PACK),
  })
  .superRefine((pack, ctx) => {
    const seenIds = new Set<string>();
    pack.effects.forEach((effect, index) => {
      if (seenIds.has(effect.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["effects", index, "id"],
          message: `Duplicate effect id "${effect.id}"`,
        });
      } else {
        seenIds.add(effect.id);
      }

      if ("address" in effect.operation) {
        const bankError = validateWramBank(
          effect.operation.address,
          effect.operation.wramBank,
          pack.hardware,
        );
        if (bankError) {
          ctx.addIssue({
            code: "custom",
            path: ["effects", index, "operation", "wramBank"],
            message: bankError,
          });
        }
      }

      checkGuardWramBanks(
        effect.guard,
        pack.hardware,
        ["effects", index, "guard"],
        ctx,
      );
    });
  });

export type EffectGuard = z.infer<typeof effectGuardSchema>;
export type EffectOperation = z.infer<typeof effectOperationSchema>;
export type EffectDefinition = z.infer<typeof effectDefinitionSchema>;
export type EffectPack = z.infer<typeof effectPackSchema>;

export class EffectPackValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid effect pack:\n- ${issues.join("\n- ")}`);
    this.name = "EffectPackValidationError";
    this.issues = issues;
  }
}

export type EffectPackParseResult =
  | { ok: true; pack: EffectPack }
  | { ok: false; errors: string[] };

function inspectYamlNode(node: unknown, errors: string[]): void {
  if (!node || typeof node !== "object") return;

  if (isAlias(node)) {
    errors.push("YAML aliases and anchors are not allowed in effect packs");
    return;
  }

  const tagged = node as { tag?: string; anchor?: string };
  if (tagged.anchor) {
    errors.push("YAML anchors are not allowed in effect packs");
  }
  if (tagged.tag) {
    errors.push(`Custom or explicit YAML tags are not allowed (${tagged.tag})`);
  }

  if (isMap(node)) {
    for (const item of node.items) {
      if (isPair(item)) {
        if (isScalar(item.key)) {
          const rawKey = String(item.key.value ?? "");
          if (FORBIDDEN_KEYS.has(rawKey)) {
            errors.push(`Forbidden key "${rawKey}" is not allowed`);
          }
        }
        inspectYamlNode(item.key, errors);
        inspectYamlNode(item.value, errors);
      }
    }
    return;
  }

  if (isSeq(node)) {
    for (const item of node.items) {
      inspectYamlNode(item, errors);
    }
  }
}

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string[] {
  return issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "root";
    return `${path}: ${issue.message}`;
  });
}

export function safeParseEffectPackYaml(yamlText: string): EffectPackParseResult {
  if (typeof yamlText !== "string" || yamlText.trim().length === 0) {
    return { ok: false, errors: ["Effect pack YAML cannot be empty"] };
  }

  const byteLength = new TextEncoder().encode(yamlText).byteLength;
  if (byteLength > MAX_MANIFEST_BYTES) {
    return {
      ok: false,
      errors: [
        `Effect pack YAML exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes (${byteLength} bytes)`,
      ],
    };
  }

  let documents;
  try {
    documents = parseAllDocuments(yamlText, {
      strict: true,
      uniqueKeys: true,
      customTags: [],
      schema: "core",
    });
  } catch (error) {
    return {
      ok: false,
      errors: [
        error instanceof Error ? error.message : "Failed to parse YAML manifest",
      ],
    };
  }

  if (documents.length !== 1) {
    return {
      ok: false,
      errors: [
        `Expected a single YAML document, found ${documents.length}`,
      ],
    };
  }

  const [doc] = documents;
  if (doc.errors.length > 0) {
    return {
      ok: false,
      errors: doc.errors.map((err) => err.message.trim()),
    };
  }

  const astErrors: string[] = [];
  inspectYamlNode(doc.contents, astErrors);
  if (astErrors.length > 0) {
    return { ok: false, errors: astErrors };
  }

  let rawData: unknown;
  try {
    rawData = doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    return {
      ok: false,
      errors: [
        error instanceof Error ? error.message : "Failed to evaluate YAML document",
      ],
    };
  }

  const parsed = effectPackSchema.safeParse(rawData);
  if (!parsed.success) {
    return { ok: false, errors: formatZodIssues(parsed.error.issues) };
  }

  return { ok: true, pack: parsed.data };
}

export function parseEffectPackYaml(yamlText: string): EffectPack {
  const result = safeParseEffectPackYaml(yamlText);
  if (!result.ok) {
    throw new EffectPackValidationError(result.errors);
  }
  return result.pack;
}
