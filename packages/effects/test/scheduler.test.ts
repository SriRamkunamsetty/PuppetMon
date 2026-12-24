import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  EffectScheduler,
  TETROMINO_PIECES,
  createEffectPackRegistry,
  createSeededRng,
  evaluateGuard,
  matchEffectPack,
  parseEffectPackYaml,
  pickFromAllowlist,
  safeParseEffectPackYaml,
  type EffectPack,
  type TetrominoPiece,
} from "../src/index";
import {
  counterCartridge,
  testCartridge,
  tetrisSampleCartridge,
} from "../../../apps/web/test-cartridge.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TETRIS_PACK_YAML = readFileSync(
  resolve(__dirname, "../packs/tetris-sample.yaml"),
  "utf8",
);
const SUMMIT_PACK_YAML = readFileSync(
  resolve(__dirname, "../packs/summit-demo.yaml"),
  "utf8",
);

function sha256Hex(buffer: Uint8Array): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function makePack(
  romSha256: string,
  effects: EffectPack["effects"],
): EffectPack {
  return {
    formatVersion: 1,
    packVersion: "1.0.0",
    name: "Scheduler Test Pack",
    hardware: "dmg",
    romSha256,
    effects,
  };
}

const VALID_HASH =
  "1111111111111111111111111111111111111111111111111111111111111111";
const WRONG_HASH =
  "2222222222222222222222222222222222222222222222222222222222222222";

test("tetris-sample.yaml passes validation, matches TetrisSample.gb SHA-256 only, and coexists with summit-demo.yaml", () => {
  const pack = parseEffectPackYaml(TETRIS_PACK_YAML);
  const tetrisHash = sha256Hex(tetrisSampleCartridge().buffer);
  const summitHash = sha256Hex(testCartridge().buffer);
  const counterHash = sha256Hex(counterCartridge().buffer);

  assert.equal(pack.formatVersion, 1);
  assert.equal(pack.name, "Tetris Sample Pack");
  assert.equal(pack.romSha256, tetrisHash);
  assert.equal(pack.effects.length, 1);

  const randomBlocks = pack.effects[0];
  assert.equal(randomBlocks.id, "random-blocks");
  assert.equal(randomBlocks.label, "Random Blocks");
  assert.deepEqual(randomBlocks.guard, {
    type: "stateFlag",
    flag: "activeGameplay",
    equals: true,
  });
  assert.equal(randomBlocks.operation.type, "spawnRandomPiece");
  assert.deepEqual(randomBlocks.operation.pieces, [...TETROMINO_PIECES]);

  const registry = createEffectPackRegistry({
    "summit-demo.yaml": SUMMIT_PACK_YAML,
    "tetris-sample.yaml": TETRIS_PACK_YAML,
  });
  assert.equal(registry.packs.length, 2);
  assert.equal(matchEffectPack(tetrisHash, registry)?.name, "Tetris Sample Pack");
  assert.equal(
    matchEffectPack(summitHash, registry)?.name,
    "Summit Test Cartridge Pack",
  );
  assert.equal(matchEffectPack(counterHash, registry), null);
});

test("schema rejects invalid spawnRandomPiece definitions and unknown state flags", () => {
  const badPiece = `formatVersion: 1
packVersion: "1.0.0"
name: "Bad Piece"
hardware: dmg
romSha256: "${VALID_HASH}"
effects:
  - id: bad-piece
    label: "Bad Piece"
    cooldown: 5
    duration: 2
    guard:
      type: stateFlag
      flag: activeGameplay
    operation:
      type: spawnRandomPiece
      pieces: [I, X]
`;
  assert.equal(safeParseEffectPackYaml(badPiece).ok, false);

  const dupPieces = badPiece.replace("[I, X]", "[T, T]");
  assert.equal(safeParseEffectPackYaml(dupPieces).ok, false);

  const zeroDuration = badPiece
    .replace("pieces: [I, X]", "pieces: [I, O]")
    .replace("duration: 2", "duration: 0");
  assert.equal(safeParseEffectPackYaml(zeroDuration).ok, false);

  const badInterval = badPiece
    .replace("pieces: [I, X]", "pieces: [I, O]")
    .replace("pieces: [I, O]", "pieces: [I, O]\n      intervalFrames: 0");
  assert.equal(safeParseEffectPackYaml(badInterval).ok, false);

  const badFlag = badPiece
    .replace("flag: activeGameplay", "flag: arbitraryFlag")
    .replace("[I, X]", "[I]");
  assert.equal(safeParseEffectPackYaml(badFlag).ok, false);

  const arbitraryAddressField = badPiece
    .replace("pieces: [I, X]", "pieces: [I]\n      address: 0xC203");
  assert.equal(safeParseEffectPackYaml(arbitraryAddressField).ok, false);
});

