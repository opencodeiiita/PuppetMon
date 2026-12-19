# Game Boy (DMG / CGB) Hardware Architecture & SameBoy Core Breakdown

**Contributor:** `@PVithesh`  
**Pinned Submodule Audited:** `packages/sameboy` (`LIJI32/SameBoy` @ `ea667ad79aa28409f034b1fd6da7304e1844750d`)

> **Scope:** This document maps the Nintendo Game Boy (DMG) and Game Boy Color (CGB) hardware architecture directly onto SameBoy's cycle-accurate C core (`Core/memory.c`, `Core/mbc.c`, `Core/sm83_cpu.c`, `Core/timing.c`, `Core/display.c`, `Core/apu.c`, and `Core/joypad.c`), pairing low-level systems internals with plain-English mental models.

---

## 1. System Bus & Memory Map (`0x0000–0xFFFF`)

The Sharp SM83 exposes a flat **16-bit address bus** (64 KiB addressable space) and an **8-bit data bus**. All memory—cartridge ROM, external battery-backed RAM, internal work RAM, video memory, OAM, and hardware registers—is memory-mapped into this single address space.

### 1.1 Address Space Layout

| Address Range | Size | Region | Hardware & Access Semantics |
| :--- | :---: | :--- | :--- |
| `0x0000–0x3FFF` | 16 KiB | **ROM Bank 0 (ROM0)** | Fixed lower ROM window (switchable in MBC1 advanced mode via `mbc_rom0_bank`). Cartridge header sits at `0x0100–0x014F`. |
| `0x4000–0x7FFF` | 16 KiB | **Switchable ROM Bank (ROMX)** | Dynamically mapped by the cartridge's Memory Bank Controller (MBC). |
| `0x8000–0x9FFF` | 8 KiB | **VRAM** | Tile data (`0x8000–0x97FF`) and two 32×32 tile maps (`0x9800–0x9BFF`, `0x9C00–0x9FFF`). On CGB, two 8 KiB banks selectable via `VBK` (`0xFF4F`); inaccessible to CPU during PPU Mode 3. |
| `0xA000–0xBFFF` | 8 KiB | **External SRAM** | Cartridge-side save RAM (often battery-backed) or RTC registers (MBC3). Must be explicitly enabled via MBC register writes. |
| `0xC000–0xCFFF` | 4 KiB | **WRAM Bank 0** | Fixed internal Work RAM. |
| `0xD000–0xDFFF` | 4 KiB | **WRAM Bank 1–7** | Fixed bank 1 on DMG; switchable banks 1–7 via `SVBK` (`0xFF70`) on CGB (writing 0 selects bank 1). |
| `0xE000–0xFDFF` | 7.5 KiB | **Echo RAM** | Hardware mirror of `0xC000–0xDDFF` due to incomplete address decoding on the motherboard; officially prohibited by Nintendo. |
| `0xFE00–0xFE9F` | 160 B | **OAM (Object Attribute Memory)** | Holds 40 sprite descriptors × 4 bytes each (Y, X, Tile ID, Flags). Locked to CPU during PPU Modes 2 and 3; normally populated via OAM DMA (`0xFF46`). |
| `0xFEA0–0xFEFF` | 96 B | **Unusable / Prohibited Area** | Unmapped gap; triggers hardware-revision-specific OAM corruption behavior on DMG if accessed during certain PPU states. |
| `0xFF00–0xFF7F` | 128 B | **Memory-Mapped I/O Registers** | Control & status registers for Joypad (`0xFF00`), Serial, Timer (`DIV`/`TIMA`/`TMA`/`TAC`), Interrupt Flag `IF` (`0xFF0F`), APU (`0xFF10–0xFF3F`), PPU (`0xFF40–0xFF4B`), and CGB speed/DMA/bank registers. |
| `0xFF80–0xFFFE` | 127 B | **HRAM (High RAM)** | Fast CPU-internal zero-page RAM accessible via short `LDH` instructions; remains accessible during OAM DMA transfers when external buses are occupied. |
| `0xFFFF` | 1 B | **IE (Interrupt Enable)** | Master bitmask enabling/disabling the 5 hardware interrupt lines. |

