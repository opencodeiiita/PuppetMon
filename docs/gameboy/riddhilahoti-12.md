# Game Boy Hardware Architecture Deep Dive (SameBoy `v1.0.5` / `ea667ad7`)

> **Repository:** `opencodeiiita/PuppetMon` (Issue `#54`)
>
> **Pinned Emulator Revision:** `packages/sameboy` — SameBoy `v1.0.5` (commit `ea667ad79aa28409f034b1fd6da7304e1844750d`)
>
> **Scope:** This document explains the Game Boy hardware architecture from first principles and maps each hardware subsystem to its actual software implementation in the pinned SameBoy revision. Hardware behavior and emulator-specific implementation choices are explicitly separated throughout.

---

## A. Introduction: How the Game Boy Works

### What is the Game Boy, and what does an emulator do?
The **Game Boy** (**DMG**, short for *Dot Matrix Game*) is an 8-bit handheld console released by Nintendo in 1989, followed by the **Game Boy Color** (**CGB**) in 1998. Inside the handheld, several hardware chips work together over shared electrical lines (buses) to read a game cartridge, run program instructions, draw graphics on an LCD (Liquid Crystal Display), play sound, and read button presses.

An **emulator** like **SameBoy** is a software program that recreates those hardware components in C code. Instead of physical silicon chips exchanging voltage signals, SameBoy maintains a C struct (`GB_gameboy_t` in `packages/sameboy/Core/gb.h`) that holds the state of the CPU registers, memory arrays, video pipeline, audio channels, timers, and cartridge mappers, advancing them in lockstep so games behave as they would on real hardware.

### The Core Subsystems and How They Cooperate
- **CPU (Central Processing Unit — Sharp SM83):** Fetches one machine instruction at a time from memory, decodes it, performs arithmetic or logic, reads/writes memory, and responds to hardware interrupts.
- **Memory & System Bus:** The wiring and address decoder that connects the CPU to cartridge ROM, Video RAM (VRAM), Work RAM (WRAM), sprite memory (OAM), High RAM (HRAM), and hardware control registers (I/O).
- **Cartridge & MBC (Memory Bank Controller):** A physical plug-in board containing the game's Read-Only Memory (ROM), optional battery-backed Save RAM (SRAM), and often an MBC chip that swaps different slices ("banks") of a large cartridge into the CPU's limited address window.
- **PPU (Picture Processing Unit):** Reads tile graphics and sprite attributes from VRAM and OAM to draw the `160 × 144` pixel image one horizontal line (scanline) at a time.
- **APU (Audio Processing Unit):** Generates stereo sound using four hardware channels (two pulse/square channels, one programmable wave channel, and one noise channel).
- **Joypad (Input):** Exposes the 8 physical buttons (D-pad directions + `A`, `B`, `Select`, `Start`) to the CPU through a single multiplexed I/O register (`P1`/`JOYP` at `0xFF00`).

```mermaid
flowchart LR
    CART["Cartridge\n(ROM + SRAM + MBC)"] <--> BUS["System Bus & Address Decoder\n(0x0000 - 0xFFFF)"]
    CPU["Sharp SM83 CPU\n(Fetch / Decode / Execute)"] <--> BUS
    BUS <--> MEM["Internal Memory\n(WRAM, VRAM, OAM, HRAM)"]
    BUS <--> IO["I/O Registers & Timers\n(0xFF00 - 0xFF7F, IE at 0xFFFF)"]
    IO --> PPU["PPU\n(160x144 LCD)"]
    IO --> APU["APU\n(4 Sound Channels)"]
    JOY["Joypad Matrix\n(D-Pad + A/B/Sel/Start)"] --> IO
    PPU -- "VBlank / STAT IRQ" --> CPU
    IO -- "Timer / Serial / Joypad IRQ" --> CPU
```

**Diagram explanation:** Every component communicates through the **System Bus**. The **CPU** never touches the cartridge, screen, or speakers directly; instead, it reads and writes 16-bit addresses on the bus. The address decoder routes each address to the cartridge, internal RAM, or hardware I/O registers. Meanwhile, the **PPU**, **APU**, timers, and **Joypad** run alongside the CPU and can signal **interrupts (IRQ)** back to the CPU when important events occur (such as finishing a video frame).

---

## B. System Bus and Memory Map

### What is an address, and why 16 bits?
An **address** is a numeric location on the system bus—like a house number on a street. The Sharp SM83 CPU uses a **16-bit address bus**, meaning it can express `2^16 = 65,536` distinct addresses, from `0x0000` to `0xFFFF` (64 KiB total). Each address holds 1 byte (8 bits) of data.