test("scheduler holds enqueued effect until next frame boundary and activates only once per activation", () => {
  const pack = parseEffectPackYaml(TETRIS_PACK_YAML);
  const spawned: TetrominoPiece[] = [];
  const scheduler = new EffectScheduler({
    pack,
    romSha256: pack.romSha256,
    rng: createSeededRng(42),
  });

  // Advance to frame 10 with nothing queued.
  const preTick = scheduler.tick(10, { isStateFlag: () => true });
  assert.deepEqual(preTick.started, []);
  assert.equal(scheduler.getSnapshot(10).active.length, 0);

  // Enqueue between frame 10 and frame 11: MUST NOT execute immediately.
  const enq1 = scheduler.enqueue("random-blocks", 10);
  assert.equal(enq1.ok, true);
  assert.equal(scheduler.getSnapshot(10).active.length, 0);
  assert.deepEqual(scheduler.getSnapshot(10).pendingIds, ["random-blocks"]);
  assert.equal(spawned.length, 0);

  // Duplicate enqueue while pending must be rejected.
  const enqDupPending = scheduler.enqueue("random-blocks", 10);
  assert.deepEqual(enqDupPending, {
    ok: false,
    effectId: "random-blocks",
    reason: "already_queued",
  });

  // Next frame boundary (frame 11): activates exactly once.
  const tick11 = scheduler.tick(11, {
    isStateFlag: () => true,
    onSpawnPiece: (event) => spawned.push(event.piece),
  });
  assert.deepEqual(tick11.started, ["random-blocks"]);
  assert.equal(tick11.spawnedPieces.length, 1);
  assert.equal(spawned.length, 1);
  assert.equal(scheduler.getSnapshot(11).pendingIds.length, 0);
  assert.equal(scheduler.getSnapshot(11).active.length, 1);
  assert.equal(scheduler.getSnapshot(11).active[0].startFrame, 11);
  assert.equal(scheduler.getSnapshot(11).active[0].endFrame, 311);

  // Duplicate enqueue while active must be rejected.
  const enqDupActive = scheduler.enqueue("random-blocks", 12);
  assert.deepEqual(enqDupActive, {
    ok: false,
    effectId: "random-blocks",
    reason: "already_active",
  });
});

test("scheduler stops effect at exact configured frame, does not run afterward, and enforces cooldown", () => {
  const pack = makePack(VALID_HASH, [
    {
      id: "freeze-test",
      label: "Freeze Byte",
      cooldown: 1,
      cooldownFrames: 5,
      duration: 1,
      durationFrames: 3,
      guard: { type: "always" },
      operation: { type: "freeze8", address: 0xc000, value: 99 },
    },
  ]);

  const writes: Array<{ frame: number; address: number; value: number }> = [];
  const scheduler = new EffectScheduler({ pack, romSha256: VALID_HASH });

  assert.equal(scheduler.enqueue("freeze-test", 0).ok, true);

  // Active strictly on frames [10, 13): 10, 11, 12.
  for (const frame of [10, 11, 12]) {
    const res = scheduler.tick(frame, {
      writeMemory: (address, value) => writes.push({ frame, address, value }),
    });
    assert.deepEqual(res.stopped, []);
    if (frame === 10) assert.deepEqual(res.started, ["freeze-test"]);
    else assert.deepEqual(res.ticked, ["freeze-test"]);
  }

  // Frame 13 (exact endFrame): MUST stop and MUST NOT write.
  const stopTick = scheduler.tick(13, {
    writeMemory: (address, value) => writes.push({ frame: 13, address, value }),
  });
  assert.deepEqual(stopTick.stopped, ["freeze-test"]);
  assert.deepEqual(stopTick.ticked, []);
  assert.equal(scheduler.getSnapshot(13).active.length, 0);
  assert.deepEqual(writes, [
    { frame: 10, address: 0xc000, value: 99 },
    { frame: 11, address: 0xc000, value: 99 },
    { frame: 12, address: 0xc000, value: 99 },
  ]);

  // Cooldown covers frames [13, 18): rejected on 14 and 17.
  const cd14 = scheduler.enqueue("freeze-test", 14);
  assert.deepEqual(cd14, {
    ok: false,
    effectId: "freeze-test",
    reason: "on_cooldown",
    cooldownRemainingFrames: 4,
  });
  const cd17 = scheduler.enqueue("freeze-test", 17);
  assert.deepEqual(cd17, {
    ok: false,
    effectId: "freeze-test",
    reason: "on_cooldown",
    cooldownRemainingFrames: 1,
  });

  // Does not run afterward while idle.
  const postTick = scheduler.tick(17, {
    writeMemory: (address, value) => writes.push({ frame: 17, address, value }),
  });
  assert.equal(writes.length, 3);
  assert.deepEqual(postTick.ticked, []);

  // Frame 18: cooldown expired, can enqueue and activate again.
  assert.equal(scheduler.enqueue("freeze-test", 18).ok, true);
  const reactivate = scheduler.tick(18, {
    writeMemory: (address, value) => writes.push({ frame: 18, address, value }),
  });
  assert.deepEqual(reactivate.started, ["freeze-test"]);
  assert.equal(writes.length, 4);
});