### 1.2 Memory Bank Controllers (MBC1, MBC3, MBC5)

Because 32 KiB of directly addressable ROM (`0x0000–0x7FFF`) is far too small for games like *Pokémon* (1–2 MiB), cartridges embed a custom **MBC ASIC**. Instead of writing to ROM (which is read-only), writes to `0x0000–0x7FFF` are intercepted by the MBC to switch banks.

In SameBoy (`Core/mbc.c`), cartridge headers (`0x0147`) are decoded into a descriptor table mapping hardware types (`GB_MBC1`, `GB_MBC3`, `GB_MBC5`) along with RAM, battery, RTC, and rumble capabilities, and bank mappings are recomputed in **`GB_update_mbc_mappings(GB_gameboy_t *gb)`**:

* **MBC1 (up to 2 MiB ROM / 32 KiB RAM):**
  * `0x0000–0x1FFF`: RAM enable (`0x0A` in lower nibble enables SRAM).
  * `0x2000–0x3FFF`: 5-bit lower ROM bank (`gb->mbc1.bank_low`). Selecting `0` is hardware-translated to bank `1` (so banks `0x00`, `0x20`, `0x40`, `0x60` cannot be mapped into `0x4000–0x7FFF` directly).
  * `0x4000–0x5FFF`: 2-bit upper register (`gb->mbc1.bank_high`), either selecting RAM banks `0–3` or upper ROM bits `5–6`.
  * `0x6000–0x7FFF`: Banking mode (`gb->mbc1.mode`). Mode `0` keeps `0x0000–0x3FFF` pinned to bank 0; Mode `1` shifts `bank_high << 5` into `gb->mbc_rom0_bank` and sets `gb->mbc_ram_bank = gb->mbc1.bank_high`. SameBoy also models multi-cart `GB_MBC1M_WIRING` (4-bit lower bank + `bank_high << 4`).
* **MBC3 (up to 2 MiB ROM / 32 KiB RAM + Real-Time Clock):**
  * Uses a clean 7-bit ROM bank register (`gb->mbc3.rom_bank`, with bank `0` mapped to `1`) and avoids MBC1's split-register quirks.
  * Writing `0x00–0x03` to `0x4000–0x5FFF` selects SRAM banks (`gb->mbc3.ram_bank`), while `0x08–0x0C` maps latched **RTC registers** (seconds, minutes, hours, day counter) into `0xA000–0xBFFF`. Writing `0x00` then `0x01` to `0x6000–0x7FFF` latches current clock time.
* **MBC5 (up to 8 MiB ROM / 128 KiB RAM + Rumble):**
  * Splits a 9-bit ROM bank index across `0x2000–0x2FFF` (low 8 bits) and `0x3000–0x3FFF` (bit 8), allowing **up to 512 banks**—and uniquely permits **bank `0`** to be mapped into `0x4000–0x7FFF`.
  * `0x4000–0x5FFF` selects 4-bit RAM banks (`0x00–0x0F`); on rumble cartridges, bit 3 drives the rumble motor.

### 1.3 How SameBoy Routes Reads & Writes (`Core/memory.c`)

Rather than a giant switch statement on every address, SameBoy dispatches memory accesses by high-nibble regions via function-pointer tables (`read_function_t` / `write_function_t`) inside **`GB_read_memory(GB_gameboy_t *gb, uint16_t addr)`** and **`GB_write_memory(GB_gameboy_t *gb, uint16_t addr, uint8_t value)`**:

