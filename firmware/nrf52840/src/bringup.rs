//! Help for the first start on a board without a debugger (`--features
//! bringup`). Not for a keyboard in use.
//!
//! What happens since the last start is written as 32-bit words to four
//! flash pages behind the image, which the UF2 bootloader hands out again
//! in CURRENT.UF2. A panic, a hard fault, or six seconds without a computer
//! configuring the keyboard over USB each leave a record and restart into
//! the bootloader, so the next build can be copied without pressing reset.
//! (The watchdog cannot do that: its reset clears the request.)

use core::fmt::Write;
use core::sync::atomic::{
    AtomicU32,
    Ordering,
};

use cortex_m_rt::{
    exception,
    ExceptionFrame,
};
use embassy_nrf::{
    interrupt,
    pac,
};

use crate::BOOTLOADER_UF2;

/// Well behind the image, and inside what every bootloader tried so far
/// hands back: 0.6.0 on a nice!nano clone stops at 0xAD000.
const LOG: u32 = 0x000A_9000;
const PAGES: u32 = 4;
const WORDS: u32 = PAGES * 1024;

pub const START: u32 = 0xB007_0000;
pub const HANG: u32 = 0x57A1_1000;
pub const PANIC: u32 = 0xDEAD_0000;
pub const FAULT: u32 = 0xFA17_0000;
pub const NOTE: u32 = 0x7E57_0000;
pub const END: u32 = 0xE0D0_E0D0;

static NEXT: AtomicU32 = AtomicU32::new(WORDS);
static REACHED: AtomicU32 = AtomicU32::new(0);
pub static PASSES: AtomicU32 = AtomicU32::new(0);

fn nvmc_wait() {
    while !pac::NVMC.ready().read().ready() {}
}

/// Append a word to the record. Stops the processor for some 40 µs.
pub fn log(word: u32) {
    let next = NEXT.load(Ordering::Relaxed);
    if next >= WORDS {
        return;
    }
    NEXT.store(next + 1, Ordering::Relaxed);
    let nvmc = pac::NVMC;
    nvmc.config().write(|w| w.set_wen(pac::nvmc::vals::Wen::Wen));
    nvmc_wait();
    // SAFETY: an erased word inside the page kept for this.
    unsafe { core::ptr::write_volatile((LOG + 4 * next) as *mut u32, word) };
    nvmc_wait();
    nvmc.config().write(|w| w.set_wen(pac::nvmc::vals::Wen::Ren));
    nvmc_wait();
}

/// Note that a numbered point in the start-up was passed.
pub fn reached(point: u8) {
    let point = point & 31;
    if REACHED.fetch_or(1 << point, Ordering::Relaxed) & (1 << point) == 0 {
        log(0x9000_0000 | point as u32);
    }
}

/// Call first of all, before the radio scheduler owns the flash.
pub fn started() {
    // Start every run with an empty record; the last one was read from
    // the bootloader, which does not start the firmware in between.
    let nvmc = pac::NVMC;
    nvmc.config().write(|w| w.set_wen(pac::nvmc::vals::Wen::Een));
    nvmc_wait();
    for page in 0..PAGES {
        nvmc.erasepage().write_value(LOG + 4096 * page);
        nvmc_wait();
    }
    nvmc.config().write(|w| w.set_wen(pac::nvmc::vals::Wen::Ren));
    nvmc_wait();
    let next = 0;
    NEXT.store(next, Ordering::Relaxed);
    let power = pac::POWER;
    log(START | (power.resetreas().read().0 & 0xFFFF));
    power.resetreas().write(|w| w.0 = 0xFFFF_FFFF);

    // A timer of our own in place of the watchdog, above everything but the
    // radio scheduler. 16 MHz / 2^9 = 31250 Hz.
    let timer = pac::TIMER2;
    timer.tasks_stop().write_value(1);
    timer.tasks_clear().write_value(1);
    timer.bitmode().write(|w| w.set_bitmode(pac::timer::vals::Bitmode::_32bit));
    timer.prescaler().write(|w| w.set_prescaler(9));
    timer.cc(0).write_value(31250 * 6);
    timer.intenset().write(|w| w.set_compare(0, true));
    unsafe {
        let mut core = cortex_m::Peripherals::steal();
        core.NVIC.set_priority(pac::Interrupt::TIMER2, 1 << 5);
        cortex_m::peripheral::NVIC::unmask(pac::Interrupt::TIMER2);
    }
    timer.tasks_start().write_value(1);
}

fn bootloader() -> ! {
    log(END);
    pac::POWER.gpregret().write(|w| w.set_gpregret(BOOTLOADER_UF2));
    cortex_m::peripheral::SCB::sys_reset()
}

#[interrupt]
unsafe fn TIMER2() {
    pac::TIMER2.events_compare(0).write_value(0);
    pac::TIMER2.tasks_stop().write_value(1);
    if jmk_embassy::usb::configured() {
        log(0x600D_0000);
        return;
    }
    log(HANG);
    log(REACHED.load(Ordering::Relaxed));
    log(PASSES.load(Ordering::Relaxed));
    let scb = &*cortex_m::peripheral::SCB::PTR;
    let nvic = &*cortex_m::peripheral::NVIC::PTR;
    log(scb.icsr.read());
    log(nvic.iabr[0].read());
    log(nvic.iabr[1].read());
    log(nvic.ispr[0].read());
    log(nvic.ispr[1].read());
    log(nvic.iser[0].read());
    log(nvic.iser[1].read());
    log(pac::POWER.usbregstatus().read().0);
    log(pac::CLOCK.hfclkstat().read().0);
    log(pac::CLOCK.lfclkstat().read().0);
    log(pac::RTC1.counter().read().0);
    log(pac::WDT.runstatus().read().0);
    // The interrupted code's registers lie somewhere above; the addresses
    // among these words say where it was.
    let stack = cortex_m::register::msp::read() as *const u32;
    for index in 0..48 {
        log(core::ptr::read_volatile(stack.add(index)));
    }
    bootloader()
}

#[exception]
unsafe fn HardFault(frame: &ExceptionFrame) -> ! {
    log(FAULT);
    log(frame.pc());
    log(frame.lr());
    log((*cortex_m::peripheral::SCB::PTR).cfsr.read());
    log((*cortex_m::peripheral::SCB::PTR).bfar.read());
    bootloader()
}

struct Text {
    bytes: [u8; 160],
    len: usize,
}

impl Write for Text {
    fn write_str(&mut self, text: &str) -> core::fmt::Result {
        for &byte in text.as_bytes() {
            if self.len < self.bytes.len() {
                self.bytes[self.len] = byte;
                self.len += 1;
            }
        }
        Ok(())
    }
}

/// Put a line of text into the record.
pub fn note(args: core::fmt::Arguments) {
    let mut text = Text { bytes: [0; 160], len: 0 };
    let _ = text.write_fmt(args);
    log(NOTE | text.len as u32);
    for word in text.bytes[..text.len.next_multiple_of(4)].chunks(4) {
        log(u32::from_le_bytes([word[0], word[1], word[2], word[3]]));
    }
}

#[panic_handler]
fn panic(info: &core::panic::PanicInfo) -> ! {
    cortex_m::interrupt::disable();
    let mut text = Text { bytes: [0; 160], len: 0 };
    let _ = write!(text, "{}", info);
    log(PANIC | text.len as u32);
    for word in text.bytes[..text.len.next_multiple_of(4)].chunks(4) {
        log(u32::from_le_bytes([word[0], word[1], word[2], word[3]]));
    }
    bootloader()
}
