import {
  describeMemoryRegion,
  formatHexAddress,
  isAllowedMemoryAddress,
  type AllowedGameState,
} from "./allowlist";
import type { EffectGuard } from "./schema";

export interface GuardContext {
  /**
   * Optional allowlist-gated memory reader for WRAM/HRAM guards.
   * Return undefined when memory inspection is unavailable.
   */
  readonly readMemory?: (address: number, wramBank?: number) => number | undefined;
  /**
   * Optional game-state flag checker for named host/runtime guards.
   */
  readonly isStateFlag?: (flag: AllowedGameState) => boolean;
}

export interface GuardEvaluationResult {
  readonly passed: boolean;
  readonly reason?: string;
}

function readApprovedByte(
  address: number,
  wramBank: number | undefined,
  ctx: GuardContext,
): { ok: true; value: number } | { ok: false; reason: string } {
  // Defence-in-depth: enforce the memory allowlist again at evaluation time.
  if (!isAllowedMemoryAddress(address)) {
    return {
      ok: false,
      reason: `Address ${formatHexAddress(address)} is in ${describeMemoryRegion(address)} and cannot be read`,
    };
  }

  if (!ctx.readMemory) {
    return {
      ok: false,
      reason: `Memory reader unavailable for guard at ${formatHexAddress(address)}`,
    };
  }

  const value = ctx.readMemory(address, wramBank);
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 255
  ) {
    return {
      ok: false,
      reason: `Invalid or unavailable byte value at ${formatHexAddress(address)}`,
    };
  }

  return { ok: true, value };
}

/**
 * Evaluates a validated EffectGuard against runtime emulator context.
 * Strictly fail-closed: missing readers, flags, or invalid reads reject activation.
 */
export function evaluateGuard(
  guard: EffectGuard,
  ctx: GuardContext = {},
): GuardEvaluationResult {
  switch (guard.type) {
    case "always":
      return { passed: true };

    case "stateFlag": {
      if (!ctx.isStateFlag) {
        return {
          passed: false,
          reason: `State flag provider unavailable for "${guard.flag}"`,
        };
      }
      const actual = Boolean(ctx.isStateFlag(guard.flag));
      if (actual !== guard.equals) {
        return {
          passed: false,
          reason: `State flag "${guard.flag}" is ${actual}, expected ${guard.equals}`,
        };
      }
      return { passed: true };
    }

    case "memEquals": {
      const read = readApprovedByte(guard.address, guard.wramBank, ctx);
      if (!read.ok) return { passed: false, reason: read.reason };
      if (read.value !== guard.value) {
        return {
          passed: false,
          reason: `Memory ${formatHexAddress(guard.address)} is ${read.value}, expected ${guard.value}`,
        };
      }
      return { passed: true };
    }

    case "memNotEquals": {
      const read = readApprovedByte(guard.address, guard.wramBank, ctx);
      if (!read.ok) return { passed: false, reason: read.reason };
      if (read.value === guard.value) {
        return {
          passed: false,
          reason: `Memory ${formatHexAddress(guard.address)} equals forbidden value ${guard.value}`,
        };
      }
      return { passed: true };
    }

    case "memRange": {
      const read = readApprovedByte(guard.address, guard.wramBank, ctx);
      if (!read.ok) return { passed: false, reason: read.reason };
      if (read.value < guard.min || read.value > guard.max) {
        return {
          passed: false,
          reason: `Memory ${formatHexAddress(guard.address)} is ${read.value}, outside [${guard.min}, ${guard.max}]`,
        };
      }
      return { passed: true };
    }

    case "all": {
      for (const condition of guard.conditions) {
        const result = evaluateGuard(condition, ctx);
        if (!result.passed) return result;
      }
      return { passed: true };
    }
  }
}
