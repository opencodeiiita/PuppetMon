# Game Boy (DMG / CGB) Hardware & SameBoy Emulation Architecture

> **Author:** Daksh (`IntellectDaksh`) | **Discord:** `uideas0007`

In plain terms, the Game Boy is a tiny, tightly synchronized computer where the CPU, graphics chip (PPU), sound chip (APU), and cartridge all share a single 16-bit address bus—every pixel drawn and every note played happens on an exact clock schedule rather than asynchronously.

---

## 1. System Bus & 16-Bit Memory Map (`0x0000–0xFFFF`)

The Sharp SM83 addresses a flat **64 KiB (`0x0000–0xFFFF`)** unified memory space for code, RAM, VRAM, and memory-mapped I/O:

| Address Range | Size | Region | Notes |
|---|---|---|---|
| `0x0000–0x3FFF` | 16 KiB | ROM Bank `00` | Fixed cartridge ROM bank (boot ROM overlays `0x0000–0x00FF` on DMG, `0x0000–0x08FF` on CGB until `0xFF50` write). |
| `0x4000–0x7FFF` | 16 KiB | Switchable ROM Bank `01..NN` | Bank selected via MBC register writes. |
| `0x8000–0x9FFF` | 8 KiB | Video RAM (VRAM) | Tile data (`0x8000–0x97FF`) and BG/Window tile maps (`0x9800–0x9FFF`); CGB switches 2 banks via `VBK` (`0xFF4F`). |
| `0xA000–0xBFFF` | 8 KiB | External Cartridge RAM (SRAM) | Battery-backed save RAM or RTC registers (gated by MBC RAM-enable). |
| `0xC000–0xCFFF` | 4 KiB | Work RAM (WRAM Bank `0`) | Fixed internal RAM. |
| `0xD000–0xDFFF` | 4 KiB | Work RAM (WRAM Bank `1..7`) | Fixed bank `1` on DMG; switchable `1–7` on CGB via `SVBK` (`0xFF70`). |
| `0xE000–0xFDFF` | ~7.5 KiB | Echo RAM | Hardware mirror of `0xC000–0xDDFF` (prohibited for normal software use). |
| `0xFE00–0xFE9F` | 160 B | OAM (Object Attribute Memory) | 40 sprite entries × 4 bytes (`Y`, `X`, `Tile`, `Flags`). |
| `0xFEA0–0xFEFF` | 96 B | Unusable / Prohibited | Reads/writes behave according to OAM corruption quirks on DMG. |
| `0xFF00–0xFF7F` | 128 B | Memory-Mapped I/O Registers | Joypad (`0xFF00`), Serial, Timer (`DIV/TIMA`), Audio (`NR10–NR52`), PPU (`LCDC/STAT/LY`), DMA. |
| `0xFF80–0xFFFE` | 127 B | High RAM (HRAM) | Fast internal zero-page RAM accessible even during OAM DMA transfers. |
| `0xFFFF` | 1 B | Interrupt Enable (`IE`) | Bitmask enabling `VBlank`, `STAT`, `Timer`, `Serial`, `Joypad` interrupts. |

### Memory Bank Controllers (MBC1 / MBC3 / MBC5)
Because `0x0000–0x7FFF` only exposes 32 KiB directly, cartridges intercept **writes** to ROM addresses (`0x0000–0x7FFF`) as register updates rather than memory mutations:
- **MBC1:** `0x0000–0x1FFF` (`0x0A` low nibble) enables/disables SRAM; `0x2000–0x3FFF` selects the lower 5 bits of ROM bank (auto-bumping `0 -> 1`); `0x4000–0x5FFF` sets the 2-bit upper ROM/RAM bank; `0x6000–0x7FFF` toggles ROM/RAM banking mode. Supports up to 2 MiB ROM / 32 KiB RAM.
- **MBC3:** Adds a **Real-Time Clock (RTC)** mapped into `0xA000–0xBFFF` when `0x4000–0x5FFF` selects `0x08–0x0C`, latched via `0x00 -> 0x01` writes to `0x6000–0x7FFF`. Supports 7-bit ROM bank selection (`1–127`).
- **MBC5:** Supports up to **8 MiB ROM** (9-bit bank number: low 8 bits at `0x2000–0x2FFF`, 9th bit at `0x3000–0x3FFF`, allowing bank `0` at `0x4000`) and 128 KiB RAM, plus rumble motor control via RAM bank bit 3.

### SameBoy Bus Routing (`GB_read_memory` / `GB_write_memory`)
In SameBoy's `Core/memory.c`, every CPU/DMA bus access routes through `GB_read_memory(gb, addr)` and `GB_write_memory(gb, addr, value)` using the upper nibble / region table (`read_map` / `write_map` + PPU mode guards):
- **VRAM (`0x8000–0x9FFF`)** and **OAM (`0xFE00–0xFE9F`)** enforce PPU access locks: reads return `0xFF` and writes are ignored when the PPU owns them (`Mode 3` for VRAM, `Mode 2`/`Mode 3` for OAM).
- **OAM DMA (`0xFF46`)** copies 160 bytes in 160 M-cycles (`640` T-cycles); during DMA on DMG, CPU bus accesses outside HRAM (`0xFF80–0xFFFE`) are blocked/conflicted.
- Cartridge writes dispatch to the active MBC handler (`mbc_write`) which updates `mbc_rom_bank` / `mbc_ram_bank` pointers without copying memory.

