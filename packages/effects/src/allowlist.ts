export interface MemoryRange {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

/**
 * Approved Game Boy memory ranges that effect packs may read (guards) or write (operations).
 *
 * Only Work RAM (WRAM) and High RAM (HRAM) are permitted:
 * - WRAM Bank 0: 0xC000–0xCFFF (fixed 4 KiB)
 * - WRAM Bank X: 0xD000–0xDFFF (bank 1 on DMG, banks 1–7 on CGB)
 * - HRAM:        0xFF80–0xFFFE (127-byte High RAM)
 *
 * ROM/MBC (0x0000–0x7FFF), VRAM (0x8000–0x9FFF), External SRAM (0xA000–0xBFFF),
 * Echo RAM (0xE000–0xFDFF), OAM (0xFE00–0xFE9F), Unusable (0xFEA0–0xFEFF),
 * MMIO/I/O registers (0xFF00–0xFF7F), and IE (0xFFFF) are strictly disallowed.
 */
export const ALLOWED_MEMORY_RANGES: readonly MemoryRange[] = [
  { name: "WRAM Bank 0", start: 0xc000, end: 0xcfff },
  { name: "WRAM Bank X", start: 0xd000, end: 0xdfff },
  { name: "HRAM", start: 0xff80, end: 0xfffe },
] as const;

export const WRAM_BANKX_START = 0xd000;
export const WRAM_BANKX_END = 0xdfff;

export const ALLOWED_HARDWARE_TARGETS = ["dmg", "cgb", "any"] as const;
export type HardwareTarget = (typeof ALLOWED_HARDWARE_TARGETS)[number];

export const ALLOWED_OPERATIONS = [
  "write8",
  "add8",
  "bit8",
  "freeze8",
  "inputRemap",
  "spawnRandomPiece",
] as const;
export type AllowedOperationType = (typeof ALLOWED_OPERATIONS)[number];

export const TETROMINO_PIECES = ["I", "O", "T", "S", "Z", "J", "L"] as const;
export type TetrominoPiece = (typeof TETROMINO_PIECES)[number];

export const ALLOWED_GAME_STATES = ["activeGameplay"] as const;
export type AllowedGameState = (typeof ALLOWED_GAME_STATES)[number];

export const ALLOWED_GUARD_TYPES = [
  "always",
  "stateFlag",
  "memEquals",
  "memNotEquals",
  "memRange",
  "all",
] as const;
export type AllowedGuardType = (typeof ALLOWED_GUARD_TYPES)[number];

export const GAMEBOY_BUTTONS = [
  "up",
  "down",
  "left",
  "right",
  "a",
  "b",
  "start",
  "select",
] as const;
export type GameBoyButton = (typeof GAMEBOY_BUTTONS)[number];

export function formatHexAddress(address: number): string {
  if (!Number.isInteger(address) || address < 0) {
    return String(address);
  }
  return `0x${address.toString(16).toUpperCase().padStart(4, "0")}`;
}

export function isAllowedMemoryAddress(address: number): boolean {
  if (!Number.isInteger(address) || address < 0 || address > 0xffff) {
    return false;
  }
  return ALLOWED_MEMORY_RANGES.some(
    (range) => address >= range.start && address <= range.end,
  );
}

export function isWramBankXAddress(address: number): boolean {
  return (
    Number.isInteger(address) &&
    address >= WRAM_BANKX_START &&
    address <= WRAM_BANKX_END
  );
}

export function describeMemoryRegion(address: number): string {
  if (!Number.isInteger(address) || address < 0 || address > 0xffff) {
    return "out-of-bounds address space";
  }
  if (address <= 0x7fff) return "ROM / MBC control (0x0000-0x7FFF)";
  if (address <= 0x9fff) return "VRAM (0x8000-0x9FFF)";
  if (address <= 0xbfff) return "External Cartridge SRAM (0xA000-0xBFFF)";
  if (address <= 0xcfff) return "WRAM Bank 0 (0xC000-0xCFFF)";
  if (address <= 0xdfff) return "WRAM Bank X (0xD000-0xDFFF)";
  if (address <= 0xfdff) return "Echo RAM (0xE000-0xFDFF)";
  if (address <= 0xfe9f) return "OAM (0xFE00-0xFE9F)";
  if (address <= 0xfeff) return "Unusable memory (0xFEA0-0xFEFF)";
  if (address <= 0xff7f) return "MMIO / Hardware I/O (0xFF00-0xFF7F)";
  if (address <= 0xfffe) return "HRAM (0xFF80-0xFFFE)";
  return "Interrupt Enable register (0xFFFF)";
}

export function validateWramBank(
  address: number,
  wramBank: number | undefined,
  hardware: HardwareTarget,
): string | null {
  if (wramBank === undefined) return null;

  if (!isWramBankXAddress(address)) {
    return `wramBank is only valid for switchable WRAM addresses (0xD000-0xDFFF), not ${formatHexAddress(address)}`;
  }

  if (!Number.isInteger(wramBank) || wramBank < 1 || wramBank > 7) {
    return `wramBank must be an integer between 1 and 7, received ${wramBank}`;
  }

  if (hardware !== "cgb" && wramBank !== 1) {
    return `wramBank ${wramBank} requires hardware: "cgb" (DMG/any only supports bank 1)`;
  }

  return null;
}