Not every address points to ordinary read/write RAM:
- Some addresses point to **read-only** cartridge ROM (writes here don't store data; instead, they send control commands to the cartridge's MBC!).
- Some addresses are **memory-mapped I/O**: reading or writing them actually reads hardware status or triggers hardware actions (such as changing LCD settings or reading buttons).
- Some addresses are **blocked** during specific PPU modes or **DMA** (Direct Memory Access) transfers.

### Complete 16-Bit Memory Map (`0x0000`–`0xFFFF`)

| Address Range | Region | Size | Purpose & Hardware Notes |
|---|---|---|---|
| `0x0000`–`0x3FFF` | **ROM Bank 0** | 16 KiB | Fixed cartridge ROM bank (usually bank 0; some MBC1 multicarts can remap it). |
| `0x4000`–`0x7FFF` | **Switchable ROM** | 16 KiB | Window into switchable cartridge ROM banks (`1..N`) controlled by the MBC. |
| `0x8000`–`0x9FFF` | **VRAM** (Video RAM) | 8 KiB | Tile pixel data and background/window tile maps (CGB has 2 switchable 8 KiB banks). |
| `0xA000`–`0xBFFF` | **External SRAM** | 8 KiB | Cartridge RAM (often battery-backed for saves), or MBC3 RTC registers when mapped. |
| `0xC000`–`0xCFFF` | **WRAM Bank 0** | 4 KiB | Fixed internal Work RAM for game variables and stack. |
| `0xD000`–`0xDFFF` | **WRAM Bank 1 / Switchable** | 4 KiB | Fixed bank 1 on DMG; switchable banks `1..7` on CGB. |
| `0xE000`–`0xFDFF` | **Echo RAM** | ~7.5 KiB | Hardware mirror of `0xC000`–`0xDDFF`. |
| `0xFE00`–`0xFE9F` | **OAM** (Object Attribute Memory) | 160 B | Stores attributes for up to 40 sprites (4 bytes each). |
| `0xFEA0`–`0xFEFF` | **Unusable / Prohibited** | 96 B | Not connected to standard memory; hardware behavior varies by model/OAM state. |
| `0xFF00`–`0xFF7F` | **I/O Registers** | 128 B | Memory-mapped hardware registers (Joypad, Serial, Timer, APU, PPU, DMA, CGB). |
| `0xFF80`–`0xFFFE` | **HRAM** (High RAM) | 127 B | Fast internal RAM on the CPU/SoC; remains accessible even during OAM DMA! |
| `0xFFFF` | **IE** (Interrupt Enable) | 1 B | Controls which of the 5 interrupt sources are allowed to wake/interrupt the CPU. |

**Why does Echo RAM (`0xE000`–`0xFDFF`) exist?**

On the physical motherboard, the address decoding logic for internal Work RAM did not check the upper address bit cleanly, so addresses `0xE000`–`0xFDFF` accidentally wired to the same physical WRAM chips as `0xC000`–`0xDDFF`. SameBoy models this directly in `read_high_memory` (`packages/sameboy/Core/memory.c`): any address `< 0xFE00` delegates straight to `read_banked_ram(gb, addr)` (and `write_map[0xE]` points to `write_ram`).

### Memory Banking and MBCs (MBC1, MBC3, MBC5)

**Concept → Why it matters:** The CPU can only see 32 KiB of ROM (`0x0000`–`0x7FFF`) and 8 KiB of external RAM (`0xA000`–`0xBFFF`) at once. Yet games like *Pokémon* or *The Legend of Zelda* are 512 KiB to 2 MiB+. Without a way to swap pieces of ROM in and out, larger games could never fit in the 16-bit address space.

**How it works:** A cartridge includes a **Memory Bank Controller (MBC)** chip. When the CPU **writes** to addresses inside the ROM range (`0x0000`–`0x7FFF`), ROM cannot be overwritten—instead, the MBC intercepts the write as a command to switch which 16 KiB ROM bank appears at `0x4000`–`0x7FFF` (or which 8 KiB SRAM bank appears at `0xA000`–`0xBFFF`).

**Small worked example (ROM Bank Switch):**
1. The CPU executes `LD (0x2000), A` with `A = 3`.
2. `GB_write_memory(gb, 0x2000, 3)` routes to `write_mbc` (because `0x2000 >> 12 == 2`).
3. The MBC updates `gb->mbc_rom_bank` to `3`.
4. Next, the CPU reads `0x4010`. `read_mbc_rom` maps `0x4010` to offset `(3 * 0x4000) + 0x0010` inside the cartridge ROM buffer.

