# Game Boy (DMG / CGB) & SameBoy v1.0.5 Architecture Notes

> **Target core:** `packages/sameboy` pinned at commit `ea667ad79aa28409f034b1fd6da7304e1844750d` (SameBoy v1.0.5).  
> **Scope:** Documentation only — no upstream SameBoy files were edited.

---

## 1. System Bus & Memory Map (`0x0000–0xFFFF`)

### The simple mental model
The Game Boy CPU only sees 64 KiB of address space (`0x0000` to `0xFFFF`), so every chip in the console and cartridge shares that one address bus. Some ranges point to real memory (like graphics RAM or work RAM), some are direct control knobs for hardware (I/O registers), and writing to the ROM range doesn't actually overwrite the game—it flips hardware switches inside the cartridge to swap which chunk of a larger ROM is visible.

### Full 16-bit Address Map

| Address Range | Size | Region | How It Behaves in Hardware & SameBoy |
| :--- | :--- | :--- | :--- |
| `0x0000–0x3FFF` | 16 KiB | **ROM Bank 0** | Usually locked to cartridge bank `0` (`read_rom`). In MBC1 Mode 1, `mbc_rom0_bank` shifts this window to `bank_high << 5` (`Core/mbc.c`). |
| `0x4000–0x7FFF` | 16 KiB | **ROM Bank X** | Switchable 16 KiB cartridge bank routed via `read_mbc_rom` (`Core/memory.c`). |
| `0x8000–0x9FFF` | 8 KiB | **VRAM** | Tile patterns (`0x8000–0x97FF`) and background/window tile maps (`0x9800–0x9FFF`). CGB has 2 switchable banks via `VBK` (`0xFF4F`). |
| `0xA000–0xBFFF` | 8 KiB | **External SRAM / RTC** | Cartridge RAM (often battery-backed) or MBC3 real-time clock registers (`read_mbc_ram` / `write_mbc_ram`). |
| `0xC000–0xCFFF` | 4 KiB | **WRAM Bank 0** | Fixed internal system RAM (`read_ram` / `write_ram`). |
| `0xD000–0xDFFF` | 4 KiB | **WRAM Bank X** | Fixed to bank 1 on DMG; switchable across banks 1–7 on CGB via `SVBK` (`0xFF70`) (`read_banked_ram` / `write_banked_ram`). |
| `0xE000–0xFDFF` | 7.5 KiB | **Echo RAM** | Mirrors `0xC000–0xDDFF`. In SameBoy, `0xEXXX` simply points to `read_ram` / `write_ram` just like `0xCXXX`. |
| `0xFE00–0xFE9F` | 160 B | **OAM** | Object Attribute Memory holding 40 sprite slots (4 bytes each). |
| `0xFEA0–0xFEFF` | 96 B | **Unusable** | Reserved gap; DMG/CGB hardware quirks apply if accessed. |
| `0xFF00–0xFF7F` | 128 B | **I/O Registers** | Memory-mapped hardware registers (joypad `0xFF00`, timers `0xFF04–0xFF07`, `IF` `0xFF0F`, APU `NR10–NR52`, PPU `LCDC`/`STAT`/`LY`/`SCX`/`SCY`). |
| `0xFF80–0xFFFE` | 127 B | **HRAM** | Fast internal High RAM (`gb->hram[addr - 0xFF80]`), still usable by the CPU while OAM DMA locks the main bus. |
| `0xFFFF` | 1 B | **IE Register** | Interrupt Enable mask (`gb->interrupt_enable`). |

### How SameBoy Routes Memory (`Core/memory.c`)
Instead of checking ranges with a long `if/else` chain on every byte access, SameBoy splits the 16-bit address space into 16 pages of 4 KiB each and indexes two lookup tables by the top nibble (`addr >> 12`):

```c
static read_function_t *const read_map[] = {
    read_rom,     read_rom,     read_rom,     read_rom,     /* 0x0000–0x3FFF */
    read_mbc_rom, read_mbc_rom, read_mbc_rom, read_mbc_rom, /* 0x4000–0x7FFF */
    read_vram,    read_vram,                                /* 0x8000–0x9FFF */
    read_mbc_ram, read_mbc_ram,                             /* 0xA000–0xBFFF */
    read_ram,     read_banked_ram,                          /* 0xC000–0xDFFF */
    read_ram,     read_high_memory,                         /* 0xE000–0xFFFF */
};
```

`GB_read_memory(gb, addr)` and `GB_write_memory(gb, addr, value)` wrap `read_map` / `write_map` with real hardware side effects:
- **OAM DMA Bus Locking:** While `GB_is_dma_active(gb)` is true (`dma_current_dest != 0xA1`), `is_addr_in_dma_use(gb, addr)` models bus contention so CPU reads/writes to the active bus return open-bus/DMA-corrupted values instead of letting code freely touch main memory.
- **Open-Bus Latch:** Bus writes below `0xFF00` update `gb->data_bus` and reset `gb->data_bus_decay_countdown`.
- **Hooks & Cheats:** Watchpoint checks, `GB_apply_cheat`, and `read_memory_callback` / `write_memory_callback` execute directly along this path.