---

## 2. Sharp SM83 CPU & Cycle-Accurate Timing

The SM83 is a hybrid 8-bit/16-bit core (closer to Intel 8080/Z80 without Z80 shadow registers or `IX/IY`):
- **Registers:** Four 16-bit pairs `AF` (Accumulator + Flags `Z N H C`), `BC`, `DE`, `HL`, plus `SP` (Stack Pointer) and `PC` (Program Counter).
- **T-Cycles vs. M-Cycles:** Master oscillator runs at **`4.194304 MHz`** (4,194,304 **T-cycles/sec**; `8.388608 MHz` in CGB double-speed mode). Every bus cycle / **M-cycle** takes **4 T-cycles** (`1.048576 MHz`). Accurate emulators like SameBoy step the PPU, APU, and Timer **inside every M-cycle** (at 4 T-cycle granularity) rather than once per instruction, ensuring mid-instruction `STAT`/`LY`/`TIMA` reads match real hardware.

### Interrupts (`IME`, `IE`, `IF`) & Vectoring
1. Hardware peripherals set bits in **`IF` (`0xFF0F`)** when events occur.
2. **`IE` (`0xFFFF`)** masks which sources are enabled:
   - Bit 0: `VBlank` (`0x0040`)
   - Bit 1: `LCD STAT` (`0x0048`)
   - Bit 2: `Timer` (`0x0050`)
   - Bit 3: `Serial` (`0x0058`)
   - Bit 4: `Joypad` (`0x0060`)
3. If **`IME`** (Interrupt Master Enable, toggled by `EI`/`DI`/`RETI`) is set and `(IE & IF) != 0`, the CPU executes a **5 M-cycle** interrupt dispatch: clears the highest-priority `IF` bit, clears `IME`, pushes `PC` onto `SP`, and jumps to the vector (`0x0040–0x0060`). (`EI` takes effect one instruction later.)

---

## 3. PPU (Pixel Processing Unit) Pipeline

The LCD outputs **160×144** pixels at `~59.7275 Hz`. Each frame consists of **154 scanlines** (`LY` = `0–153`), each taking **456 T-cycles** (`114` M-cycles; `70,224` T-cycles/frame):

- **Visible Scanlines (`LY = 0–143`):**
  1. **Mode 2 — OAM Scan (`80` T-cycles):** Scans 40 OAM entries and selects up to **10 sprites** whose Y range intersects `LY`. OAM is locked to CPU.
  2. **Mode 3 — Pixel Transfer / Drawing (`172–289` T-cycles):** Fetches Background, Window, and Sprite tile slivers into dual **8-pixel/16-pixel FIFOs**, resolves priority (`BG-to-OAM` / `LCDC` flags + palette), and shifts pixels to the LCD. VRAM and OAM are locked.
  3. **Mode 0 — HBlank (`87–204` T-cycles):** Remainder of the 456 T-cycles; VRAM and OAM are unlocked, and CGB HDMA can transfer 16 bytes per HBlank.
- **Vertical Blank (`LY = 144–153`):**
  4. **Mode 1 — VBlank (`4,560` T-cycles / 10 lines):** Triggers the `VBlank` interrupt (`0x0040`) at `LY = 144`; VRAM and OAM stay unlocked for safe tile/OAM updates.

Tiles are **8×8 pixels at 2 bits-per-pixel** (`16` bytes/tile, bitplanes interleaved per row). Background and Window reference `32×32` tile maps (`0x9800` or `0x9C00`), scrolled by `SCX/SCY` (`0xFF42–0xFF43`) or positioned via `WX/WY` (`0xFF4A–0xFF4B`).

---

## 4. APU (Audio Processing Unit) & Joypad I/O

### APU (4 Channels + Frame Sequencer)
The APU mixes 4 hardware channels into stereo `SO1`/`SO2` outputs (`NR50–NR52` at `0xFF24–0xFF26`):
- **Channel 1 & 2 (Pulse):** Square waves with configurable duty cycle (`12.5%`, `25%`, `50%`, `75%`) and volume envelope; Channel 1 adds a hardware frequency sweep unit.
- **Channel 3 (Wave):** Plays 32 4-bit PCM samples from Wave RAM (`0xFF30–0xFF3F`).
- **Channel 4 (Noise):** Uses a 15-bit (or 7-bit) **LFSR** (Linear Feedback Shift Register) for percussion/effects.
- **Frame Sequencer:** Clocked at **512 Hz** (from `DIV` bit 4 falling edge) to step Length Counters (256 Hz), Sweep (128 Hz), and Volume Envelopes (64 Hz).

### Joypad Matrix Polling (`0xFF00` / `P1`)
The 8 buttons are wired in a **2×4 active-low matrix** on `P1/JOYP` (`0xFF00`):
- Writing **`0` to Bit 4** selects **D-Pad** (`Right, Left, Up, Down` on bits `0–3`).
- Writing **`0` to Bit 5** selects **Action Buttons** (`A, B, Select, Start` on bits `0–3`).
- Bits `0–3` are **active-low** (`0` = pressed, `1` = released); transitioning high-to-low on any selected line raises the `Joypad` interrupt (`IF` bit 4).
