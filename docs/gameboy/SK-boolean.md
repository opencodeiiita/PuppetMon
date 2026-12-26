# Game Boy (DMG/CGB) Hardware Architecture and SameBoy Core Pipeline

**Contributor:** SK-boolean  
**Issue:** PuppetMon #54 — low-level Game Boy hardware architecture

## 1. System Bus and Memory Map

### 1.1 Address-space overview

The CPU sees a 16-bit address space, from `0x0000` to `0xFFFF`. An access goes to cartridge data, a bank of RAM, an I/O register, or an area whose access is temporarily blocked.

| Address range | Size | Hardware region | Access / mapping notes |
|---|---:|---|---|
| `0x0000–0x3FFF` | 16 KiB | Cartridge ROM bank 0 window | Normally fixed to the lower ROM bank; some MBC modes can remap it. |
| `0x4000–0x7FFF` | 16 KiB | Cartridge ROM bank window | Selectable ROM bank controlled by the mapper. |
| `0x8000–0x9FFF` | 8 KiB | VRAM | One bank on DMG; two selectable banks on CGB (`VBK`). |
| `0xA000–0xBFFF` | 8 KiB | Cartridge external window | SRAM, RTC registers, or another mapper-defined target; often requires RAM enable. |
| `0xC000–0xCFFF` | 4 KiB | WRAM bank 0 | Fixed work RAM. |
| `0xD000–0xDFFF` | 4 KiB | Switchable WRAM | DMG has one bank; CGB selects banks 1–7 through `SVBK`. |
| `0xE000–0xFDFF` | 7.5 KiB | Echo RAM | Mirror of `0xC000–0xDDFF`. |
| `0xFE00–0xFE9F` | 160 B | OAM | Forty 4-byte object entries; access can be restricted. |
| `0xFEA0–0xFEFF` | 96 B | Unusable area | Not ordinary RAM; behaviour is hardware-dependent. |
| `0xFF00–0xFF7F` | 128 B | I/O registers | Memory-mapped device controls and status. |
| `0xFF80–0xFFFE` | 127 B | HRAM | Internal high RAM. |
| `0xFFFF` | 1 B | Interrupt Enable (`IE`) | Interrupt mask register, separate from HRAM. |

### 1.2 Cartridge ROM windows and Memory Bank Controllers

Cartridge ROM appears at `0x0000–0x7FFF`. On larger cartridges, an MBC decides which bank is visible. A write to this range goes to the mapper as a command.

#### MBC1

MBC1 combines three pieces of state: a five-bit low ROM-bank field, a two-bit high field, and the banking-mode bit. In mode 0, the lower ROM window remains bank 0 and RAM-bank selection is fixed; the switchable ROM bank combines the low and high fields. In mode 1, the high bits can also select the lower ROM window and an external RAM bank. A switchable bank whose low five bits are zero is prohibited, so the effective bank is adjusted. SameBoy also handles MBC1 multicart wiring, which composes the bank bits differently.

#### MBC3

MBC3 has separate controls for the ROM bank, the external RAM/RTC selection, and the RTC latch. Ordinary MBC3 uses a seven-bit ROM bank value, with bank zero remapped to bank one in the switchable window; SameBoy also has a separate MBC30 path. The selector chooses external RAM or an RTC register. In this implementation, a write in the `0x6000–0x7FFF` control window copies `rtc_real` into `rtc_latched` and marks battery state dirty. Cartridge variants determine whether RAM, battery backing, and RTC functionality exist.

#### MBC5

With MBC5, the ROM-bank number is split across an eight-bit low register and a one-bit high register, for a total of nine bits. Its RAM-bank selector is four bits wide. Rumble variants reuse a selector bit for rumble control; SameBoy removes that bit from the effective RAM-bank value and updates rumble state separately. MBC5 does not use the bank-zero-to-one remapping described for MBC1/MBC3.

### 1.3 VRAM (`0x8000–0x9FFF`)