### Memory Bank Controllers (`Core/mbc.c`)
Because games quickly outgrew 32 KiB, cartridges include an MBC chip identified by header byte `0x0147` (`GB_cart_defs[]`). Writing to `0x0000–0x7FFF` hits `write_mbc`, which updates mapper latches and calls `GB_update_mbc_mappings(gb)`:
- **MBC1 (`GB_MBC1`):** Combines a 5-bit `bank_low` and 2-bit `bank_high`. When `(mbc_rom_bank & 0x1F) == 0`, hardware cannot map bank 0 into `0x4000–0x7FFF`, so SameBoy increments `mbc_rom_bank` by 1 (turning `0x00`, `0x20`, `0x40`, `0x60` into `+1`). Mode `1` routes `bank_high` to `mbc_ram_bank` and `mbc_rom0_bank`. (`GB_MBC1M_WIRING` is also handled for 4-bit multicarts.)
- **MBC3 (`GB_MBC3`):** Uses a 7-bit ROM bank mask (`& 0x7F`, or 8-bit when `is_mbc30` is set), only bumping bank `0` to `1`. Setting `ram_bank` to `0x08–0x0C` exposes the cartridge's Real-Time Clock (RTC) registers instead of SRAM.
- **MBC5 (`GB_MBC5`):** Supports 9-bit ROM banking (`rom_bank_low | (rom_bank_high << 8)`, up to 512 banks / 8 MiB) without the bank-0 skip quirk, plus optional rumble motor bits on `ram_bank`.

---

## 2. SM83 CPU & Cycle-Accurate Timing

### The simple mental model
The Sharp SM83 is an 8-bit CPU running off a steady 4.19 MHz heartbeat. Rather than executing an entire instruction in one jump and guessing how much time passed, SameBoy ticks the rest of the hardware (screen, sound, timers, DMA) every single machine cycle *while* an instruction is reading or writing memory. That keeps mid-instruction timing bugs and hardware tricks faithful to real silicon.

### Registers & Flags (`Core/sm83_cpu.c`)
- **General-purpose pairs:** `AF` (Accumulator + Flags), `BC`, `DE`, `HL` (frequently used as a 16-bit memory pointer).
- **Control pointers:** `SP` (Stack Pointer, grows downward from HRAM/WRAM), `PC` (Program Counter).
- **Flags (`F` register, bits 7–4):** `Z` (Zero), `N` (Subtract, used for `DAA`), `H` (Half-Carry from bit 3 to bit 4), `C` (Carry).

### Interrupt Pipeline (`IME`, `IE`, `IF`)
Before fetching the next opcode in `GB_cpu_run`, SameBoy checks `(gb->interrupt_enable & gb->io_registers[GB_IO_IF] & 0x1F)` against `IME` (Interrupt Master Enable):
- **Priority order (Bit 0 → Bit 4):**
  1. Bit 0: **VBlank** → Vector `0x0040`
  2. Bit 1: **LCD STAT** → Vector `0x0048`
  3. Bit 2: **Timer (`TIMA` overflow)** → Vector `0x0050`
  4. Bit 3: **Serial** → Vector `0x0058`
  5. Bit 4: **Joypad** → Vector `0x0060`
- **Dispatch sequence:** Servicing an interrupt consumes 5 M-cycles (20 T-cycles), clears `IME`, pushes `PC` high then low byte onto the stack, clears the matching bit in `IF` (`0xFF0F`), and sets `PC = interrupt_bit * 8 + 0x40`.
- **Edge cases modeled in `sm83_cpu.c`:** `EI` takes effect one instruction *later* (`ime_toggle`), `RETI` sets `IME` immediately on return, and executing `HALT` with `IME == 0` while an enabled interrupt is already pending wakes the CPU without jumping to the vector (including the classic hardware **HALT bug** where `PC` fails to increment on the following fetch).

### T-Cycles, M-Cycles & Subsystem Sync (`Core/timing.c`)
- **Clocking:** The base crystal ticks at **4.194304 MHz** (**T-cycles**). One **M-cycle** = **4 T-cycles** (~1.048576 MHz). On CGB double-speed mode (`KEY1` at `0xFF4D`), the CPU and timers double to 8.388608 MHz while the PPU and APU keep their real-time rates.
- **Per-cycle stepping:** Every memory access or idle cycle inside `sm83_cpu.c` calls `GB_advance_cycles(gb, cycles)`, which immediately steps timers (`DIV`/`TIMA`), `GB_dma_run`, `GB_display_run`, `GB_apu_run`, and `GB_joypad_run` for those exact cycles before the next bus read or write happens.

---

## 3. PPU (Pixel Processing Unit) Pipeline

### The simple mental model
The Game Boy screen (`160 × 144` pixels) doesn't draw a whole frame at once. An electron-style scan sweeps row by row from `LY = 0` down to `143`, pulling 8-pixel tile slices from VRAM through two little pixel queues (Background and Sprites), then rests for 10 invisible lines (`144–153`) where games safely update graphics memory.

