export function computeHeaderChecksum(rom) {
  let checksum = 0;
  for (let i = 0x134; i <= 0x14c; i++) {
    checksum = (checksum - rom[i] - 1) & 0xff;
  }
  rom[0x14d] = checksum;
  return rom;
}

// Original ROM-only cartridge. No game or boot ROM files are required.
// The joypad's eight bits drive SCX, so the marker at x=144 moves by
// a different number of pixels for each physical Game Boy button.
export function testCartridge({
  name = "Summit.gb",
  cgbFlag = 0x00,
} = {}) {
  const rom = Buffer.alloc(32768);
  rom.set([0xc3, 0x50, 0x01], 0x100); // JP $0150
  rom[0x143] = cgbFlag;
  computeHeaderChecksum(rom);
  rom.set(
    [
      0xf3, // DI
      0xf0,
      0x44,
      0xfe,
      144,
      0x38,
      0xfa, // wait for VBlank
      0xaf,
      0xe0,
      0x40, // LCD off
      0x21,
      0,
      0x20,
      0x11,
      0,
      0x80,
      0x01,
      0,
      0x1c, // HL=ROM, DE=VRAM, BC=length
      0x2a,
      0x12,
      0x13,
      0x0b,
      0x78,
      0xb1,
      0x20,
      0xf8, // copy tiles and map
      0x3e,
      0xe4,
      0xe0,
      0x47,
      0x3e,
      0x91,
      0xe0,
      0x40, // palette, LCD on
      0x3e,
      0x20,
      0xe0,
      0,
      0xf0,
      0,
      0xf0,
      0,
      0x2f,
      0xe6,
      15,
      0x47, // directions
      0x3e,
      0x10,
      0xe0,
      0,
      0xf0,
      0,
      0xf0,
      0,
      0x2f,
      0xe6,
      15,
      0xcb,
      0x37,
      0xb0, // buttons
      0xe0,
      0x43,
      0x18,
      0xe2, // SCX = mask, repeat
    ],
    0x150,
  );

  // Draw a four-shade mountain scene using a small set of repeated tiles.
  const tiles = new Map();
  function tile(rows) {
    const key = rows.join("");
    if (!tiles.has(key)) {
      const index = tiles.size;
      if (index >= 256) throw new Error("Tile limit exceeded");
      tiles.set(key, index);
      rows.forEach((row, y) => {
        for (const c of row) {
          for (let bit = 0; bit < 2; bit++) {
            const offset = 0x2000 + index * 16 + y * 2 + bit;
            rom[offset] = (rom[offset] << 1) | ((Number(c) >> bit) & 1);
          }
        }
      });
    }
    return tiles.get(key);
  }
  const blank = tile(Array(8).fill("00000000"));
  const marker = tile(Array(8).fill("30000000"));
  const star = tile([
    "00000000",
    "00010000",
    "00121000",
    "01232100",
    "00121000",
    "00010000",
    "00000000",
    "00000000",
  ]);
  const pine = tile([
    "00033000",
    "00333300",
    "00033000",
    "00333300",
    "03333330",
    "00333300",
    "03333330",
    "33333333",
  ]);
  const lake = tile([
    "22222222",
    "22221122",
    "22222222",
    "12222221",
    "22222222",
    "22222222",
    "22111222",
    "22222222",
  ]);
  for (let y = 0; y < 18; y++)
    for (let x = 0; x < 32; x++) {
      let id = blank;
      if (y === 0 && x === 18) id = marker;
      if (y > 0 && y < 7 && (x * 7 + y * 3) % 17 === 1) id = star;
      if (y >= 6 && y < 14) {
        const rows = Array.from({ length: 8 }, (_, j) =>
          Array.from({ length: 8 }, (_, i) => {
            const px = x * 8 + i,
              py = y * 8 + j;
            const rise = py - 52 - Math.abs((px % 96) - 48);
            if (rise < 0) return 0;
            if (rise < 3) return 3;
            if (rise < 12 + (px % 8)) return 0;
            return px % 96 < 48 ? 1 : 2;
          }).join(""),
        );
        id = tile(rows);
      }
      if (y === 13 || (y === 12 && x % 3 === 0)) id = pine;
      if (y === 14) id = tile(Array(8).fill("33333333"));
      if (y >= 15) id = lake;
      rom[0x3800 + y * 32 + x] = id;
    }
  return {
    name,
    mimeType: "application/octet-stream",
    buffer: rom,
  };
}

