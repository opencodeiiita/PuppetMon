\##Game Boy Hardware Architecture



i explored the SameBoy v1.0.5 source code to understand how different parts of Game Boy hardware work together



\##1.Memory Map and System Bus



game boy has a 16 bit address bus which can access 64 KB of memory

0000-3FFF: lower ROM bank

4000-7FFF: switchable ROM bank

8000-9FFF: video RAM

A000-BFFF: external cartridge RAM

C000-DFFF: work RAM

E000-FDFF: echo RAM

FE00-FE9F: object Attribute Memory

FEA0-FEFF: unusable memory

FF00-FF7F: IO registers

FF80-FFFE: high RAM

FFFF: interrupt enable register

ROM stores game instructions and data. VRAM stores graphics data. WRAM stores temporary data used by the game. Echo RAM mirrors part of WRAM.



in memory.c, GB\_read\_memory and GB\_write\_memory handle memory operations.the read function uses read\_map\[addr >> 12] to select the correct memory handler.these functions also handle DMA conflicts and memory callbacks.



\## 2.Memory Bank Controllers



game Boy cannot access the whole cartridge at once because of its limited address space. MBC helps by switching between different memory banks

MBC1 supports ROM and RAM banking. It combines lower and higher bank bits to select the ROM bank

MBC3 supports ROM and RAM banking and also supports a real time clock in some cartridges

MBC5 uses a 9 bit ROM bank number and supports up to 512 ROM banks

i checked mbc.c where SameBoy handles different cartridge controllers and bank selection



\##3.SM83 CPU



game boy uses an 8 bit SM83 CPU

AF stores the accumulator and flags

BC and DE are general purpose register pairs

HL is also used for memory addressing

SP stores the stack pointer

PC stores the address of the next instruction



the CPU works using T cycles and M cycles. One M cycle contains four T cycles.

the interrupt addresses are

VBlank: 0040

STAT: 0048

Timer: 0050

Serial: 0058

Joypad: 0060



IME controls whether the CPU accepts interrupts. IE selects enabled interrupts and IF stores interrupt requests.



In sm83\_cpu.c, cycle\_read and cycle\_write perform timed memory operations. GB\_advance\_cycles updates other hardware according to CPU timing.



\##4.PPU



ppu is responsible for displaying graphics on the screen.game Boy has a screen resolution of 160 by 144 pixels

there are 154 scanlines in one frame.the first 144 are visible and the remaining 10 are used for VBlank

Mode 2 scans OAM and selects up to 10 sprites.

Mode 3 fetches and draws pixels.

Mode 0 is the horizontal blank period.

Mode 1 is the vertical blank period.



graphics are stored as 8 by 8 pixel tiles. Tile maps decide where these tiles appear on the screen. The background, window and sprites are combined based on their priority and transparency.

in display.c, fifo\_push\_bg\_row adds background pixels to the FIFO.fifo\_overlay\_object\_row handles sprite pixels and fifo\_pop removes pixels from the queue for rendering.

the final pixels are stored in the output framebuffer.



\##5.APU



APU handles the sound of game boy

Channel 1 generates pulse sound with frequency sweep.

Channel 2 generates pulse sound.

Channel 3 generates sound using wave RAM.

Channel 4 generates noise using an LFSR.



the frame sequencer runs at 512 Hz and controls length counters, volume envelopes and frequency sweep.

in apu.c, GB\_apu\_run handles audio processing.



\## 6. Joypad



The joypad register is located at FF00.

Bit 4 selects direction buttons and bit 5 selects action buttons.the lower four bits store button states.a zero means the selected button is pressed.

In joypad.c, GB\_update\_joyp updates the button states and compares them with the previous states.a falling edge can request a joypad interrupt.



\## 7.Hardware Synchronization



all hardware parts need to work together with correct timing.

in timing.c, GB\_advance\_cycles updates timers and calls GB\_apu\_run and GB\_display\_run.this keeps CPU, graphics and sound synchronized.



\## Source Files



packages/sameboy/Core/memory.c

packages/sameboy/Core/mbc.c

packages/sameboy/Core/sm83\_cpu.c

packages/sameboy/Core/display.c

packages/sameboy/Core/apu.c

packages/sameboy/Core/joypad.c

packages/sameboy/Core/timing.c



SameBoy version: v1.0.5