In `packages/sameboy/Core/memory.c` (`write_mbc`) and `packages/sameboy/Core/mbc.c` (`GB_update_mbc_mappings`), SameBoy implements:
- **MBC1:** Uses a 5-bit lower bank register (`0x2000`–`0x3FFF`) and a 2-bit upper register (`0x4000`–`0x5FFF`), plus a mode bit (`0x6000`–`0x7FFF`) to choose whether the upper 2 bits affect RAM banking / ROM bank 0 (`gb->mbc_rom0_bank`) or only the upper ROM bank bits. Bank 0 in the switchable slot is automatically bumped to bank 1 (`if ((gb->mbc_rom_bank & 0x1F) == 0) gb->mbc_rom_bank++;`).
- **MBC3:** Supports 7-bit ROM banking (`0x2000`–`0x3FFF`, masking `& 0x7F` unless MBC30, bumping bank `0` to `1`) and RAM banking or **Real-Time Clock (RTC)** register mapping (`0x4000`–`0x5FFF` sets `gb->mbc3.rtc_mapped = value & 8`, and `0x6000`–`0x7FFF` latches `gb->rtc_real` into `gb->rtc_latched`).
- **MBC5:** Supports up to 9-bit ROM banking (512 banks / 8 MiB) via separate low 8-bit (`0x2000`–`0x2FFF`) and high 1-bit (`0x3000`–`0x3FFF`) registers, allows ROM bank `0` to be mapped at `0x4000`–`0x7FFF`, and supports **Rumble** motors via bit 3 of `0x4000`–`0x5FFF` when `gb->cartridge_type->has_rumble` is true.

### Actual SameBoy Implementation: `GB_read_memory` and `GB_write_memory`
Both `GB_read_memory` and `GB_write_memory` **do exist** in `packages/sameboy/Core/memory.c`:
- `GB_read_memory(GB_gameboy_t *gb, uint16_t addr)` (line 776):
  1. Checks debugger read watchpoints (if enabled).
  2. Checks `is_addr_in_dma_use(gb, addr)` to emulate OAM DMA bus conflicts (redirecting blocked reads during active DMA).
  3. Dispatches by the top 4 bits of the 16-bit address (`addr >> 12`, which divides the 64 KiB space into sixteen 4 KiB pages) using `read_map[addr >> 12](gb, addr)`.
  4. Applies cheats (`GB_apply_cheat`), invokes any `read_memory_callback`, and updates `gb->data_bus` for open-bus behavior.
- `GB_write_memory(GB_gameboy_t *gb, uint16_t addr, uint8_t value)` (line 1821):
  1. Checks debugger write watchpoints and updates `gb->data_bus`.
  2. Runs `write_memory_callback` (if set, returning early if the callback rejects the write).
  3. Handles `is_addr_in_dma_use(gb, addr)` DMA write conflicts.
  4. Dispatches via `write_map[addr >> 12](gb, addr, value)`.

```mermaid
flowchart TD
    CALL["CPU calls GB_read_memory(gb, addr)\nor GB_write_memory(gb, addr, val)"] --> DMA{"Active DMA\nbus conflict?"}
    DMA -- Yes --> CONF["Redirect / OAM DMA\nconflict handling"]
    DMA -- No --> MAP["Index page table:\nread_map[addr >> 12] / write_map[addr >> 12]"]
    MAP --> R0["0x0-0x3: read_rom / write_mbc"]
    MAP --> R4["0x4-0x7: read_mbc_rom / write_mbc"]
    MAP --> R8["0x8-0x9: read_vram / write_vram"]
    MAP --> RA["0xA-0xB: read_mbc_ram / write_mbc_ram"]
    MAP --> RC["0xC-0xD: read_ram / read_banked_ram"]
    MAP --> RF["0xE-0xF: Echo RAM / OAM / I/O / HRAM / IE"]
```

**Diagram explanation:** SameBoy avoids a giant `if/else` chain on every memory access by shifting the 16-bit address right by 12 bits (`addr >> 12`), yielding an index `0..15` into `read_map` or `write_map`. That immediately selects the handler for ROM, MBC, VRAM, External RAM, WRAM, or high memory (`0xE000`–`0xFFFF`).

---

## C. CPU — Sharp SM83

### Architecture & Registers
The Game Boy's CPU is the **Sharp SM83** (often loosely called a "Z80-like" CPU). It shares instruction concepts with the Intel 8080 and Zilog Z80, **but it is not a Z80**: it removes Z80-only features like the `IX`/`IY` index registers, shadow register bank (`AF'`, `BC'`, `DE'`, `HL'`), and separate `IN`/`OUT` port I/O instructions (since Game Boy I/O is memory-mapped), while adding Game Boy-specific instructions like `LDH` (fast high-RAM/I/O access) and `STOP`.