### Scanline Timing & PPU Modes (`Core/display.c`)
Each scanline takes **456 T-cycles**, and a full frame spans **154 scanlines** (`0–153`), totaling **70,224 T-cycles** (~59.7275 Hz):

| Mode | `STAT` Bits `1–0` | Duration (T-cycles) | Scanlines (`LY`) | What Happens & Bus Locks |
| :--- | :--- | :--- | :--- | :--- |
| **Mode 2 (OAM Scan)** | `10` | 80 cycles | `0–143` | Scans 40 OAM entries (2 cycles each) to pick up to **10** sprites intersecting `LY`. CPU is blocked from reading/writing OAM. |
| **Mode 3 (Drawing)** | `11` | ~172–289 cycles | `0–143` | Pixel fetcher & FIFOs shift 160 pixels out to the framebuffer. Length varies with `SCX % 8`, Window trigger, and sprite fetches. VRAM, OAM, and CGB palettes are locked (`oam_ppu_blocked`, `vram_read_blocked`). |
| **Mode 0 (HBlank)** | `00` | Remainder (to 456) | `0–143` | Horizontal blanking pause; VRAM/OAM unlock and CGB HDMA transfers one 16-byte block if enabled. |
| **Mode 1 (VBlank)** | `01` | 4,560 cycles (10 lines) | `144–153` | Vertical blanking period; fires the VBlank interrupt (`IF` bit 0) at `LY = 144` (`GB_display_vblank`). |

### Tiles, Background/Window, Sprites & Pixel FIFO
- **Tile format:** Every 8×8 tile is **16 bytes** (2 bytes per row, 2 bits per pixel = color indices `0–3`).
- **Tile Maps & Addressing:** `LCDC` (`0xFF40`) controls whether Background (`0x9800` or `0x9C00`) and Window (`WX`, `WY`) use unsigned `0x8000` addressing or signed `0x8800` addressing. `SCX`/`SCY` scroll the 256×256 background map.
- **Sprites (OAM):** Each 4-byte entry stores `Y`, `X`, `tile`, and `flags` (priority over BG colors `1–3`, X/Y flip, DMG palette `OBP0`/`OBP1` or CGB palette/VRAM bank).
- **Dual FIFOs (`bg_fifo` & `oam_fifo`):** In Mode 3, SameBoy's fetcher reads tile index → low bitplane → high bitplane and pushes 8 pixels via `fifo_push_bg_row` into `bg_fifo`, pausing when a sprite's `X` coordinate matches to blend `oam_fifo` pixels according to priority and transparency (color `0`). Finished pixels are encoded as RGBA values directly into `gb->screen` (`pixels`).

---

## 4. APU (Audio Processing Unit) & Joypad I/O

### APU Channels & Frame Sequencer (`Core/apu.c`, `Core/apu.h`)
The Game Boy mixes four hardware channels into stereo left/right output (`NR50` volume, `NR51` panning, `NR52` master enable):
1. **`GB_SQUARE_1` (`NR10–NR14`):** Pulse wave with variable duty cycle (12.5%, 25%, 50%, 75%), volume envelope, length timer, and frequency sweep (`NR10`).
2. **`GB_SQUARE_2` (`NR21–NR24`):** Identical pulse channel without frequency sweep.
3. **`GB_WAVE` (`NR30–NR34` + `0xFF30–0xFF3F`):** Plays 32 4-bit samples stored in 16 bytes of Wave RAM.
4. **`GB_NOISE` (`NR41–NR44`):** Pseudo-random noise generator built from a 15-bit (or 7-bit) Linear Feedback Shift Register (LFSR) + volume envelope.

**Frame Sequencer:** Driven by falling edges of bit 4 (or bit 5 in CGB double-speed) of the system `DIV` counter via `GB_apu_div_event`, ticking at **512 Hz** across an 8-step cycle:
- **256 Hz** (steps 0, 2, 4, 6): Clocks length counters.
- **128 Hz** (steps 2, 6): Clocks Channel 1 frequency sweep.
- **64 Hz** (step 7): Clocks volume envelopes.

### Joypad Matrix (`0xFF00` / `P1`, `Core/joypad.c`)
All 8 buttons share a single **active-low** (`0` = pressed, `1` = released) register `GB_IO_JOYP` (`0xFF00`), wired as a 2×4 diode matrix:
- Writing `0` to **Bit 4 (`P14`)** selects the **D-Pad** on bits `0–3`: Right (`0`), Left (`1`), Up (`2`), Down (`3`).
- Writing `0` to **Bit 5 (`P15`)** selects **Action buttons** on bits `0–3`: A (`0`), B (`1`), Select (`2`), Start (`3`).

Inside `GB_update_joyp(gb)` (`Core/joypad.c`), SameBoy updates the lower nibble whenever `joyp` selection changes or `GB_joypad_run` processes input changes—including enforcing `!gb->illegal_inputs_allowed` (blocking simultaneous Left+Right or Up+Down), optional mechanical button bounce (`key_bounce_timing`), and triggering the Joypad interrupt (`IF` bit 4) when any selected low nibble bit transitions from `1` to `0`.