test("scheduler enforces guards (fail-closed) and does not start cooldown when guard rejects", () => {
  const pack = parseEffectPackYaml(TETRIS_PACK_YAML);
  const scheduler = new EffectScheduler({
    pack,
    romSha256: pack.romSha256,
    rng: createSeededRng(7),
  });

  // Missing stateFlag provider must reject.
  assert.equal(scheduler.enqueue("random-blocks", 0).ok, true);
  const missingFlagTick = scheduler.tick(1, {});
  assert.deepEqual(missingFlagTick.started, []);
  assert.equal(missingFlagTick.rejected.length, 1);
  assert.equal(missingFlagTick.rejected[0].reason, "guard_failed");
  assert.equal(scheduler.getSnapshot(1).active.length, 0);
  assert.equal(scheduler.getSnapshot(1).cooldowns.length, 0);

  // activeGameplay = false must reject.
  assert.equal(scheduler.enqueue("random-blocks", 2).ok, true);
  const inactiveTick = scheduler.tick(3, { isStateFlag: () => false });
  assert.deepEqual(inactiveTick.started, []);
  assert.equal(inactiveTick.rejected[0].reason, "guard_failed");

  // Once activeGameplay = true, activates cleanly on next boundary (no cooldown penalty).
  assert.equal(scheduler.enqueue("random-blocks", 4).ok, true);
  const activeTick = scheduler.tick(5, { isStateFlag: () => true });
  assert.deepEqual(activeTick.started, ["random-blocks"]);
  assert.equal(activeTick.spawnedPieces.length, 1);

  // Defence-in-depth: evaluateGuard rejects out-of-allowlist memory addresses at runtime.
  const badGuard = evaluateGuard(
    { type: "memEquals", address: 0x0100, value: 0 },
    { readMemory: () => 0 },
  );
  assert.equal(badGuard.passed, false);
});

test("deterministic RNG yields repeatable, allowlist-only tetromino pieces and respects maxSpawns", () => {
  const pack = parseEffectPackYaml(TETRIS_PACK_YAML);
  const runOnce = (seed: number) => {
    const scheduler = new EffectScheduler({
      pack,
      romSha256: pack.romSha256,
      rng: createSeededRng(seed),
    });
    const pieces: TetrominoPiece[] = [];
    scheduler.enqueue("random-blocks", 0);
    for (let frame = 0; frame <= 305; frame++) {
      scheduler.tick(frame, {
        isStateFlag: () => true,
        onSpawnPiece: (event) => pieces.push(event.piece),
      });
    }
    return pieces;
  };

  const runA = runOnce(1337);
  const runB = runOnce(1337);
  assert.deepEqual(runA, runB);
  assert.equal(runA.length, 10); // maxSpawns: 10 across frames 0..299 every 30f
  for (const piece of runA) {
    assert.ok(
      (TETROMINO_PIECES as readonly string[]).includes(piece),
      `Unexpected piece "${piece}"`,
    );
  }

  // Restricted subset only produces pieces in subset.
  const subsetPack = makePack(VALID_HASH, [
    {
      id: "only-i-and-t",
      label: "Only I & T",
      cooldown: 0,
      cooldownFrames: 0,
      duration: 1,
      durationFrames: 20,
      guard: { type: "always" },
      operation: {
        type: "spawnRandomPiece",
        pieces: ["I", "T"],
        intervalFrames: 2,
        maxSpawns: 8,
      },
    },
  ]);
  const subsetScheduler = new EffectScheduler({
    pack: subsetPack,
    romSha256: VALID_HASH,
    rng: createSeededRng(99),
  });
  const subsetPieces: TetrominoPiece[] = [];
  subsetScheduler.enqueue("only-i-and-t", 0);
  for (let frame = 0; frame <= 20; frame++) {
    subsetScheduler.tick(frame, {
      onSpawnPiece: (e) => subsetPieces.push(e.piece),
    });
  }
  assert.equal(subsetPieces.length, 8);
  assert.ok(subsetPieces.every((p) => p === "I" || p === "T"));

  // Edge cases in pickFromAllowlist.
  assert.equal(pickFromAllowlist(["I", "O", "T"], { next: () => -0.5 }), "I");
  assert.equal(pickFromAllowlist(["I", "O", "T"], { next: () => 1.0 }), "T");
  assert.throws(() => pickFromAllowlist(["I"], { next: () => Number.NaN }));
  assert.throws(() => pickFromAllowlist([], createSeededRng(1)));
});