Inside `GB_gameboy_t` (`packages/sameboy/Core/gb.h`), the CPU holds:
- **Four 16-bit register pairs** (each usable as two 8-bit registers):
  - `AF`: **A** (Accumulator for math/logic) + **F** (Flags: Zero `Z`, Subtract `N`, Half-Carry `H`, Carry `C`).
  - `BC`, `DE`, `HL`: General-purpose 8/16-bit pairs (`HL` is heavily used as a 16-bit memory pointer).
- **`SP` (Stack Pointer, 16-bit):** Points to the top of the call/data stack in RAM (grows downward when `PUSH` or `CALL` runs).
- **`PC` (Program Counter, 16-bit):** Holds the memory address of the next instruction byte to fetch.

### Instruction Execution & Timing (T-cycles vs. M-cycles)
- **T-cycle (Clock cycle):** One tick of the 4.194304 MHz (~4.19 MHz) master clock on DMG (8.388608 MHz in CGB double-speed mode).
- **M-cycle (Machine cycle):** One CPU memory-access step, equal to **4 T-cycles** on DMG. Most instructions take 1 to 6 M-cycles (4 to 24 T-cycles).
- **Why the difference matters:** SameBoy advances other hardware components (`GB_advance_cycles` in `packages/sameboy/Core/timing.c`) at M-cycle/T-cycle granularity *during* an instruction's memory reads and writes (`cycle_read`, `cycle_write`), rather than waiting until an entire instruction finishes. That is why mid-instruction PPU mode changes and timer ticks are accurate.

### Interrupts (The 5 Sources, `IE`, `IF`, `IME`)
An **interrupt** lets hardware pause the CPU's current code, jump to a dedicated handler routine, and return when finished.

| Priority | Bit | Name | Vector Address | Trigger Condition |
|---|---|---|---|---|
| 1 (Highest) | Bit 0 | **VBlank** | `0x0040` | PPU finishes drawing line 143 and enters Mode 1 (`LY = 144`). |
| 2 | Bit 1 | **LCD STAT** | `0x0048` | Enabled LCD status event (`LY == LYC`, Mode 0, Mode 1, or Mode 2). |
| 3 | Bit 2 | **Timer** | `0x0050` | `TIMA` (`0xFF05`) overflows from `0xFF` to `0x00`. |
| 4 | Bit 3 | **Serial** | `0x0058` | Serial link byte transfer completes. |
| 5 (Lowest) | Bit 4 | **Joypad** | `0x0060` | Enabled button transitions from unpressed (1) to pressed (0). |

Three flags control interrupt delivery:
- **`IF` (Interrupt Flag, `0xFF0F`):** Hardware sets a bit here when an interrupt is *requested*.
- **`IE` (Interrupt Enable, `0xFFFF`):** Software sets bits here to choose which interrupts are *allowed*.
- **`IME` (Interrupt Master Enable, internal CPU flag):** Master on/off switch controlled by `EI` (enable), `DI` (disable), and `RETI` (return and enable).

**How SameBoy dispatches interrupts (`GB_cpu_run` in `packages/sameboy/Core/sm83_cpu.c`):**
1. Computes `interrupt_queue = gb->interrupt_enable & gb->io_registers[GB_IO_IF] & 0x1F`.
2. If `gb->halted` and `!effective_ime` and `interrupt_queue != 0`, the CPU **wakes from HALT** without jumping to a vector.
3. If `effective_ime && interrupt_queue != 0`:
   - Clears `gb->halted` and pushes the current `PC` onto the stack (`--gb->sp`).
   - Finds the lowest set bit (`interrupt_bit` `0..4`, giving VBlank highest priority).
   - Clears that bit in `IF`, sets `gb->pc = interrupt_bit * 8 + 0x40`, and sets `gb->ime = false` so nested interrupts don't immediately fire.

**Small worked example:** Suppose `IE = 0x05` (VBlank + Timer enabled), `IME = 1`, and both Timer (`bit 2`) and VBlank (`bit 0`) become pending in `IF = 0x05`. Because `while (!(interrupt_queue & 1))` scans from bit 0 upward, VBlank (`0x0040`) is serviced first; Timer remains pending in `IF` until the VBlank handler executes `RETI` (re-enabling `IME`).