// Frame-advancing ROM: shifts a dark vertical stripe across the top scanline
// by 1 pixel per VBlank frame (x = 1..99), enabling Pause/Resume/Reset tests.
export function counterCartridge({ name = "Counter.gb", cgbFlag = 0x00 } = {}) {
  const rom = Buffer.alloc(32768);
  rom.set([0xc3, 0x50, 0x01], 0x100); // JP $0150
  rom[0x143] = cgbFlag;
  computeHeaderChecksum(rom);

  const code = [
    0xf3, // DI
    // Wait VBlank before turning LCD off
    0xf0, 0x44, 0xfe, 144, 0x38, 0xfa,
    0xaf, 0xe0, 0x40, // LCD off
    // Tile 0 (blank) at $8000..$800F
    0x21, 0x00, 0x80, 0x06, 0x10, 0xaf, 0x22, 0x05, 0x20, 0xfc,
    // Tile 1 (solid dark) at $8010..$801F
    0x06, 0x10, 0x3e, 0xff, 0x22, 0x05, 0x20, 0xfc,
    // Clear top BG map row $9800..$981F
    0x21, 0x00, 0x98, 0x06, 0x20, 0xaf, 0x22, 0x05, 0x20, 0xfc,
    // Put tile 1 at $9800
    0x3e, 0x01, 0xea, 0x00, 0x98,
    // DMG palette + LCD on
    0x3e, 0xe4, 0xe0, 0x47,
    0x3e, 0x91, 0xe0, 0x40,
    // C = 1
    0x0e, 0x01,
  ];
  const loopOffset = 0x150 + code.length;
  code.push(
    // Wait for active scan (LY < 144)
    0xf0, 0x44, 0xfe, 144, 0x30, 0xfa,
    // Wait for VBlank (LY >= 144)
    0xf0, 0x44, 0xfe, 144, 0x38, 0xfa,
    // SCX = (256 - C) & 0xFF
    0x79, 0x2f, 0x3c, 0xe0, 0x43,
    // C++; if (C >= 100) C = 1
    0x0c, 0x79, 0xfe, 100, 0x38, 0x02, 0x0e, 0x01,
    // JP loopOffset
    0xc3, loopOffset & 0xff, (loopOffset >> 8) & 0xff,
  );
  rom.set(code, 0x150);

  return {
    name,
    mimeType: "application/octet-stream",
    buffer: rom,
  };
}

// Battery-backed MBC1+RAM+BATTERY cartridge with 8 KiB SRAM ($A000..$BFFF).
// Fresh boot sets magic 0x42 at $A001 and counter C=5 at $A000 (marker at x=5).
// Pressing Button A (Z) increments C by 10 (wrapping < 90), saves to $A000, and
// shifts SCX so reload restores the persisted pixel position.
export function batteryCartridge({
  name = "BatteryCounter.gb",
  cgbFlag = 0x00,
} = {}) {
  const rom = Buffer.alloc(32768);
  rom.set([0xc3, 0x50, 0x01], 0x100); // JP $0150
  rom[0x143] = cgbFlag;
  rom[0x147] = 0x03; // MBC1 + RAM + BATTERY
  rom[0x148] = 0x00; // 32 KiB ROM
  rom[0x149] = 0x02; // 8 KiB SRAM
  computeHeaderChecksum(rom);

  const code = [
    0xf3, // DI
    0xf0, 0x44, 0xfe, 144, 0x38, 0xfa, // wait VBlank
    0xaf, 0xe0, 0x40, // LCD off
    0x21, 0x00, 0x80, 0x06, 0x10, 0xaf, 0x22, 0x05, 0x20, 0xfc, // Tile 0 blank
    0x06, 0x10, 0x3e, 0xff, 0x22, 0x05, 0x20, 0xfc, // Tile 1 dark
    0x21, 0x00, 0x98, 0x06, 0x20, 0xaf, 0x22, 0x05, 0x20, 0xfc, // Clear row
    0x3e, 0x01, 0xea, 0x00, 0x98, // Tile 1 at $9800
    // Enable external SRAM: [0x0000] = 0x0A
    0x3e, 0x0a, 0xea, 0x00, 0x00,
    // If [$A001] == 0x42, use saved [$A000]; else init [$A001]=0x42, [$A000]=5
    0xfa, 0x01, 0xa0, 0xfe, 0x42, 0x28, 0x0a,
    0x3e, 0x42, 0xea, 0x01, 0xa0,
    0x3e, 0x05, 0xea, 0x00, 0xa0,
    // C = [$A000]; SCX = (256 - C) & 0xFF
    0xfa, 0x00, 0xa0, 0x4f, 0x2f, 0x3c, 0xe0, 0x43,
    // Palette + LCD on + D=0
    0x3e, 0xe4, 0xe0, 0x47,
    0x3e, 0x91, 0xe0, 0x40,
    0x16, 0x00,
  ];
  const loopOffset = 0x150 + code.length;
  code.push(
    0xf0, 0x44, 0xfe, 144, 0x30, 0xfa, // wait active scan
    0xf0, 0x44, 0xfe, 144, 0x38, 0xfa, // wait VBlank
    // Read Button A (bit 0 when P14=0x10)
    0x3e, 0x10, 0xe0, 0x00, 0xf0, 0x00, 0xf0, 0x00, 0x2f, 0xe6, 0x01, 0x47,
    0xba, 0x28, 0x15, // cp d; jr z, no_edge (+21)
    0x50, // ld d, b
    0xb7, 0x28, 0x11, // or a; jr z, no_edge (+17)
    0x79, 0xc6, 0x0a, 0xfe, 0x5a, 0x38, 0x02, 0x3e, 0x05, // A = C + 10 (wrap < 90)
    0x4f, 0xea, 0x00, 0xa0, 0x2f, 0x3c, 0xe0, 0x43, // save to SRAM + SCX
    0x50, // no_edge: ld d, b
    0xc3, loopOffset & 0xff, (loopOffset >> 8) & 0xff,
  );
  rom.set(code, 0x150);

  return {
    name,
    mimeType: "application/octet-stream",
    buffer: rom,
  };
}