VRAM holds the tile graphics and maps used by the PPU. The DMG has a single 8 KiB bank. On CGB, `VBK` (`0xFF4F`) selects between two banks, and bank 1 also holds tile attributes. CPU access is blocked during PPU Mode 3. CGB DMA writes through a separate timed path that selects the destination bank.

### 1.4 External SRAM / mapper window (`0xA000–0xBFFF`)

What appears in this window depends on the cartridge and the mapper's current selection: it may be external RAM, MBC3 RTC registers, or another peripheral. Access also depends on RAM-enable state and bank. SameBoy handles it with `read_mbc_ram()` and `write_mbc_ram()`.

### 1.5 WRAM, Echo RAM, OAM, and HRAM

The first WRAM window, `0xC000–0xCFFF`, is always bank 0. CGB `SVBK` (`0xFF70`) selects the bank at `0xD000–0xDFFF`; bank 0 aliases bank 1. Echo RAM (`0xE000–0xFDFF`) mirrors `0xC000–0xDDFF`.

OAM (`0xFE00–0xFE9F`) holds 40 four-byte object entries (Y, X, tile, attributes). The PPU scans it in Mode 2; CPU access can be blocked, while DMA writes it through a timed transfer. `0xFEA0–0xFEFF` is unusable. HRAM is `0xFF80–0xFFFE`; `0xFFFF` is `IE`.

### 1.6 I/O registers (`0xFF00–0xFF7F`)

The registers used most in the sections below are:

| Register(s) | Function |
|---|---|
| `P1/JOYP` (`0xFF00`) | Joypad row selection and input state. |
| `DIV`, `TIMA`, `TMA`, `TAC` (`0xFF04–0xFF07`) | Divider and programmable timer. |
| `IF` (`0xFF0F`), `IE` (`0xFFFF`) | Interrupt requests and enable mask. |
| `NR10–NR52`, wave RAM | APU channel and mixer control. |
| `LCDC`, `STAT`, `SCX`, `SCY`, `LY`, `LYC` | LCD/PPU control, status, scrolling, and line comparison. |
| `DMA` (`0xFF46`), `VBK` (`0xFF4F`), `SVBK` (`0xFF70`) | OAM DMA and CGB VRAM/WRAM bank selection. |

Register writes can change bank mappings, start DMA, affect timer edges, or alter rendering; SameBoy handles each of these in the register's own write logic.

### 1.7 SameBoy memory routing: `GB_read_memory()` and `GB_write_memory()`

In `Core/memory.c`, the address's upper four bits (`addr >> 12`) select a read handler and a write handler:

| Address high nibble | Read handler | Write handler |
|---|---|---|
| `0x0–0x3` | `read_rom` | `write_mbc` |
| `0x4–0x7` | `read_mbc_rom` | `write_mbc` |
| `0x8–0x9` | `read_vram` | `write_vram` |
| `0xA–0xB` | `read_mbc_ram` | `write_mbc_ram` |
| `0xC` | `read_ram` | `write_ram` |
| `0xD` | `read_banked_ram` | `write_banked_ram` |
| `0xE` | RAM/Echo path | RAM/Echo path |
| `0xF` | `read_high_memory` | `write_high_memory` |

The CPU reaches memory through `GB_read_memory()` and `GB_write_memory()`. These functions do the watchpoint and DMA/bus checks before calling the handler, then deal with the callbacks, cheats, and bus state that apply to the access. Region handlers enforce PPU restrictions and I/O semantics. Writes below `0xFF00` also update the main data-bus latch. Debuggers and tools use `GB_safe_read_memory()`, which suppresses OAM-corruption side effects.

For PuppetMon effects, only these targets are allowed: WRAM bank 0, switchable WRAM, and HRAM. ROM/MBC space, VRAM, external SRAM, Echo RAM, OAM, I/O, unusable space, and `IE` are rejected. SameBoy itself has no such limit.

---

## 2. SM83 CPU and Cycle-Accurate Timing

### 2.1 CPU register file