```mermaid
flowchart TD
    START["GB_cpu_run()"] --> Q["Compute interrupt_queue = IE & IF & 0x1F"]
    Q --> HALT_WAKE{"halted && !IME\n&& queue != 0?"}
    HALT_WAKE -- Yes --> WAKE["Wake CPU (halted = false)\nNo ISR jump"]
    HALT_WAKE -- No --> SERV{"IME == 1 &&\nqueue != 0?"}
    SERV -- Yes --> PUSH["Push PC to stack (SP -= 2)\nFind lowest set bit (0..4)"]
    PUSH --> JUMP["Clear IF bit, IME = 0\nPC = 0x0040 + bit * 8"]
    SERV -- No --> EXEC["Fetch opcode at PC++\nExecute instruction"]
```

**Diagram explanation:** At the start of each CPU step in `GB_cpu_run`, SameBoy checks `IE & IF`. If `IME` is enabled and any enabled interrupt is pending, it pushes `PC` to the stack, clears the highest-priority `IF` bit, disables `IME`, and jumps to `0x0040 + bit * 8`. Otherwise, it fetches and executes the next instruction.

---

## D. PPU — Picture Processing Unit

### Pixels, Scanlines, and Frames
- A **pixel** is one dot on the `160 × 144` LCD screen (2 bits per pixel on DMG = 4 shades; 15-bit RGB palette colors on CGB).
- A **scanline** is one horizontal row of 160 visible pixels (`LY` = `0..143`), plus 10 off-screen vertical blanking lines (`LY` = `144..153`), totaling **154 scanlines** (`0..153`) per frame.
- A **frame** is one complete `160 × 144` image (~59.73 frames per second on hardware).
- **Why separate CPU and PPU?** Pushing 23,040 pixels per frame one by one in CPU code would leave almost no time for game logic. Instead, the CPU writes tile shapes and map indices into VRAM/OAM, and the PPU autonomously scans them out to the LCD.

### PPU Modes (Tracked via `STAT` at `0xFF41` and `LY` at `0xFF44`)
For each visible scanline (`LY` `0..143`), the PPU cycles through:
1. **Mode 2 — OAM Scan (80 T-cycles):** Scans the 40 sprite entries in OAM to pick up to **10 sprites** that overlap the current scanline `LY`. OAM is blocked from CPU reads/writes during Mode 2.
2. **Mode 3 — Drawing (variable length, ~172–289+ T-cycles):** Shifts pixels out to the LCD using the **Pixel FIFO** (First-In, First-Out queue). Both VRAM and OAM are blocked from CPU access during Mode 3.
3. **Mode 0 — HBlank (remainder of the 456-T-cycle scanline):** Horizontal blanking period after the 160th pixel is pushed. VRAM and OAM are accessible to the CPU again.
4. **Mode 1 — VBlank (`LY` `144..153`, 10 scanlines = 4,560 T-cycles):** Vertical blanking period between frames. Triggers the VBlank interrupt at `LY = 144`, giving the game its main safe window to update VRAM and run OAM DMA.

### Tiles, Tile Maps, Window, Sprites, and Pixel FIFO
- **Background Tiles (`8 × 8` pixels):** Stored in VRAM (`0x8000`–`0x97FF`), 16 bytes per tile (2 bytes per row, 2 bits per pixel = color indices `0..3`).
- **Tile Maps (`32 × 32` tile indices):** Located at `0x9800`–`0x9BFF` and `0x9C00`–`0x9FFF`. Each byte selects which `8 × 8` tile appears at that grid cell.
- **Window Layer:** A second, non-scrolling background overlay positioned at `(WX - 7, WY)` that can cover part of the screen (commonly used for HUDs/status bars).
- **Sprites (Objects):** Up to 40 entries in OAM (`0xFE00`–`0xFE9F`), each storing Y position, X position, tile index, and attribute flags (palette, X/Y flip, BG-over-OBJ priority). Color index `0` is transparent for sprites.
- **Pixel FIFO & Framebuffer:** In `packages/sameboy/Core/display.c` (`GB_gameboy_t.bg_fifo` and `oam_fifo`, `fifo_push_bg_row`, `fifo_overlay_object_row`, `fifo_pop`), SameBoy models the hardware's pixel pipelines: background/window tiles are decoded into 8-pixel rows and pushed into `bg_fifo`, sprite pixels are overlaid into `oam_fifo` with priority rules, and pixels are popped one at a time into the `uint32_t *screen` framebuffer.

**Concrete example (Tile → Pixel):**
1. Tile map entry `(0, 0)` holds tile ID `0x01`.
2. For row 0 of tile `0x01`, VRAM holds two bytes: `lower = 0b10100000` and `upper = 0b01100000`.
3. Combining bit 7 (`upper=0, lower=1` → color `1`), bit 6 (`upper=1, lower=0` → color `2`), bit 5 (`upper=1, lower=1` → color `3`), etc., `fifo_push_bg_row` pushes 8 pixel color indices into `bg_fifo`.
4. As `fifo_pop` outputs each pixel, the palette (`BGP` on DMG, or CGB palette RAM) maps color index `0..3` to an RGB value in `gb->screen`.