1. **Bus & DMA Arbiters:** During active OAM DMA (`0xFF46`), SameBoy steps `gb->oam[gb->dma_current_dest++] = GB_read_memory(gb, gb->dma_current_src)` (wrapping Echo RAM sources via `& ~0x2000` where required) while enforcing bus conflicts on CPU reads outside HRAM. On CGB, GDMA/HDMA transfers read via `gb->hdma_current_src` into VRAM.
2. **Region Dispatch:** Address bits `15..12` route straight to dedicated ROM, VRAM, SRAM, WRAM, Echo, OAM, I/O, and HRAM handlers. PPU bus locks return `0xFF` (open bus) when the CPU tries to read VRAM/OAM during restricted modes.
3. **Host Instrumentation Hooks:** SameBoy exposes **`GB_set_read_memory_callback`** and **`GB_set_write_memory_callback`**, allowing debuggers—and Crowd Control engines like PuppetMon—to intercept or mutate memory reads/writes cleanly without modifying ROM binaries.

> **Plain-English Mental Model:** Think of the 64 KiB memory map like a small office building with 65,536 numbered mailboxes. Every chip in the Game Boy (the cartridge, screen memory, sound chip, buttons) owns a specific block of mailboxes. Because big games don't fit in the cartridge's small mailbox slot, the MBC works like a librarian behind a sliding window—whenever the CPU "writes" a bank number to the ROM slot, the librarian swaps a different 16 KiB book into view.

---

## 2. Sharp SM83 CPU & Cycle-Accurate Timing