// Synthetic, copyright-free Tetris-style sample cartridge (32 KiB ROM-only).
// Draws a minimal 10-column well outline and placeholder block cluster so
// effect-pack matching and scheduler UI flows run without any retail ROM.
export function tetrisSampleCartridge({
  name = "TetrisSample.gb",
  cgbFlag = 0x00,
} = {}) {
  const rom = Buffer.alloc(32768);
  rom.set([0xc3, 0x50, 0x01], 0x100); // JP $0150
  rom[0x143] = cgbFlag;
  const title = "TETRIS-DEMO";
  for (let i = 0; i < title.length; i++) rom[0x134 + i] = title.charCodeAt(i);
  computeHeaderChecksum(rom);

  const code = [
    0xf3, // DI
    0xf0, 0x44, 0xfe, 144, 0x38, 0xfa, // wait VBlank
    0xaf, 0xe0, 0x40, // LCD off
    // Tile 0 (blank) at $8000..$800F
    0x21, 0x00, 0x80, 0x06, 0x10, 0xaf, 0x22, 0x05, 0x20, 0xfb,
    // Tile 1 (border block) at $8010..$801F
    0x06, 0x10, 0x3e, 0xff, 0x22, 0x05, 0x20, 0xfa,
    // Tile 2 (inner checker block) at $8020..$802F
    0x06, 0x08, 0x3e, 0xaa, 0x22, 0x3e, 0x55, 0x22, 0x05, 0x20, 0xf7,
    // Clear BG tilemap $9800..$9BFF (1024 bytes)
    0x21, 0x00, 0x98, 0x01, 0x00, 0x04,
    0xaf, 0x22, 0x0b, 0x78, 0xb1, 0x20, 0xf9,
    // Draw left/right well walls at cols 4 and 15 across rows 0..17
    0x06, 18, 0x21, 0x04, 0x98,
    0x3e, 0x01, 0x77, // [HL] = 1
    0x11, 0x0b, 0x00, 0x19, // HL += 11
    0x3e, 0x01, 0x77, // [HL] = 1
    0x11, 0x15, 0x00, 0x19, // HL += 21 (next row col 4)
    0x05, 0x20, 0xef,
    // Place a decorative sample piece cluster inside the well
    0x3e, 0x02,
    0xea, 0x09, 0x99,
    0xea, 0x0a, 0x99,
    0xea, 0x29, 0x99,
    0xea, 0x2a, 0x99,
    // Palette + LCD on
    0x3e, 0xe4, 0xe0, 0x47,
    0x3e, 0x91, 0xe0, 0x40,
    // Loop forever waiting for VBlank
    0xf0, 0x44, 0xfe, 144, 0x38, 0xfa,
    0x18, 0xf8,
  ];
  rom.set(code, 0x150);

  return {
    name,
    mimeType: "application/octet-stream",
    buffer: rom,
  };
}