```mermaid
flowchart LR
    LY["Scanline LY (0..153)"] --> CHK{"LY < 144?"}
    CHK -- "Yes (Visible)" --> M2["Mode 2: OAM Scan\n(Pick <= 10 sprites)"]
    M2 --> M3["Mode 3: Drawing\n(VRAM/Tile Fetch -> bg_fifo & oam_fifo -> screen)"]
    M3 --> M0["Mode 0: HBlank\n(CPU can access VRAM/OAM)"]
    M0 --> NEXT["LY++"]
    CHK -- "No (144..153)" --> M1["Mode 1: VBlank\n(VBlank IRQ at LY=144, safe VRAM/DMA window)"]
    M1 --> NEXT
```

**Diagram explanation:** For lines `0..143`, the PPU runs Mode 2 (OAM Scan), Mode 3 (Drawing via `bg_fifo`/`oam_fifo` to `screen`), and Mode 0 (HBlank). Once `LY` reaches `144`, it enters Mode 1 (VBlank) for 10 lines (`144..153`) and fires the VBlank interrupt before starting the next frame at `LY = 0`.

---

## E. APU — Audio Processing Unit

The **APU** (`packages/sameboy/Core/apu.c` and `apu.h`) generates stereo audio through four independent sound channels, all controlled by registers `NR10`–`NR52` (`0xFF10`–`0xFF26`) plus Wave RAM (`0xFF30`–`0xFF3F`):

1. **Channel 1 — Pulse 1 (`GB_SQUARE_1`):** Generates a repeating square wave with selectable duty cycle (12.5%, 25%, 50%, 75%), volume envelope, length counter, and **frequency sweep** (`NR10`–`NR14`). *Example:* Classic coin or jump sound effects that bend in pitch.
2. **Channel 2 — Pulse 2 (`GB_SQUARE_2`):** Same square-wave generator and volume envelope as Channel 1, but without frequency sweep (`NR21`–`NR24`). *Example:* Melody or harmony lines.
3. **Channel 3 — Wave (`GB_WAVE`):** Plays back 32 custom 4-bit samples stored in **Wave RAM** (`0xFF30`–`0xFF3F`), with output level shifting (`NR30`–`NR34`). *Example:* Basslines, sampled voices, or softer triangle-like tones.
4. **Channel 4 — Noise (`GB_NOISE`):** Uses a pseudo-random shift register (LFSR) to generate white/metallic noise with volume envelope (`NR41`–`NR44`). *Example:* Drum snares, explosions, or footsteps.

**Frame Sequencer & Sample Generation:**

In `packages/sameboy/Core/apu.h` (`div_divider`), the `DIV` timer ticks the APU at **512 Hz**, which is divided further to clock the length counters (256 Hz), Channel 1 frequency sweep (128 Hz), and volume envelopes (64 Hz). SameBoy runs the APU lazily/on-demand in `GB_apu_run(gb, force)` (`apu.c`) and mixes the four channel outputs through left/right panning (`NR51`) and master volume (`NR50`) into band-limited stereo `GB_sample_t` (`left`, `right`) audio samples.

---

## F. Joypad and Input

The Game Boy has 8 buttons arranged in a **2 × 4 matrix** wired to register **`P1` / `JOYP` at `0xFF00`**, using **active-low** logic (`0` = pressed, `1` = released):
- **Bit 4 (`0x10`) = 0:** Selects **D-Pad** (Right=`bit 0`, Left=`bit 1`, Up=`bit 2`, Down=`bit 3`).
- **Bit 5 (`0x20`) = 0:** Selects **Action buttons** (`A`=`bit 0`, `B`=`bit 1`, `Select`=`bit 2`, `Start`=`bit 3`).

**Button-press example:** To check if `A` is pressed, the game writes `0x20` (bit 4 = 1, bit 5 = 0) to `0xFF00`, then reads `0xFF00`. If bit 0 is `0`, `A` is pressed.

**SameBoy implementation (`packages/sameboy/Core/joypad.c`):**
- Host key states are set via `GB_set_key_state` / `GB_set_key_mask`.
- `GB_update_joyp(gb)` reads the selection bits `(gb->io_registers[GB_IO_JOYP] >> 4) & 3`, populates the lower 4 bits with `!get_input(...)` (active-low), optionally prevents illegal opposing D-pad presses (`Left+Right` or `Up+Down` unless `illegal_inputs_allowed` is set), and if any lower bit transitioned from `1` to `0` (`previous_state & ~(new_state)`), sets bit 4 (`0x10`) of `IF` (`GB_IO_IF`) to request a **Joypad interrupt**.