The SM83 has six 16-bit registers. SameBoy keeps this state in `GB_gameboy_t` (`gb.h`):

| Register | 8-bit halves | Role |
|---|---|---|
| `AF` | `A` accumulator, `F` flags | Arithmetic/logic accumulator and condition flags. |
| `BC` | `B`, `C` | General-purpose pair; also used for indirect addressing. |
| `DE` | `D`, `E` | General-purpose pair; also used for indirect addressing. |
| `HL` | `H`, `L` | General-purpose pair and common memory pointer. |
| `SP` | — | Stack pointer. |
| `PC` | — | Address of the next opcode or operand fetch. |

In `F`, the upper nibble holds the `Z` (zero), `N` (subtract), `H` (half-carry), and `C` (carry) flags. The lower nibble reads as zero. Instruction handling lives in `Core/sm83_cpu.c`.

### 2.2 Instruction execution and bus transactions

The main execution loop is `GB_cpu_run()`. It deals with STOP and HALT, checks for interrupts, fetches the next opcode, and dispatches it through the opcode tables. Helpers such as `cycle_read`, `cycle_write`, and `cycle_no_access` preserve the order of bus accesses and internal cycles.

Because of this ordering, a VRAM read may fail during drawing and work again in HBlank. An I/O write can also change a device while the instruction stream is still running, and DMA may get in the way of a CPU access.

### 2.3 Interrupt architecture: `IME`, `IE`, and `IF`

The five maskable interrupts are prioritized as follows:

| Priority | Source | Vector |
|---:|---|---:|
| 1 | VBlank | `0x0040` |
| 2 | LCD STAT | `0x0048` |
| 3 | Timer | `0x0050` |
| 4 | Serial | `0x0058` |
| 5 | Joypad | `0x0060` |

**`IF`** (`0xFF0F`) records which devices have requested service; **`IE`** (`0xFFFF`) enables individual sources; and **`IME`** (`gb->ime`) is the master CPU switch.

A request is pending when its bit is set in `IE & IF & 0x1F`. If `IME` is on, the CPU takes the highest-priority one. It leaves HALT if necessary, runs the interrupt-entry cycles, pushes the return address, clears the request, turns `IME` off, and jumps to the interrupt vector. `EI` is delayed through `ime_toggle`; `DI` disables `IME`, and `RETI` restores interrupt acceptance. HALT pauses instruction execution while clocks continue and can wake on an interrupt; SameBoy models the HALT bug. STOP is a deeper low-power state that can wake through joypad activity.

### 2.4 T-cycles, M-cycles, and shared timing

The basic timing unit is the T-cycle. Four T-cycles make up a conventional M-cycle. Some instructions, especially conditional branches and calls, take longer when the condition is met.

Time advances as the CPU performs both bus accesses and internal cycles. `GB_advance_cycles()` (`Core/timing.c`) clocks the divider/timer, APU, display, serial, and DMA logic. `TAC` selects a divider bit for TIMA's increment edge; overflow/reload is a state machine.

`cycle_read()` accounts for pending time before the access and schedules the next four-cycle step, so other hardware can run in between. Speed-mode conversion, double-speed alignment, and speed-switch countdown affect downstream clocks; the real time taken by an instruction or host call varies.

---

## 3. PPU (Pixel Processing Unit) Pipeline

### 3.1 Frame and scanline structure

The LCD output is 160×144 pixels. A frame takes 154 scanlines: `LY = 0–143` are visible, and lines `144–153` make up VBlank. `LY` (`0xFF44`) reports the line, `STAT` (`0xFF41`) the mode/status, and `LYC` (`0xFF45`) the comparison value; a match can request a STAT interrupt. SameBoy tracks display timing across each line.

### 3.2 PPU modes and access arbitration

