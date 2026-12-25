# Game Boy Hardware Notes

i went through the SameBoy v1.0.5 code this repo is pinned to and wrote down how each part of the Game Boy works internally. DMG is the original Game Boy and CGB is the Game Boy Color.

## 1. Memory Map

the CPU has a 16-bit address bus, so it can reach 64 KB. ROM, graphics, sound and even the buttons are all mapped somewhere in that range.

```
0000-3FFF  ROM, first bank
4000-7FFF  ROM, switchable bank
8000-9FFF  VRAM, tiles and tile maps
A000-BFFF  RAM inside the cartridge
C000-DFFF  WRAM, where the game keeps its variables
E000-FDFF  Echo RAM
FE00-FE9F  OAM, data for 40 sprites
FEA0-FEFF  not usable
FF00-FF7F  I/O registers
FF80-FFFE  HRAM
FFFF       interrupt enable register
```

i started with `GB_read_memory` in memory.c, since every read goes through it. It uses the top hex digit of the address (`addr >> 12`) as an index into `read_map`, a table of handler functions, so 8xxx ends up in `read_vram` and Cxxx in `read_ram`. Writes work the same way through `GB_write_memory` and `write_map`. Echo RAM isn't separate memory: Exxx points at the same `read_ram` as Cxxx, so it just mirrors WRAM.

OAM DMA complicates this a bit. While it's copying sprite data the CPU can't use that bus normally, so SameBoy checks for a conflict before it touches the table. On DMG the CPU gets the byte DMA is copying instead of the one it asked for. HRAM isn't affected, which is why games wait there until the copy is done.

## 2. Bank Switching

a lot of games don't fit in 32 KB, so their cartridges have an extra chip, the MBC, that swaps which part of ROM shows up at 4000-7FFF. Games pick a bank by writing to a ROM address. The write can't change ROM, so the MBC treats it as a command: `write_mbc` stores the value and `GB_update_mbc_mappings` in mbc.c turns it into a bank number.

MBC1 builds that number from 5 low bits and 2 high bits, and the high bits can be used for the RAM bank too. One thing i noticed in mbc.c is that if the low 5 bits are 0, SameBoy adds 1, so a game asking for bank 20 (hex) gets bank 21. MBC3 has a 7-bit bank number and only changes bank 0 to 1. Some MBC3 cartridges also have a real-time clock, which is read through the cartridge RAM area. MBC5 has a 9-bit bank number and doesn't have this rule at all, so even bank 0 can be mapped at 4000.

on all three, cartridge RAM stays off until the game writes 0A to 0000-1FFF.

## 3. SM83 CPU

there are eight 8-bit registers: A, F, B, C, D, E, H and L. They pair up as AF, BC, DE and HL, and F holds the flags (zero, subtract, half carry, carry). SP points to the stack and PC to the next instruction.

the clock runs at about 4.19 MHz. One tick is a T-cycle and four of them make an M-cycle, which is what it costs to read or write one byte. i looked at `cycle_read` in sm83_cpu.c, and SameBoy doesn't count that time straight away. It leaves 4 in `pending_cycles`, and the next access runs the rest of the hardware for that long before it does anything else. By the time the CPU reads a value, the PPU and timers have already caught up.

## 4. Interrupts

an interrupt makes the CPU drop what it's doing and jump to a fixed address.

```
VBlank  0040
STAT    0048
Timer   0050
Serial  0058
Joypad  0060
```

IF shows which ones have been requested, IE shows which ones the game wants, and IME is the master switch. `GB_cpu_run` checks IE against IF before each instruction. If there's a match and IME is on, it pushes PC to the stack, turns IME off and jumps. When two are waiting, the one higher in the list goes first.

`EI` takes effect one instruction late. `HALT` puts the CPU to sleep until an interrupt is pending, and it'll wake up even if IME is off.

## 5. PPU

the screen is 160x144 and gets drawn one line at a time. A frame has 154 lines (LY 0 to 153), but the last 10 aren't visible. That's VBlank, or mode 1. Each line takes 456 T-cycles, which works out to about 59.7 frames per second.

a visible line goes through the other three modes:

- mode 2, 80 cycles: scans OAM for sprites on this line, 10 at most
- mode 3, at least 172 cycles: draws the pixels
- mode 0, whatever's left: HBlank, a short gap before the next line

the PPU needs OAM in mode 2, and both OAM and VRAM in mode 3, so the CPU is locked out of them. Reading VRAM in mode 3 just returns FF, and that's why games usually update their graphics during VBlank. A game can also ask for the STAT interrupt when mode 0, 1 or 2 starts, or when LY matches LYC.

graphics are made of 8x8 tiles at 2 bits per pixel, so 16 bytes each. The background and window only store tile numbers, in 32x32 maps at 9800 and 9C00. LCDC bit 4 decides whether those numbers count up from 8000 or are signed around 9000.

i followed the pixels through display.c, and they don't go straight to the screen. There are two small FIFOs, one for the background and window and one for sprites. `fifo_push_bg_row` adds 8 background pixels at a time, `fifo_overlay_object_row` adds the sprite pixels, and `render_pixel_if_possible` takes one from each and decides which one ends up in the framebuffer.

sprite colour 0 is transparent. A sprite can also be set to go behind the background, and then it only shows where the background is colour 0. If two sprites overlap, DMG shows the one further left, while CGB shows whichever comes first in OAM.

## 6. APU

there are four sound channels:

- channel 1: pulse wave with a pitch sweep
- channel 2: pulse wave, no sweep
- channel 3: custom wave, 32 small samples stored at FF30-FF3F
- channel 4: noise from a shift register (LFSR)

slower changes go through the frame sequencer, which ticks 512 times a second. It updates sound length at 256 Hz, sweep at 128 Hz and volume at 64 Hz. i checked where it gets its clock from, and it doesn't have one of its own. A bit of the DIV counter triggers `GB_apu_div_event` in apu.c, so sound and the timer both run off the same counter.

## 7. Joypad

all 8 buttons share one register, FF00, and they're read four at a time. The game sets bit 4 low for the D-pad or bit 5 low for A, B, Select and Start, then reads the lower 4 bits. A pressed button reads as 0.

those bits are filled in by `GB_update_joyp` in joypad.c, which also requests the joypad interrupt if one of them goes from 1 to 0. It ignores Left while Right is held, and Down while Up is held, because opposite directions break a lot of games.

## 8. Keeping Everything in Sync

the CPU drives the rest of the hardware. After each step it calls `GB_advance_cycles` in timing.c with the number of cycles that have passed, and that moves the timers, joypad, sound, screen and DMA forward by the same amount. In CGB double speed mode the CPU and timers go twice as fast, but the screen and sound don't.

DIV counts up all the time, and TIMA goes up when one chosen bit of that counter drops to 0. When TIMA overflows, it's reloaded from TMA and the timer interrupt is requested.

## 9. For Puppet Mon

i also looked at how our player runs the game. It goes one frame at a time with `GB_run_frame`, which returns when VBlank starts. That's a good moment to apply a viewer's effect, since the frame is already drawn.

the address matters too. C000 is just a variable in WRAM, but a write to 2000 goes to the MBC and can switch the ROM bank, which could crash the game.

## Files

all of these are in `packages/sameboy/Core/`.

- memory.c and mbc.c: reads, writes and banks
- sm83_cpu.c: instructions and interrupts
- timing.c: timers and sync
- display.c: PPU
- apu.c: sound
- joypad.c: buttons