---

## G. How Everything Works Together (SameBoy Scheduling Model)

A common beginner misconception is that an emulator runs "1 full CPU instruction, then 1 PPU step, then 1 APU step" in a loose sequential loop. **SameBoy does not do that.**

Instead, SameBoy uses a **cycle-driven, interleaved scheduling model**:
1. The host calls `GB_run_frame(gb)` (`packages/sameboy/Core/gb.c`), which loops `GB_run(gb)` until `gb->vblank_just_occured` becomes true.
2. `GB_run(gb)` calls `GB_cpu_run(gb)` (`sm83_cpu.c`) to execute one CPU step (or handle an interrupt / HALT / STOP).
3. Every time the CPU performs a memory read, write, or internal M-cycle (`cycle_read`, `cycle_write`, `cycle_no_access`), SameBoy calls `GB_advance_cycles(gb, cycles)` (`packages/sameboy/Core/timing.c`).
4. Inside `GB_advance_cycles`, SameBoy advances **all time-dependent subsystems together** for those exact cycles:
   - `timers_run(gb, cycles)` (DIV and TIMA)
   - `GB_joypad_run(gb, cycles)`
   - `GB_apu_run(gb, false)` (marks cycles and renders audio samples when needed)
   - `GB_display_run(gb, cycles, false)` (advances PPU modes, FIFO, scanlines, and VBlank)
   - `GB_dma_run(gb)` (copies OAM DMA bytes if active)
   - `ir_run(gb, cycles)` and `rtc_run(gb, cycles)`

```mermaid
flowchart TD
    FRAME["GB_run_frame() loop\nuntil vblank_just_occured"] --> RUN["GB_run() -> GB_cpu_run()"]
    RUN --> BUS["CPU M-cycle\n(GB_read_memory / GB_write_memory)"]
    BUS --> ADV["GB_advance_cycles(gb, cycles)\nin timing.c"]
    ADV --> TIM["timers_run (DIV / TIMA)"]
    ADV --> PPU["GB_display_run (Modes, FIFO, VBlank)"]
    ADV --> APU["GB_apu_run (4 Channels -> Audio)"]
    ADV --> DMA["GB_dma_run & GB_joypad_run"]
    PPU -- "Sets IF bits" --> RUN
    TIM -- "Sets IF bits" --> RUN
    DMA -- "Sets IF bits" --> RUN
```

**Diagram explanation:** Whenever the CPU executes a bus cycle, `GB_advance_cycles` immediately steps timers, PPU, APU, DMA, and joypad by the exact same cycle count. Any interrupts raised by those subsystems (`IF`) are immediately visible to `GB_cpu_run` on the next step.

---

## H. DMG versus CGB

| Feature | DMG (Original Game Boy) | CGB (Game Boy Color) |
|---|---|---|
| **Colors & Palettes** | 4 shades via `BGP`/`OBP0`/`OBP1` | 15-bit RGB palettes (`BGPI`/`BGPD`, `OBPI`/`OBPD`: 8 BG + 8 OBJ palettes of 4 colors) |
| **VRAM** | 8 KiB (1 bank) | 16 KiB (2 banks via `VBK` at `0xFF4F`; bank 1 holds tile attributes) |
| **WRAM** | 8 KiB (`0xC000`–`0xDFFF`) | 32 KiB (bank 0 + switchable banks `1..7` at `0xD000`–`0xDFFF` via `SVBK` at `0xFF70`) |
| **CPU Speed** | Fixed ~4.19 MHz | Normal (~4.19 MHz) or **Double Speed** (~8.39 MHz) via `KEY1` (`0xFF4D`) + `STOP` |
| **DMA** | OAM DMA (`0xFF46`) | OAM DMA + **HDMA** (General-purpose & HBlank VRAM DMA via `0xFF51`–`0xFF55`) |
| **Backwards Compatibility** | Runs DMG games | Runs DMG games in compatibility mode (`!gb->cgb_mode`, boot ROM assigns a DMG colorization palette) |

In SameBoy, `GB_is_cgb(gb)` checks whether the emulated hardware model is a CGB-family console, while `gb->cgb_mode` indicates whether the running game is in native CGB mode (as opposed to a DMG game running on CGB hardware).

---

## I. SameBoy Source Code Navigation

All paths below are relative to `packages/sameboy/Core/` at commit `ea667ad79aa28409f034b1fd6da7304e1844750d` (`v1.0.5`):