| Mode | Name | Work performed | CPU memory access implications |
|---:|---|---|---|
| 2 | OAM Scan | Search OAM for objects for the next line. | OAM access is restricted. |
| 3 | Drawing / Transfer | Fetch tile/map data and produce visible pixels. | CPU VRAM and OAM access are blocked. |
| 0 | HBlank | Remaining interval after visible pixels transfer. | CPU can access VRAM and OAM, subject to DMA. |
| 1 | VBlank | Lines 144–153 after visible output. | VBlank interrupt is requested on entry. |

During Mode 2, the PPU checks the 40 OAM entries and can select up to 10 objects for the line. Mode 3 varies with scrolling, window activation, object fetches, and fetcher stalls; Mode 0 fills the remainder of the line and Mode 1 covers VBlank. At each transition, SameBoy updates `STAT`, the access-block flags, and interrupt state. It also accounts for model-specific behaviour around `LY`/`LYC`, STAT edges, and LCD enable/disable.

### 3.3 Tile data and tile maps

Both the background and window are built from 8×8 tiles. Their maps are selected from `0x9800–0x9BFF` or `0x9C00–0x9FFF`. `LCDC` (`0xFF40`) selects the map and tile-data mode: unsigned indices address from `0x8000`; signed indices use the `0x8800` arrangement around `0x9000`. `SCX`/`SCY` scroll; `WX`/`WY` position the window.

CGB VRAM bank 1 supplies map attributes for palette, tile-data bank, flipping, and priority. DMG `BGP`/`OBP0`/`OBP1` map 2-bit pixels to shades; CGB uses indexed palette RAM.

### 3.4 Background, window, sprites, and pixel output

The background is the scrolling tile layer. The window can take its place in the part of the screen selected by `WX` and `WY`. Sprites come from OAM and tile data, with attributes for palette, flipping, and priority. Pixel selection considers background/window data, any object pixel, object-behind-background state, and CGB tile priority; DMG and CGB ordering rules differ.

In Mode 3, tile-map data, attributes, and tile-row bytes are fetched into the background FIFO. Object pixels travel through a separate FIFO. The renderer consumes both, resolves priority, applies the palette, and writes the line. Window, scroll, and object fetches can stall pixel delivery.

There is also a faster batched Mode 3 path. SameBoy can use it when the timing allows; otherwise it processes the display cycle by cycle. `GB_display_run()` advances that state machine; completed pixels are made available through the output buffer or callback.

---

## 4. APU and Joypad I/O

### 4.1 Audio channels

Game Boy audio comes from four channels, each with its own controls:

| Channel | Type | Core behaviour |
|---|---|---|
| 1 | Pulse / square with sweep | Duty waveform, length, envelope, and frequency sweep. |
| 2 | Pulse / square | Duty waveform, length, and envelope; no channel-1 sweep. |
| 3 | Wave | Plays 32 four-bit samples stored in 16 bytes of wave RAM. |
| 4 | Noise | Uses an LFSR to produce pseudo-random output, with selectable width/period and envelope/length control. |

Registers `NR10–NR52` and wave RAM control the channels. Their timers advance the waveforms, while the length and envelope units affect how long a sound lasts and how its volume changes.

### 4.2 Frame sequencer and sample generation

The frame sequencer is responsible for clocking the length counters, sweep, and envelopes. `GB_apu_div_event()` ties sequencing to divider events; `GB_apu_run()` advances channels and supplies timestamped transitions for band-limited host-audio synthesis.

### 4.3 Joypad matrix and `P1` (`0xFF00`)

The joypad register, `P1/JOYP`, works as a small matrix. Bits 4 and 5 select which active-low row is being read:

- Direction row: Right, Left, Up, Down.
- Button row: A, B, Select, Start.

The low nibble gives the state of the selected row: `0` means pressed, and `1` means released. Selecting both rows combines their results. A transition on an input line can request the Joypad interrupt.

Input changes enter through `GB_set_key_state()`. `GB_update_joyp()` works out the low nibble for the selected row, while `GB_joypad_run()` handles delayed row switching and optional key-bounce timing. This keeps the usual write-select-then-read polling behaviour.

