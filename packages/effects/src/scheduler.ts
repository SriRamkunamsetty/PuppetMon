import {
  isAllowedMemoryAddress,
  type GameBoyButton,
  type TetrominoPiece,
} from "./allowlist";
import { evaluateGuard, type GuardContext } from "./guards";
import { defaultRngSource, pickFromAllowlist, type RngSource } from "./rng";
import type { EffectDefinition, EffectPack } from "./schema";

export const DEFAULT_SCHEDULER_FPS = 60;
const MAX_RECENT_EVENTS = 24;

export interface SpawnedPieceEvent {
  readonly effectId: string;
  readonly piece: TetrominoPiece;
  readonly frameIndex: number;
  readonly spawnNumber: number;
}

export interface EffectExecutionContext extends GuardContext {
  /**
   * Optional allowlist-gated memory writer for WRAM/HRAM operations.
   */
  readonly writeMemory?: (
    address: number,
    value: number,
    wramBank?: number,
  ) => void;
  /**
   * Optional handler invoked when a `spawnRandomPiece` operation emits a piece.
   */
  readonly onSpawnPiece?: (event: SpawnedPieceEvent) => void;
}

export type EnqueueFailureReason =
  | "rom_mismatch"
  | "unknown_effect"
  | "already_queued"
  | "already_active"
  | "on_cooldown";

export type EnqueueResult =
  | { readonly ok: true; readonly effectId: string; readonly queuedAtFrame: number }
  | {
      readonly ok: false;
      readonly effectId: string;
      readonly reason: EnqueueFailureReason;
      readonly cooldownRemainingFrames?: number;
    };

export interface ActiveEffectState {
  readonly id: string;
  readonly label: string;
  readonly operationType: EffectDefinition["operation"]["type"];
  readonly startFrame: number;
  readonly endFrame: number;
  readonly durationFrames: number;
  readonly cooldownFrames: number;
  readonly spawnCount: number;
  readonly lastPiece?: TetrominoPiece;
}

export interface RejectedEffectEvent {
  readonly effectId: string;
  readonly frameIndex: number;
  readonly reason: "rom_mismatch" | "on_cooldown" | "guard_failed";
  readonly detail?: string;
}

export type SchedulerEventType =
  | "queued"
  | "started"
  | "ticked"
  | "spawned"
  | "stopped"
  | "completed"
  | "rejected"
  | "cleared";

export interface SchedulerEvent {
  readonly type: SchedulerEventType;
  readonly effectId: string;
  readonly frameIndex: number;
  readonly detail?: string;
  readonly piece?: TetrominoPiece;
}

export interface TickResult {
  readonly frameIndex: number;
  readonly started: readonly string[];
  readonly ticked: readonly string[];
  readonly stopped: readonly string[];
  readonly rejected: readonly RejectedEffectEvent[];
  readonly spawnedPieces: readonly SpawnedPieceEvent[];
}

export interface CooldownSnapshot {
  readonly effectId: string;
  readonly untilFrame: number;
  readonly remainingFrames: number;
}

export interface EffectSchedulerSnapshot {
  readonly romMatched: boolean;
  readonly frameIndex: number;
  readonly pendingIds: readonly string[];
  readonly active: readonly ActiveEffectState[];
  readonly cooldowns: readonly CooldownSnapshot[];
  readonly lastSpawnedPiece: SpawnedPieceEvent | null;
  readonly recentEvents: readonly SchedulerEvent[];
}

export interface EffectSchedulerOptions {
  readonly pack: EffectPack;
  readonly romSha256: string;
  readonly fps?: number;
  readonly rng?: RngSource;
}

interface InternalActiveEffect {
  readonly definition: EffectDefinition;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly durationFrames: number;
  readonly cooldownFrames: number;
  spawnCount: number;
  lastPiece?: TetrominoPiece;
}

function toFrames(
  explicitFrames: number | undefined,
  seconds: number,
  fps: number,
): number {
  if (explicitFrames !== undefined) {
    return Math.max(0, Math.round(explicitFrames));
  }
  return Math.max(0, Math.round(seconds * fps));
}

function clampByte(value: number): number {
  return Math.min(255, Math.max(0, Math.round(value)));
}

function applyApprovedWrite(
  address: number,
  value: number,
  wramBank: number | undefined,
  ctx: EffectExecutionContext,
): boolean {
  if (!isAllowedMemoryAddress(address) || !ctx.writeMemory) return false;
  ctx.writeMemory(address, clampByte(value), wramBank);
  return true;
}

