# Game Boy (DMG/CGB) & SameBoy Notes

Notes from digging into the pinned SameBoy codebase to understand how the Game Boy hardware is laid out and how the emulator models it, without modifying any upstream files.

## 1. System Bus & Memory Map (0x0000 - 0xFFFF)

The SM83 CPU uses a 16-bit address bus, which gives it 64 KiB of addressable space total (0x0000 to 0xFFFF). Instead of separate buses for video, saves, or controllers, everything is mapped straight into this one range.

Simple way to picture it: one long street where every piece of hardware has fixed house numbers.
- `0x0000 - 0x3FFF` (ROM Bank 00): Fixed 16 KiB window mapped to the first bank of the cartridge. Holds interrupt vectors and core game code.
- `0x4000 - 0x7FFF` (Switchable ROM Bank): Another 16 KiB window that the cartridge can swap to show different banks of a bigger game.
- `0x8000 - 0x9FFF` (VRAM): 8 KiB for tile graphics (`0x8000-0x97FF`) and tile maps (`0x9800-0x9FFF`). On CGB there are 2 switchable banks.
- `0xA000 - 0xBFFF` (External SRAM): Optional cartridge RAM (usually battery-backed for saves), also bank-switched if the game has more than 8 KiB.
- `0xC000 - 0xDFFF` (WRAM): 8 KiB internal work RAM for game variables and state (`0xD000-0xDFFF` is switchable on CGB).
- `0xE000 - 0xFDFF` (Echo RAM): A hardware mirror of `0xC000-0xDDFF` from how address decoding is wired. Games shouldn't rely on it.
- `0xFE00 - 0xFE9F` (OAM): Sprite memory—40 entries, 4 bytes each (Y, X, tile index, flags).
- `0xFEA0 - 0xFEFF`: Unusable/restricted gap.
- `0xFF00 - 0xFF7F` (I/O Registers): Control registers for the joypad, timer, serial port, APU, and PPU.
- `0xFF80 - 0xFFFE` (HRAM): 127 bytes of fast internal RAM. Main perk is the CPU can still use it during OAM DMA transfers.
- `0xFFFF` (IE Register): Interrupt Enable bitmask.

### Bank Switching (MBC1, MBC3, MBC5)
Because 32 KiB isn't enough for most games, cartridges include a Memory Bank Controller (MBC) chip. Since ROM can't be overwritten, writing to `0x0000-0x7FFF` is intercepted by the MBC and treated as a command to switch banks or enable RAM.

- **MBC1:** The common early chip (up to 2 MiB ROM / 32 KiB RAM). Writing `0x0A` in the low nibble to `0x0000-0x1FFF` enables RAM. `0x2000-0x3FFF` picks the lower 5 bits of the ROM bank (0 maps to 1). `0x4000-0x5FFF` sets the upper 2 bits or the RAM bank depending on the mode bit at `0x6000-0x7FFF`.
- **MBC3:** Adds a Real-Time Clock (used in games like Pokemon Gold/Silver). Writing `0x00-0x03` to `0x4000-0x5FFF` picks an SRAM bank; writing `0x08-0x0C` maps RTC registers into `0xA000-0xBFFF`.
- **MBC5:** Supports up to 8 MiB ROM (9-bit bank number split across `0x2000-0x2FFF` and `0x3000-0x3FFF`) and 128 KiB RAM. Unlike MBC1, bank 0 can actually be mapped into the switchable window.

### SameBoy Read/Write Routing
In SameBoy, memory access goes through `GB_read_memory` and `GB_write_memory`. Rather than one giant `if/else` chain, it dispatches on the upper nibble (`addr >> 12`) using `read_map` / `write_map` function-pointer tables. That keeps things fast and isolates quirks like PPU VRAM/OAM locks, OAM DMA conflicts, and I/O side effects.

## 2. Sharp SM83 CPU & Timing

The Game Boy uses the Sharp SM83, an 8-bit CPU somewhere between an Intel 8080 and a Zilog Z80. It runs at 4.194304 MHz on DMG (and can double to 8.388608 MHz on CGB).

### Registers
Think of registers as tiny, instant-access slots right inside the CPU so it doesn't have to keep running out to RAM for basic math:
- 8-bit registers: `A` (accumulator), `F` (flags), `B`, `C`, `D`, `E`, `H`, `L`
- 16-bit pairs: `AF`, `BC`, `DE`, `HL`
  - Only the top 4 bits of `F` are used: `Z` (Zero, bit 7), `N` (Subtract, bit 6), `H` (Half-Carry, bit 5), `C` (Carry, bit 4). The bottom 4 bits are always 0.
- `SP` (Stack Pointer): Tracks the top of the call stack (grows downward).
- `PC` (Program Counter): Points to the next byte/instruction the CPU will fetch.

### Interrupts (IME, IE, IF) & Vectoring
There are 5 hardware interrupts, checked in fixed priority order:
1. VBlank -> `0x0040` (bit 0)
2. LCD STAT -> `0x0048` (bit 1)
3. Timer -> `0x0050` (bit 2)
4. Serial -> `0x0058` (bit 3)
5. Joypad -> `0x0060` (bit 4)