The Game Boy CPU is a custom **Sharp SM83** (a hybrid of Intel 8080 and Zilog Z80—lacking Z80's shadow registers and `IX`/`IY` index registers, but adding Game Boy-specific opcodes like `LDH`, `LD (HL+), A`, and `STOP`).

### 2.1 Register Architecture

| 16-bit Pair | High (8-bit) | Low (8-bit) | Role |
| :---: | :---: | :---: | :--- |
| **`AF`** | `A` (Accumulator) | `F` (Flags) | ALU operand/result + status flags (`bit 7: Z`, `bit 6: N`, `bit 5: H`, `bit 4: C`; bits `3..0` hardwired to `0`). |
| **`BC`** | `B` | `C` | General-purpose / 16-bit counter; `C` also addresses `0xFF00 + C` (`LDH A, (C)`). |
| **`DE`** | `D` | `E` | General-purpose / source-destination pointer for block copies. |
| **`HL`** | `H` | `L` | Primary memory pointer (`(HL)`, `(HL+)`, `(HL-)`) and 16-bit ALU target. |
| **`SP`** | — | — | 16-bit Stack Pointer (grows downward; commonly initialized to `0xFFFE`). |
| **`PC`** | — | — | 16-bit Program Counter pointing to the next instruction byte. |

### 2.2 Interrupt Architecture (`IME`, `IE`, `IF`)

Interrupt dispatch requires **all three** conditions to hold simultaneously:
1. **`IME` (Interrupt Master Enable):** Internal 1-bit CPU flag toggled by `EI` (delayed by 1 instruction), `DI`, and `RETI`.
2. **`IE` (`0xFFFF`):** Corresponding bit enabled by software.
3. **`IF` (`0xFF0F`):** Corresponding bit latched to `1` by a hardware peripheral.

When triggered, the CPU executes a **5 M-cycle (20 T-cycle)** dispatch sequence: it clears `IME`, clears the highest-priority pending bit in `IF`, pushes `PC` onto the stack, and jumps to the fixed vector:

| Priority | Bit | Source | Vector Address | Trigger Condition |
| :---: | :---: | :--- | :---: | :--- |
| 1 (Highest) | 0 | **VBlank** | `0x0040` | PPU enters Mode 1 (`LY == 144`). |
| 2 | 1 | **LCD STAT** | `0x0048` | Rising edge of internal STAT line (`LY==LYC`, Mode 0/1/2 enabled). |
| 3 | 2 | **Timer** | `0x0050` | `TIMA` (`0xFF05`) overflows from `0xFF -> 0x00`. |
| 4 | 3 | **Serial** | `0x0058` | 8-bit serial link transfer completes. |
| 5 (Lowest) | 4 | **Joypad** | `0x0060` | Falling edge (1 -> 0) on any selected `P1` lower nibble line. |

*(Hardware edge case: executing `HALT` while `IME == 0` and `(IE & IF & 0x1F) != 0` triggers the **HALT bug**—the CPU wakes immediately but fails to increment `PC` on the next fetch, executing the following byte twice.)*

### 2.3 T-Cycles vs. M-Cycles & SameBoy Stepping (`Core/sm83_cpu.c`, `Core/timing.c`)

* **T-Cycles (Clock / Dot Cycles):** Base oscillator at **4.194304 MHz** (`2^22 Hz`). The PPU runs at 1 dot per T-cycle (456 T-cycles per scanline).
* **M-Cycles (Machine Cycles):** 1 M-cycle = **4 T-cycles** (**1.048576 MHz** on DMG; doubled to **2.097152 MHz** in CGB Double-Speed Mode while the PPU stays fixed at 4.194304 MHz). Every CPU memory read/write takes exactly 1 M-cycle.

Instead of executing an entire instruction atomically and ticking peripherals afterward (which breaks mid-instruction DMA, `STAT`, and `TIMA` timing), SameBoy breaks every instruction down into individual bus-cycle steps. Inside `Core/sm83_cpu.c`, SameBoy tracks `gb->pending_cycles` and flushes them via **`GB_advance_cycles(gb, ...)`** before memory reads/writes and interrupt checks. It even resolves same-cycle write races on registers like `GB_IO_IF` using explicit conflict policies (`GB_CONFLICT_WRITE_CPU`—when the CPU and a peripheral write `IF` on the exact same cycle, the CPU's write wins) and tracks `gb->address_bus` for cycle-exact open-bus / OAM bug accuracy.

> **Plain-English Mental Model:** The SM83 CPU is a strict assembly-line worker holding a small workbench of scratchpads (`A, B, C, D, E, H, L`). The master clock ticks 4 million times a second (T-cycles), and the worker completes one memory fetch or write every 4 ticks (1 M-cycle). Instead of running a full step blindly and catching the screen up later, SameBoy pauses at every single memory access so the screen, timers, and interrupts stay locked in sync down to the exact clock edge.

---

## 3. PPU (Pixel Processing Unit) Pipeline (`Core/display.c`)

The Game Boy LCD resolution is **160 × 144 pixels** (2-bit color indices `0–3` on DMG; 15-bit RGB555 across 8 BG + 8 OBJ 4-color palettes on CGB). Each frame spans **154 scanlines (`LY = 0..153`)**: 144 visible lines (`0..143`) followed by 10 VBlank lines (`144..153`). Every scanline takes exactly **456 T-cycles (dots)**, yielding `154 × 456 = 70,224` dots/frame (~**59.7275 Hz**).

### 3.1 Scanline Mode State Machine

    LY 0..143 (Visible Scanlines — 456 dots each):
    +------------------+-----------------------------+----------------------+
    | Mode 2: OAM Scan | Mode 3: Pixel Transfer      | Mode 0: HBlank       |
    | 80 dots          | 172–289 dots (variable)     | 87–204 dots          |
    | (OAM locked)     | (OAM + VRAM locked)         | (All RAM unlocked)   |
    +------------------+-----------------------------+----------------------+

    LY 144..153 (10 Scanlines — 4,560 dots total):
    +-----------------------------------------------------------------------+
    | Mode 1: VBlank  (VBlank interrupt fired at LY=144; full VRAM/OAM open)|
    +-----------------------------------------------------------------------+

* **Mode 2 (OAM Scan — 80 dots):** Scans all 40 OAM entries (2 dots each) and latches up to **10 sprites** whose Y-range overlaps the current `LY`.
* **Mode 3 (Drawing / Pixel Transfer — 172–289 dots):** Shifts 160 pixels out to the LCD driver. Duration stretches based on fine horizontal scroll (`SCX & 7`), Window activation, and sprite fetch penalties.
* **Mode 0 (HBlank — remainder of 456 dots):** Horizontal retrace; CPU regains access to VRAM/OAM and CGB HDMA can copy 16 bytes per scanline.
* **Mode 1 (VBlank — `LY 144..153`, 4,560 dots):** Vertical retrace; safe window for bulk tile/map/OAM updates. `STAT` `LY==LYC` coincidence checks run via `gb->ly_for_comparison` in `Core/display.c` to match exact hardware edge timing (including line 153's early wrap to `LY = 0`).

### 3.2 Tile Data, Tile Maps & Priority Rules

* **Tile Encoding (2bpp):** Each 8×8 tile occupies **16 bytes** (2 bytes per row: low bitplane + high bitplane; combining bit `x` from both bytes gives color index `0..3`).
* **Addressing Modes (`LCDC.4`):**
  * `LCDC.4 = 1`: Unsigned tile IDs `0..255` from base `0x8000` (`0x8000–0x8FFF`).
  * `LCDC.4 = 0`: Signed tile IDs `-128..127` from base `0x9000` (`0x8800–0x97FF`). Sprites always use `0x8000` unsigned addressing.
* **Background & Window:** Two 32×32 tile maps (`0x9800` / `0x9C00`) cover a 256×256 scrollable canvas (`SCX`/`SCY`). The Window is a non-scrolling overlay anchored at `(WX - 7, WY)` with its own internal line counter. On CGB, VRAM Bank 1 stores per-tile attributes (palette, VRAM bank, X/Y flip, BG-over-OBJ priority).
* **Sprite (OBJ) Priority:**
  * **Between sprites:** On DMG, smaller **X coordinate** wins (ties broken by lower OAM index). On CGB, lower **OAM index** always wins.
  * **Sprite vs. Background:** Color index `0` on a sprite is always transparent. If OAM attribute bit 7 (`BG-over-OBJ`) is set—or on CGB if the BG tile attribute sets priority while `LCDC.0` is enabled—non-zero BG pixels (`1..3`) draw in front of the sprite.

### 3.3 Dual Pixel FIFO & Framebuffer Output (`Core/display.c`)

Real hardware does not pre-render whole scanlines—it runs a **tile fetcher** paired with two 8-pixel circular FIFOs (**Background/Window FIFO** and **Object/Sprite FIFO**). SameBoy models this directly in `Core/display.c`:

* **`GB_fifo_t` & `GB_FIFO_LENGTH` (8):** Circular buffers manipulated by `fifo_size()`, `fifo_clear()`, and `fifo_pop()`, storing `GB_fifo_item_t` entries (`pixel`, `palette`, `bg_priority`, `priority`).
* **`fifo_push_bg_row()`:** Pushes 8 decoded BG/Window pixels (combining `lower` and `upper` bitplane bytes and applying `flip_x`) once the BG FIFO empties.
* **`fifo_overlay_object_row()`:** Pads the OBJ FIFO to 8 entries if needed and overlays non-transparent sprite pixels onto existing slots while respecting DMG/CGB sprite priority rules.
* **Pixel Mixing & Output:** On each active Mode 3 dot, the PPU pops the front of the BG FIFO (and OBJ FIFO if non-empty), resolves transparency/priority, maps the winning 2-bit index through DMG shade registers (`BGP`, `OBP0`, `OBP1`) or CGB palette RAM, and writes the final RGB value to the emulator framebuffer.

> **Plain-English Mental Model:** Imagine a conveyor belt (the Pixel FIFO) feeding dots onto the screen one pixel per clock tick from left to right. Before each row starts, the PPU grabs up to 10 characters (sprites) standing on that row (Mode 2). Then the fetcher loads 8-pixel tile strips onto the belt while stamping sprites on top (Mode 3). When the row finishes, it rests briefly (HBlank), and after all 144 rows finish, it takes a longer break (VBlank) so the CPU can safely redraw graphics for the next frame.

---

## 4. APU (Audio Processing Unit) & Joypad I/O

### 4.1 Audio Processing Unit (`Core/apu.c`)

The Game Boy APU generates stereo audio across **4 independent hardware channels** mixed onto Left (`SO2`) and Right (`SO1`) outputs via `NR50–NR52`:

| Channel | Type | Registers | Capabilities |
| :---: | :--- | :---: | :--- |
| **CH1** | Pulse + Sweep | `NR10–NR14` (`0xFF10–0xFF14`) | Square wave (12.5% / 25% / 50% / 75% duty), volume envelope, length timer, **hardware frequency sweep** (glides/SFX). |
| **CH2** | Pulse | `NR21–NR24` (`0xFF16–0xFF19`) | Same square-wave synth and envelope as CH1 without frequency sweep. |
| **CH3** | Custom Wave | `NR30–NR34` + `0xFF30–0xFF3F` | Plays 32 custom 4-bit PCM samples from 16 bytes of Wave RAM with 4 volume shift levels (`0%`, `100%`, `50%`, `25%`). |
| **CH4** | Noise (LFSR) | `NR41–NR44` (`0xFF20–0xFF23`) | Pseudo-random percussion/explosions via a 15-bit (or 7-bit metallic mode) Linear Feedback Shift Register + volume envelope. |

* **512 Hz Frame Sequencer (`GB_apu_div_event`):** Rather than owning a separate oscillator, the APU's frame sequencer is clocked by falling edges of bit 4 of the system `DIV` timer (bit 5 in CGB Double-Speed Mode), driving three sub-clocks across an 8-step cycle:
  * **Length Counters (256 Hz):** Steps `0, 2, 4, 6`
  * **CH1 Frequency Sweep (128 Hz):** Steps `2, 6`
  * **Volume Envelopes (64 Hz):** Step `7`
* **Lazy Catch-Up in SameBoy (`GB_apu_run`):** `Core/apu.c` runs the APU on demand (`GB_apu_run(gb, true)`) whenever a register is accessed, a `DIV` edge fires (`GB_apu_div_event`), or an audio sample buffer flushes—keeping cycle-accurate waveforms without per-T-cycle overhead.

### 4.2 Joypad Matrix Polling (`0xFF00` / `P1`, `Core/joypad.c`)

To save silicon pins, all 8 buttons are wired into a **2 × 4 active-low matrix** mapped to **`0xFF00` (`P1` / `JOYP`)**:

| Bit | Name / Function | Active-Low Semantics (`0` = Active / Pressed) |
| :---: | :--- | :--- |
| `7–6` | Unused | Always read as `1`. |
| `5` | Select Action Buttons | Write `0` to read **Start (bit 3), Select (bit 2), B (bit 1), A (bit 0)**. |
| `4` | Select Direction Pad | Write `0` to read **Down (bit 3), Up (bit 2), Left (bit 1), Right (bit 0)**. |
| `3–0` | Input Lines (Read-only) | `0` = pressed, `1` = released. If both bits 4 & 5 are `0`, lines are bitwise-ANDed. |

* **SameBoy Implementation (`Core/joypad.c`):** Host input events update button state via **`GB_set_key_state()`** / **`GB_set_key_state_for_player()`**, which calls **`GB_update_joyp(GB_gameboy_t *gb)`**. `GB_update_joyp` recomputes the lower nibble of `0xFF00` from whichever select line(s) software pulled low, and whenever any of bits `0..3` transitions from `1 -> 0` (falling edge), it raises the **Joypad interrupt** bit in `IF` (waking the CPU from `STOP` or triggering vector `0x0060`).

> **Plain-English Mental Model:** The APU is a tiny 4-piece chiptune band—two square-wave synths, one custom sample player, and one static-noise drummer—all keeping tempo off a single metronome wire connected to the system clock (`DIV`). Meanwhile, the Joypad register (`0xFF00`) shares 4 wires across 8 buttons: the game flips one of two switches (`bit 4` for D-pad or `bit 5` for A/B/Start/Select) and checks which wires drop to `0` to see what the player is pressing.