/**
 * Deterministic, frame-boundary-aligned scheduler for validated effect packs.
 *
 * Lifecycle per `tick(frameIndex, ctx)` (called once right before each emulator frame):
 * 1. Stop and remove active effects where `frameIndex >= endFrame`, starting cooldown.
 * 2. Execute per-frame ticks for still-active effects.
 * 3. Evaluate queued effects in FIFO order (ROM match, cooldown, guard) and activate once.
 */
export class EffectScheduler {
  readonly pack: EffectPack;
  readonly romSha256: string;
  readonly romMatched: boolean;
  readonly fps: number;

  private readonly rng: RngSource;
  private readonly effectsById: Map<string, EffectDefinition>;
  private readonly pendingQueue: string[] = [];
  private readonly activeEffects = new Map<string, InternalActiveEffect>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly recentEvents: SchedulerEvent[] = [];

  private lastFrameIndex = -1;
  private lastSpawnedPiece: SpawnedPieceEvent | null = null;

  constructor(options: EffectSchedulerOptions) {
    const fps = options.fps ?? DEFAULT_SCHEDULER_FPS;
    if (!Number.isFinite(fps) || fps <= 0) {
      throw new Error(`Scheduler fps must be a positive finite number, got ${fps}`);
    }

    this.pack = options.pack;
    this.romSha256 = options.romSha256;
    this.romMatched =
      typeof options.romSha256 === "string" &&
      options.romSha256 === options.pack.romSha256;
    this.fps = fps;
    this.rng = options.rng ?? defaultRngSource;
    this.effectsById = new Map(
      options.pack.effects.map((effect) => [effect.id, effect]),
    );
  }

