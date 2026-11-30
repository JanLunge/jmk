//! Battery level for the Bluetooth battery service.
//!
//! How the cell is measured is part of the configuration
//! ([`jmk_proto::Battery`]): the chip's VDDH pin, which a board whose
//! regulator runs from the cell sees directly, or a divider on an analog
//! pin, perhaps switched on by a second pin. One conversion of the
//! analog-to-digital converter a minute, driven through its registers: it
//! takes some 50 µs, and the pins belong to the pin table, not to a driver.

use core::sync::atomic::{
    AtomicU16,
    AtomicU8,
    Ordering,
};

use embassy_futures::select::{
    select,
    Either,
};
use embassy_nrf::pac;
use embassy_nrf::pac::saadc::vals::{
    ConfigMode,
    Gain,
    Psel,
    Refsel,
    Resp,
    Tacq,
    Val,
};
use embassy_time::{
    Duration,
    Timer,
};
use jmk_embassy::wiring::Wiring;
use jmk_proto::{
    Battery,
    BatteryLevel,
    Pin,
};

/// The level reported while no measurement is configured.
const UNMEASURED_PERCENT: u8 = 100;

/// No measurement yet, or none configured.
const UNKNOWN: u8 = u8::MAX;

/// This board's last measurement.
static LEVEL: AtomicU8 = AtomicU8::new(UNKNOWN);
static MILLIVOLTS: AtomicU16 = AtomicU16::new(0);
/// The other half's level as it reported it over the link.
static OTHER: AtomicU8 = AtomicU8::new(UNKNOWN);

/// Charge in percent for the Bluetooth battery service: the lower of the
/// two halves, so the one that runs out first is the one hosts see. Read
/// when a host connects and once a minute after.
pub fn level_percent() -> u8 {
    match LEVEL.load(Ordering::Relaxed).min(OTHER.load(Ordering::Relaxed)) {
        UNKNOWN => UNMEASURED_PERCENT,
        level => level,
    }
}

/// This board's battery as last measured, for the configurator and the
/// other half.
pub fn status() -> Option<BatteryLevel> {
    let percent = LEVEL.load(Ordering::Relaxed);
    (percent != UNKNOWN).then(|| BatteryLevel {
        percent,
        millivolts: MILLIVOLTS.load(Ordering::Relaxed),
        usb_power: pac::POWER.usbregstatus().read().vbusdetect(),
    })
}

/// What the other half last said about its battery.
pub fn set_other(level: Option<BatteryLevel>) {
    OTHER.store(level.map_or(UNKNOWN, |level| level.percent), Ordering::Relaxed);
}

/// Whether the battery can be measured this way on this chip: a divider
/// needs one of the analog pins.
pub fn supported(battery: &Battery) -> bool {
    match *battery {
        Battery::None | Battery::Vddh => true,
        Battery::Divider { pin, ratio_permille, .. } => analog_input(pin).is_some() && ratio_permille >= 1000,
    }
}

/// Measure as configured, now and once a minute, for as long as the
/// keyboard runs.
pub async fn run(wiring: &Wiring) -> ! {
    let mut battery = wiring.battery().await;
    #[cfg(feature = "bringup")]
    let mut noted = None;
    loop {
        let mv = millivolts(&battery);
        MILLIVOLTS.store(mv.unwrap_or(0).min(u16::MAX as u32) as u16, Ordering::Relaxed);
        let level = mv.map_or(UNKNOWN, percent);
        LEVEL.store(level, Ordering::Relaxed);
        // Only changes: once a minute would fill the record within hours.
        #[cfg(feature = "bringup")]
        if core::mem::replace(&mut noted, Some(level)) != Some(level) {
            crate::bringup::note(format_args!(
                "battery {:?}: {:?} mV, {} %; supply {} mV",
                battery,
                millivolts(&battery),
                level,
                convert(Psel::Vdd).max(0) as u32 * 3600 / 4096
            ));
        }
        if let Either::First(changed) = select(wiring.battery(), Timer::after(Duration::from_secs(60))).await {
            battery = changed;
        }
    }
}

/// Of a lithium cell: empty at 3.45 V, full at 4.2 V, nearly straight in
/// between (as ZMK reckons).
fn percent(mv: u32) -> u8 {
    match mv {
        4200.. => 100,
        0..=3450 => 0,
        _ => ((mv * 2) / 15 - 459) as u8,
    }
}

/// AIN0 to AIN7 are P0.02 to P0.05 and P0.28 to P0.31.
fn analog_input(pin: Pin) -> Option<Psel> {
    let ain = match pin {
        2..=5 => pin - 2,
        28..=31 => pin - 24,
        _ => return None,
    };
    Some(Psel::from_bits(ain + 1))
}

fn millivolts(battery: &Battery) -> Option<u32> {
    let (input, ratio_permille, enable) = match *battery {
        Battery::None => return None,
        Battery::Vddh => (Psel::Vddhdiv5, 5000, None),
        Battery::Divider { pin, ratio_permille, enable_low } => (analog_input(pin)?, ratio_permille as u32, enable_low),
    };
    if let Some(pin) = enable {
        drive_low(pin, true);
        // Let the divider's capacitor charge.
        cortex_m::asm::delay(64 * 100);
    }
    let raw = convert(input);
    if let Some(pin) = enable {
        drive_low(pin, false);
    }
    // 12 bits over 3.6 V (0.6 V reference, gain 1/6), in millivolts at the
    // pin, then at the cell.
    let at_pin = raw.max(0) as u32 * 3600 / 4096;
    Some(at_pin * ratio_permille / 1000)
}

/// Pull a pin low, or let it go again (disconnected input).
fn drive_low(pin: Pin, low: bool) {
    let (port, bit) = if pin < 32 { (pac::P0, pin as usize) } else { (pac::P1, pin as usize - 32) };
    if low {
        port.outclr().write(|w| w.set_pin(bit, true));
        port.dirset().write(|w| w.set_pin(bit, true));
    } else {
        port.dirclr().write(|w| w.set_pin(bit, true));
    }
}

/// One single-ended conversion, waited for without interrupts.
fn convert(input: Psel) -> i16 {
    let r = pac::SAADC;
    let mut result: i16 = 0;
    r.enable().write(|w| w.set_enable(true));
    r.resolution().write(|w| w.set_val(Val::_12bit));
    r.ch(0).pselp().write(|w| w.set_pselp(input));
    r.ch(0).config().write(|w| {
        w.set_refsel(Refsel::Internal);
        w.set_gain(Gain::Gain16);
        // Long enough for a divider of a few megaohms.
        w.set_tacq(Tacq::_40us);
        w.set_mode(ConfigMode::Se);
        w.set_resp(Resp::Bypass);
    });
    r.result().ptr().write_value(&mut result as *mut i16 as u32);
    r.result().maxcnt().write(|w| w.set_maxcnt(1));
    r.events_end().write_value(0);
    core::sync::atomic::compiler_fence(Ordering::SeqCst);
    r.tasks_start().write_value(1);
    r.tasks_sample().write_value(1);
    while r.events_end().read() == 0 {}
    r.events_end().write_value(0);
    r.tasks_stop().write_value(1);
    while r.events_stopped().read() == 0 {}
    r.events_stopped().write_value(0);
    r.ch(0).pselp().write(|w| w.set_pselp(Psel::Nc));
    r.enable().write(|w| w.set_enable(false));
    core::sync::atomic::compiler_fence(Ordering::SeqCst);
    result
}