Three flags control whether an interrupt actually fires:
- `IF` (`0xFF0F`): Hardware sets a bit here when an event happens.
- `IE` (`0xFFFF`): Software picks which interrupts it cares about.
- `IME`: Master on/off switch inside the CPU, controlled by `EI`, `DI`, and `RETI` (a classic quirk is that `EI` waits until *after* the next instruction to turn interrupts on).

If `IME` is enabled and `(IE & IF) != 0`, the CPU spends 5 M-cycles clearing `IME`, clearing the highest-priority pending bit in `IF`, pushing `PC` to the stack, and jumping to that interrupt's vector address.

### T-Cycles vs. M-Cycles
- **T-cycle:** One tick of the 4.194304 MHz master clock.
- **M-cycle:** 4 T-cycles (1.048576 MHz). Every opcode fetch and memory read/write takes 1 M-cycle.

Instead of executing a full instruction all at once and updating everything afterward, SameBoy advances the PPU, APU, timer, and DMA in lockstep with each M-cycle/T-cycle step. That's what keeps mid-instruction hardware quirks (like raster effects and timing-sensitive games) accurate.

## 3. PPU (Pixel Processing Unit) Pipeline

The Game Boy LCD is 160x144 pixels (~59.73 Hz). Rather than rendering a whole frame at once, the PPU draws one horizontal scanline at a time across 154 lines (`LY` 0 to 153), with each scanline taking 456 T-cycles (114 M-cycles).

### Scanline Modes
Think of it like an old CRT beam sweeping across the screen row by row:
- **Mode 2 — OAM Scan (80 T-cycles, `LY` 0-143):** Scans OAM (`0xFE00-0xFE9F`) to find up to 10 sprites that overlap the current scanline. OAM is locked from CPU access during this window.
- **Mode 3 — Drawing (172-289 T-cycles, `LY` 0-143):** Fetches tile data and pushes pixels out to the LCD. Both VRAM and OAM are locked from the CPU here.
- **Mode 0 — HBlank (87-204 T-cycles, `LY` 0-143):** Fills the rest of the 456 T-cycles after the line finishes drawing. CPU has full access to VRAM and OAM again.
- **Mode 1 — VBlank (10 scanlines x 456 T-cycles, `LY` 144-153):** The vertical blanking gap at the bottom of the screen. Entering `LY` 144 triggers the VBlank interrupt, which is when games normally upload new tiles and sprites.

### Tiles, Maps, Priority & Pixel FIFOs
- **Tiles (2bpp):** Graphics are stored as 8x8 pixel tiles, taking 16 bytes each (2 bytes per row). Pairing the same bit from both bytes gives a 2-bit color index (`0-3`).
- **Tile Maps:** Two 32x32 maps (`0x9800-0x9BFF` and `0x9C00-0x9FFF`) hold tile indices for the scrolling **Background** (`SCX`/`SCY`) and the **Window** overlay (`WX`/`WY`).
- **Pixel FIFOs & Priority:** During Mode 3, pixel fetchers fill two FIFOs—one for Background/Window and one for Sprites—and the mixer outputs one pixel per T-cycle. Color `0` on a sprite is always transparent; otherwise the sprite attribute bit 7 (plus CGB BG-to-OAM priority rules) decides whether the sprite or background pixel wins. That final color index goes through the palette (`BGP`/`OBP0`/`OBP1` on DMG, or RGB555 palettes on CGB) to SameBoy's framebuffer.

## 4. APU (Audio Processing Unit) & Joypad I/O

### APU (4 Sound Channels + Frame Sequencer)
The Game Boy's sound hardware is basically a tiny 4-channel synth:
- **Channel 1 (Pulse with Sweep):** Square wave with selectable duty cycle (12.5%, 25%, 50%, 75%), volume envelope, and frequency sweep (good for laser/jump sounds).
- **Channel 2 (Pulse):** Same square wave and envelope as Channel 1, just without the sweep unit.
- **Channel 3 (Wave):** Plays 32 custom 4-bit samples stored in Wave RAM (`0xFF30-0xFF3F`). Often used for basslines or simple sampled sounds.
- **Channel 4 (Noise):** Uses a Linear Feedback Shift Register (LFSR) to generate pseudo-random noise for drums, explosions, and hits.

All of these are driven by a **frame sequencer** running at 512 Hz (clocked off the CPU's `DIV` timer) across an 8-step cycle:
- Steps 0, 2, 4, 6 -> Length counter (256 Hz)
- Steps 2, 6 -> Frequency sweep (128 Hz)
- Step 7 -> Volume envelope (64 Hz)

### Joypad Matrix Polling (`0xFF00` / `P1` / `JOYP`)
To avoid using 8 separate wires, the 8 buttons are wired into a 2x4 **active-low** matrix behind `0xFF00`:
- Bit 5 = `0` selects the action buttons (`Start`, `Select`, `B`, `A` on bits 3-0).
- Bit 4 = `0` selects the D-pad (`Down`, `Up`, `Left`, `Right` on bits 3-0).
- **Active-low** means `0` = button pressed and `1` = released.

When any selected button goes from `1` to `0`, the hardware raises the Joypad interrupt (bit 4 in `IF`).