  private recordEvent(event: SchedulerEvent): void {
    this.recentEvents.push(event);
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.splice(0, this.recentEvents.length - MAX_RECENT_EVENTS);
    }
  }

  private getCooldownRemaining(effectId: string, frameIndex: number): number {
    const until = this.cooldownUntil.get(effectId);
    if (until === undefined) return 0;
    return Math.max(0, until - frameIndex);
  }

  /**
   * Queues a validated effect to start at the next frame boundary.
   * Never executes immediately or mid-frame.
   */
  enqueue(
    effectId: string,
    requestedAtFrame = Math.max(0, this.lastFrameIndex),
  ): EnqueueResult {
    if (!this.romMatched) {
      return { ok: false, effectId, reason: "rom_mismatch" };
    }

    if (!this.effectsById.has(effectId)) {
      return { ok: false, effectId, reason: "unknown_effect" };
    }

    if (this.pendingQueue.includes(effectId)) {
      return { ok: false, effectId, reason: "already_queued" };
    }

    if (this.activeEffects.has(effectId)) {
      return { ok: false, effectId, reason: "already_active" };
    }

    const remaining = this.getCooldownRemaining(effectId, requestedAtFrame);
    if (remaining > 0) {
      return {
        ok: false,
        effectId,
        reason: "on_cooldown",
        cooldownRemainingFrames: remaining,
      };
    }

    this.pendingQueue.push(effectId);
    this.recordEvent({
      type: "queued",
      effectId,
      frameIndex: requestedAtFrame,
    });
    return { ok: true, effectId, queuedAtFrame: requestedAtFrame };
  }

  /**
   * Advances the scheduler at a single emulator frame boundary.
   */
  tick(frameIndex: number, ctx: EffectExecutionContext = {}): TickResult {
    if (!Number.isInteger(frameIndex) || frameIndex < 0) {
      throw new Error(
        `frameIndex must be a non-negative integer, got ${frameIndex}`,
      );
    }
    if (frameIndex < this.lastFrameIndex) {
      throw new Error(
        `frameIndex must be monotonic (${frameIndex} < ${this.lastFrameIndex}); call reset() first`,
      );
    }
    this.lastFrameIndex = frameIndex;

    const started: string[] = [];
    const ticked: string[] = [];
    const stopped: string[] = [];
    const rejected: RejectedEffectEvent[] = [];
    const spawnedPieces: SpawnedPieceEvent[] = [];

    // Phase 1: Stop and remove expired effects BEFORE ticking or activating new ones.
    for (const [id, active] of this.activeEffects.entries()) {
      if (frameIndex >= active.endFrame) {
        this.activeEffects.delete(id);
        this.cooldownUntil.set(id, frameIndex + active.cooldownFrames);
        stopped.push(id);
        this.recordEvent({
          type: "stopped",
          effectId: id,
          frameIndex,
          detail: `Expired at frame ${frameIndex}`,
        });
      }
    }

    // Phase 2: Tick still-active effects (strictly while startFrame < frameIndex < endFrame).
    for (const [id, active] of this.activeEffects.entries()) {
      const didRun = this.executeOperationFrame(
        active,
        frameIndex,
        false,
        ctx,
        spawnedPieces,
      );
      if (didRun) {
        ticked.push(id);
        this.recordEvent({
          type: "ticked",
          effectId: id,
          frameIndex,
        });
      }
    }

    // Phase 3: Evaluate queued pending effects in FIFO order.
    const toProcess = this.pendingQueue.splice(0, this.pendingQueue.length);
    for (const id of toProcess) {
      const definition = this.effectsById.get(id);
      if (!definition) continue;

      if (!this.romMatched) {
        rejected.push({
          effectId: id,
          frameIndex,
          reason: "rom_mismatch",
          detail: "Loaded ROM SHA-256 does not match effect pack",
        });
        this.recordEvent({
          type: "rejected",
          effectId: id,
          frameIndex,
          detail: "ROM mismatch",
        });
        continue;
      }

      const cooldownRemaining = this.getCooldownRemaining(id, frameIndex);
      if (cooldownRemaining > 0) {
        rejected.push({
          effectId: id,
          frameIndex,
          reason: "on_cooldown",
          detail: `${cooldownRemaining} frames remaining`,
        });
        this.recordEvent({
          type: "rejected",
          effectId: id,
          frameIndex,
          detail: `Cooldown (${cooldownRemaining}f left)`,
        });
        continue;
      }

      const guardResult = evaluateGuard(definition.guard, ctx);
      if (!guardResult.passed) {
        rejected.push({
          effectId: id,
          frameIndex,
          reason: "guard_failed",
          detail: guardResult.reason,
        });
        this.recordEvent({
          type: "rejected",
          effectId: id,
          frameIndex,
          detail: guardResult.reason ?? "Guard failed",
        });
        continue;
      }

      const durationFrames = toFrames(
        definition.durationFrames,
        definition.duration,
        this.fps,
      );
      const cooldownFrames = toFrames(
        definition.cooldownFrames,
        definition.cooldown,
        this.fps,
      );

      const active: InternalActiveEffect = {
        definition,
        startFrame: frameIndex,
        endFrame: frameIndex + durationFrames,
        durationFrames,
        cooldownFrames,
        spawnCount: 0,
      };

      started.push(id);
      this.recordEvent({
        type: "started",
        effectId: id,
        frameIndex,
        detail:
          durationFrames > 0
            ? `Active frames [${frameIndex}, ${frameIndex + durationFrames})`
            : "Instant effect",
      });

      this.executeOperationFrame(active, frameIndex, true, ctx, spawnedPieces);

      if (durationFrames === 0) {
        this.cooldownUntil.set(id, frameIndex + cooldownFrames);
        stopped.push(id);
        this.recordEvent({
          type: "completed",
          effectId: id,
          frameIndex,
          detail: `Instant completed; cooldown ${cooldownFrames}f`,
        });
      } else {
        this.activeEffects.set(id, active);
      }
    }

    return { frameIndex, started, ticked, stopped, rejected, spawnedPieces };
  }

  private executeOperationFrame(
    active: InternalActiveEffect,
    frameIndex: number,
    isStartFrame: boolean,
    ctx: EffectExecutionContext,
    spawnedPieces: SpawnedPieceEvent[],
  ): boolean {
    const { operation, id } = active.definition;
    switch (operation.type) {
      case "spawnRandomPiece": {
        if (
          operation.maxSpawns !== undefined &&
          active.spawnCount >= operation.maxSpawns
        ) {
          return false;
        }
        const elapsed = frameIndex - active.startFrame;
        if (!isStartFrame && elapsed % operation.intervalFrames !== 0) {
          return false;
        }
        const piece = pickFromAllowlist(operation.pieces, this.rng);
        active.spawnCount += 1;
        active.lastPiece = piece;
        const spawnEvent: SpawnedPieceEvent = {
          effectId: id,
          piece,
          frameIndex,
          spawnNumber: active.spawnCount,
        };
        this.lastSpawnedPiece = spawnEvent;
        spawnedPieces.push(spawnEvent);
        this.recordEvent({
          type: "spawned",
          effectId: id,
          frameIndex,
          piece,
          detail: `Spawned ${piece}-piece (#${spawnEvent.spawnNumber})`,
        });
        ctx.onSpawnPiece?.(spawnEvent);
        return true;
      }

      case "inputRemap":
        // Applied continuously by the host keyboard mapper via getActiveInputRemap().
        return isStartFrame;

      case "freeze8":
        return applyApprovedWrite(
          operation.address,
          operation.value,
          operation.wramBank,
          ctx,
        );

      case "write8":
        if (!isStartFrame) return false;
        return applyApprovedWrite(
          operation.address,
          operation.value,
          operation.wramBank,
          ctx,
        );

      case "add8": {
        if (!isStartFrame || !ctx.readMemory || !ctx.writeMemory) return false;
        if (!isAllowedMemoryAddress(operation.address)) return false;
        const current = ctx.readMemory(operation.address, operation.wramBank);
        if (typeof current !== "number") return false;
        let next = current + operation.delta;
        if (operation.clamp) {
          next = Math.min(operation.clamp.max, Math.max(operation.clamp.min, next));
        }
        return applyApprovedWrite(
          operation.address,
          next,
          operation.wramBank,
          ctx,
        );
      }

      case "bit8": {
        if (!isStartFrame || !ctx.readMemory || !ctx.writeMemory) return false;
        if (!isAllowedMemoryAddress(operation.address)) return false;
        const current = ctx.readMemory(operation.address, operation.wramBank);
        if (typeof current !== "number") return false;
        const mask = 1 << operation.bit;
        const next =
          operation.mode === "set"
            ? current | mask
            : operation.mode === "clear"
              ? current & ~mask
              : current ^ mask;
        return applyApprovedWrite(
          operation.address,
          next,
          operation.wramBank,
          ctx,
        );
      }
    }
  }

  /**
   * Returns merged active `inputRemap` overrides (empty object when none are active).
   */
  getActiveInputRemap(): Partial<Record<GameBoyButton, GameBoyButton | null>> {
    const merged: Partial<Record<GameBoyButton, GameBoyButton | null>> = {};
    for (const active of this.activeEffects.values()) {
      if (active.definition.operation.type === "inputRemap") {
        Object.assign(merged, active.definition.operation.mappings);
      }
    }
    return merged;
  }

  /**
   * Stops and removes all active/pending effects and resets cooldowns.
   * Call on emulator reset, model change, or ROM unload.
   */
  clear(): void {
    const frameIndex = Math.max(0, this.lastFrameIndex);
    for (const id of this.activeEffects.keys()) {
      this.recordEvent({
        type: "cleared",
        effectId: id,
        frameIndex,
        detail: "Cleared",
      });
    }
    this.pendingQueue.length = 0;
    this.activeEffects.clear();
    this.cooldownUntil.clear();
    this.lastSpawnedPiece = null;
  }

  /**
   * Full reset including monotonic frame index counter.
   */
  reset(): void {
    this.clear();
    this.recentEvents.length = 0;
    this.lastFrameIndex = -1;
  }

  getSnapshot(
    frameIndex = Math.max(0, this.lastFrameIndex),
  ): EffectSchedulerSnapshot {
    const active: ActiveEffectState[] = [];
    for (const entry of this.activeEffects.values()) {
      active.push({
        id: entry.definition.id,
        label: entry.definition.label,
        operationType: entry.definition.operation.type,
        startFrame: entry.startFrame,
        endFrame: entry.endFrame,
        durationFrames: entry.durationFrames,
        cooldownFrames: entry.cooldownFrames,
        spawnCount: entry.spawnCount,
        lastPiece: entry.lastPiece,
      });
    }

    const cooldowns: CooldownSnapshot[] = [];
    for (const [effectId, untilFrame] of this.cooldownUntil.entries()) {
      const remainingFrames = Math.max(0, untilFrame - frameIndex);
      if (remainingFrames > 0) {
        cooldowns.push({ effectId, untilFrame, remainingFrames });
      }
    }

    return {
      romMatched: this.romMatched,
      frameIndex,
      pendingIds: [...this.pendingQueue],
      active,
      cooldowns,
      lastSpawnedPiece: this.lastSpawnedPiece,
      recentEvents: [...this.recentEvents],
    };
  }
}
