//! The chain of RGB lights (WS2812 and compatible).
//!
//! SPIM3 shapes the bits: at 4 MHz one byte is one bit of the chain, 0x70
//! (high for 750 ns) a one and 0x40 (250 ns) a zero, as ZMK drives the same
//! lights on the Glove80. EasyDMA sends the whole picture, so a picture goes
//! out with exact timing whatever else the chip is doing. A changed data pin
//! is followed while the keyboard runs.

use core::cell::RefCell;

use embassy_futures::select::{
    select,
    Either,
};
use embassy_nrf::gpio::AnyPin;
use embassy_nrf::peripherals::SPI3;
use embassy_nrf::{
    bind_interrupts,
    spim,
    Peri,
};
use embassy_sync::blocking_mutex::raw::CriticalSectionRawMutex;
use embassy_sync::blocking_mutex::Mutex;
use embassy_sync::signal::Signal;
use embassy_time::Timer;
use jmk_embassy::wiring::Wiring;
use jmk_proto::{
    Pin,
    MAX_LEDS,
};

bind_interrupts!(struct Irqs {
    SPIM3 => spim::InterruptHandler<SPI3>;
});

const ONE: u8 = 0x70;
const ZERO: u8 = 0x40;
/// A byte of the chain's bits per bit, eight per colour.
const BYTES_PER_LED: usize = 24;

struct Picture {
    colors: [[u8; 3]; MAX_LEDS],
    len: usize,
}

static PICTURE: Mutex<CriticalSectionRawMutex, RefCell<Picture>> =
    Mutex::new(RefCell::new(Picture { colors: [[0; 3]; MAX_LEDS], len: 0 }));
static FRESH: Signal<CriticalSectionRawMutex, ()> = Signal::new();

/// What goes down the wire, kept out of the task's stack.
static mut BITS: [u8; MAX_LEDS * BYTES_PER_LED] = [0; MAX_LEDS * BYTES_PER_LED];

/// Hand over the colours to send next, three bytes per light in the order
/// the chain wants them.
pub fn show(colors: &[[u8; 3]]) {
    PICTURE.lock(|picture| {
        let mut picture = picture.borrow_mut();
        picture.len = colors.len().min(MAX_LEDS);
        picture.colors[..colors.len().min(MAX_LEDS)].copy_from_slice(&colors[..colors.len().min(MAX_LEDS)]);
    });
    FRESH.signal(());
}

/// Send every picture handed to [`show`] down the chain, forever, on
/// whichever pin is configured at the time. Nothing else may use that pin
/// or SPIM3.
pub async fn run(mut spi: Peri<'static, SPI3>, wiring: &Wiring) -> ! {
    let mut pin = wiring.light().await;
    loop {
        // Ends with a new pin. The driver is dropped with it, and that lets
        // the old pin go.
        pin = match select(send(spi.reborrow(), pin), wiring.light()).await {
            Either::First(never) => match never {},
            Either::Second(pin) => pin,
        };
    }
}

async fn send(spi: Peri<'_, SPI3>, pin: Option<Pin>) -> core::convert::Infallible {
    let Some(pin) = pin.filter(|pin| *pin < 48) else {
        match core::future::pending::<core::convert::Infallible>().await {}
    };
    // SAFETY: the keyboard logic never touches the light pin (it refuses a
    // configuration that uses it twice), and this driver is the only one
    // that claims it.
    let data = unsafe { AnyPin::steal(pin) };
    let mut config = spim::Config::default();
    config.frequency = spim::Frequency::M4;
    config.mode = spim::MODE_0;
    // The line rests low between pictures.
    config.orc = 0;
    let mut spim = spim::Spim::new_txonly_nosck(spi, Irqs, data, config);
    // SAFETY: only this task uses the buffer, and only one runs.
    let bits = unsafe { &mut *core::ptr::addr_of_mut!(BITS) };
    // The picture of the moment goes out first: after a change of pin
    // nobody hands it over again.
    FRESH.signal(());
    loop {
        FRESH.wait().await;
        let len = PICTURE.lock(|picture| {
            let picture = picture.borrow();
            for (out, color) in bits.as_chunks_mut::<BYTES_PER_LED>().0.iter_mut().zip(&picture.colors[..picture.len]) {
                for (byte, part) in
                    out.iter_mut().zip(color.iter().flat_map(|part| (0..8).rev().map(move |bit| part >> bit & 1)))
                {
                    *byte = if part == 1 { ONE } else { ZERO };
                }
            }
            picture.len
        });
        let _ = spim.write_from_ram(&bits[..len * BYTES_PER_LED]).await;
        // The lights take the colours over once the line has been low for a
        // while.
        Timer::after_micros(300).await;
    }
}