| Hardware Concept | SameBoy Source File | Actual Function / Structure | What It Does |
|---|---|---|---|
| **Memory Reads & Writes** | `memory.c` | `GB_read_memory`, `GB_write_memory`, `read_map`, `write_map` | Routes 16-bit addresses (`addr >> 12`) to ROM, VRAM, RAM, OAM, I/O, HRAM, IE; handles DMA bus conflicts. |
| **Cartridge & MBC** | `memory.c`, `mbc.c` | `write_mbc`, `GB_update_mbc_mappings` | Decodes MBC1/MBC3/MBC5/etc. register writes and updates `mbc_rom_bank`, `mbc_ram_bank`, `mbc_rom0_bank`. |
| **CPU Execution & IRQ** | `sm83_cpu.c`, `gb.h` | `GB_cpu_run`, `GB_gameboy_t` (`registers`, `pc`, `sp`, `ime`) | Checks `IE & IF`, handles HALT wake/interrupt dispatch (`0x40 + bit*8`), fetches & runs opcodes. |
| **PPU Rendering** | `display.c`, `gb.h` | `GB_display_run`, `GB_display_vblank`, `bg_fifo`, `oam_fifo` | Advances scanlines/modes, pushes/pops pixel FIFOs, renders to `gb->screen`, triggers VBlank/STAT. |
| **APU / Audio** | `apu.c`, `apu.h` | `GB_apu_run`, `GB_apu_write`, `square_channels`, `wave_channel`, `noise_channel` | Emulates 4 sound channels, 512 Hz `div_divider` frame sequencer, and stereo `GB_sample_t` output. |
| **Joypad Input** | `joypad.c` | `GB_update_joyp`, `GB_set_key_state` | Updates `GB_IO_JOYP` (`0xFF00`) active-low matrix and triggers Joypad interrupt (`IF` bit 4). |
| **Timing & Scheduling** | `timing.c`, `gb.c` | `GB_advance_cycles`, `GB_run`, `GB_run_frame` | Interleaves timers, PPU, APU, DMA, and joypad on every CPU cycle advance. |

---

## J. Glossary and Learning Summary

### Glossary
- **Address Bus:** The 16-bit (`0x0000`–`0xFFFF`) addressing lines used by the CPU to select a memory or I/O location.
- **Active-Low:** Signal convention where `0` means active/pressed and `1` means inactive/released (used by `JOYP` at `0xFF00`).
- **Bank:** A fixed-size slice of ROM (16 KiB) or RAM (4 KiB / 8 KiB) swapped into the CPU's address window by an MBC or CGB bank register.
- **DMA (Direct Memory Access):** Hardware copy mechanism (e.g., OAM DMA via `0xFF46`) that transfers bytes without CPU load/store loops.
- **FIFO (First-In, First-Out):** A queue where the first pixel pushed is the first pixel shifted out to the LCD.
- **HBlank / VBlank:** Horizontal blanking (end of a scanline, Mode 0) and Vertical blanking (end of a frame, Mode 1, `LY` `144..153`).
- **MBC (Memory Bank Controller):** Cartridge chip that maps large ROM/RAM chips into the Game Boy's 16-bit address space.
- **M-cycle / T-cycle:** Machine cycle (4 DMG clock ticks) vs. Master clock tick (~4.19 MHz on DMG).
- **OAM (Object Attribute Memory):** 160-byte memory (`0xFE00`–`0xFE9F`) describing up to 40 sprites.
- **Scanline:** One horizontal 160-pixel row of the frame (`LY` `0..143` visible, `144..153` VBlank).

### Architecture Recap & Key Relationships
1. **CPU ↔ Bus ↔ MBC:** The CPU only sees 64 KiB; writes to `0x0000`–`0x7FFF` control the MBC to swap ROM/RAM banks.
2. **CPU ↔ PPU:** The CPU writes tiles/maps during HBlank/VBlank; the PPU locks VRAM/OAM during Mode 3 and fires VBlank (`0x0040`) when `LY = 144`.
3. **Timing Interleave:** `GB_advance_cycles` keeps CPU, timers, PPU, APU, DMA, and joypad synchronized down to individual machine cycles.

### Self-Check Questions
1. Why does writing to `0x2000` switch a ROM bank instead of overwriting game code?
2. Why must games wait for VBlank (or HBlank) before freely writing to VRAM and OAM?
3. What is the difference between `IE` (`0xFFFF`), `IF` (`0xFF0F`), and `IME`?
4. How does SameBoy's `read_map[addr >> 12]` dispatch a memory read in `GB_read_memory`?