test("scheduler rejects mismatched ROM hashes, releases inputRemap on expiry, and clears cleanly on reset", () => {
  const pack = makePack(VALID_HASH, [
    {
      id: "invert-lr",
      label: "Invert L/R",
      cooldown: 1,
      cooldownFrames: 4,
      duration: 1,
      durationFrames: 2,
      guard: { type: "always" },
      operation: {
        type: "inputRemap",
        mappings: { left: "right", right: "left" },
      },
    },
    {
      id: "bump-byte",
      label: "Bump Byte",
      cooldown: 1,
      cooldownFrames: 5,
      duration: 0,
      durationFrames: 0,
      guard: { type: "memRange", address: 0xc000, min: 0, max: 250 },
      operation: {
        type: "add8",
        address: 0xc000,
        delta: 10,
        clamp: { min: 0, max: 255 },
      },
    },
  ]);

  // Wrong ROM hash rejected.
  const wrongScheduler = new EffectScheduler({ pack, romSha256: WRONG_HASH });
  assert.equal(wrongScheduler.romMatched, false);
  assert.deepEqual(wrongScheduler.enqueue("invert-lr", 0), {
    ok: false,
    effectId: "invert-lr",
    reason: "rom_mismatch",
  });

  // Matching ROM: inputRemap active only on [1, 3), released at frame 3.
  const mem = new Map<number, number>([[0xc000, 248]]);
  const scheduler = new EffectScheduler({ pack, romSha256: VALID_HASH });
  assert.equal(scheduler.enqueue("invert-lr", 0).ok, true);
  assert.equal(scheduler.enqueue("bump-byte", 0).ok, true);

  const t1 = scheduler.tick(1, {
    readMemory: (addr) => mem.get(addr),
    writeMemory: (addr, val) => {
      mem.set(addr, val);
    },
  });
  assert.deepEqual(t1.started, ["invert-lr", "bump-byte"]);
  assert.deepEqual(t1.stopped, ["bump-byte"]); // instant completed immediately
  assert.equal(mem.get(0xc000), 255); // clamped
  assert.deepEqual(scheduler.getActiveInputRemap(), {
    left: "right",
    right: "left",
  });

  scheduler.tick(2);
  assert.deepEqual(scheduler.getActiveInputRemap(), {
    left: "right",
    right: "left",
  });

  scheduler.tick(3);
  assert.deepEqual(scheduler.getActiveInputRemap(), {});

  // Monotonic frame guard enforced.
  assert.throws(() => scheduler.tick(2), /monotonic/);

  // Clear/reset wipes active, pending, cooldowns, and restarts frame index.
  assert.equal(scheduler.enqueue("invert-lr", 10).ok, true);
  scheduler.tick(10);
  assert.equal(scheduler.getSnapshot(10).active.length, 1);
  scheduler.reset();
  assert.equal(scheduler.getSnapshot().active.length, 0);
  assert.equal(scheduler.getSnapshot().pendingIds.length, 0);
  assert.equal(scheduler.getSnapshot().cooldowns.length, 0);
  assert.deepEqual(scheduler.getActiveInputRemap(), {});
  assert.equal(scheduler.enqueue("invert-lr", 0).ok, true);
  assert.deepEqual(scheduler.tick(0).started, ["invert-lr"]);
});
