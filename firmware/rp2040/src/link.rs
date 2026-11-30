//! The serial cable between two halves of a split keyboard.
//!
//! A cable with a wire for each direction runs on a UART where the chip has
//! one on that pin pair, and otherwise on the PIO, which reaches any pin:
//! see [`two_wires`]. Both run at [`TWO_WIRE_BAUD`], so either end may use
//! either. The RP2350 offers more UART pins than the RP2040. A cable with a
//! single data wire runs on any pin: see [`wire`]. Two wires are much
//! faster, and both halves can talk at once. A changed link configuration
//! is followed while the keyboard runs.

use embassy_futures::join::join;
use embassy_futures::select::{
    select,
    Either,
};
use embassy_rp::clocks::{
    clk_sys_freq,
    RoscRng,
};
use embassy_rp::gpio::{
    Level,
    Pull,
};
use embassy_rp::peripherals::{
    self,
    PIO1,
    UART0,
    UART1,
};
use embassy_rp::pio::program::{
    Assembler,
    InSource,
    JmpCondition,
    OutDestination,
    SetDestination,
    SideSet,
    WaitSource,
};
use embassy_rp::pio::{
    self,
    Direction,
    FifoJoin,
    Pio,
    ShiftConfig,
    ShiftDirection,
};
use embassy_rp::uart::{
    BufferedInterruptHandler,
    BufferedUart,
    Config,
    TxPin,
};
use embassy_rp::{
    bind_interrupts,
    pac,
    Peri,
};
use embassy_time::{
    with_timeout,
    Duration,
    Timer,
};
use fixed::types::U24F8;
use jmk_embassy::link::Queues;
use jmk_embassy::wiring::Wiring;
use jmk_proto::{
    LinkConfig,
    Pin,
};

bind_interrupts!(struct Irqs {
    UART0_IRQ => BufferedInterruptHandler<UART0>;
    UART1_IRQ => BufferedInterruptHandler<UART1>;
    PIO1_IRQ_0 => pio::InterruptHandler<PIO1>;
});

// `app/src/lib/cable.ts` has the same lists, to pick the wires of a cable.
#[cfg(not(feature = "rp235x"))]
mod ports {
    use super::Pin;
    pub const UART0_TX: &[Pin] = &[0, 12, 16, 28];
    pub const UART0_RX: &[Pin] = &[1, 13, 17, 29];
    pub const UART1_TX: &[Pin] = &[4, 8, 20, 24];
    pub const UART1_RX: &[Pin] = &[5, 9, 21, 25];
}
#[cfg(all(feature = "rp235x", not(feature = "rp235xb")))]
mod ports {
    use super::Pin;
    pub const UART0_TX: &[Pin] = &[0, 2, 12, 14, 16, 18, 28];
    pub const UART0_RX: &[Pin] = &[1, 3, 13, 15, 17, 19, 29];
    pub const UART1_TX: &[Pin] = &[4, 6, 8, 10, 20, 22, 24, 26];
    pub const UART1_RX: &[Pin] = &[5, 7, 9, 11, 21, 23, 25, 27];
}
#[cfg(feature = "rp235xb")]
mod ports {
    use super::Pin;
    pub const UART0_TX: &[Pin] = &[0, 2, 12, 14, 16, 18, 28, 30, 32, 34, 44, 46];
    pub const UART0_RX: &[Pin] = &[1, 3, 13, 15, 17, 19, 29, 31, 33, 35, 45, 47];
    pub const UART1_TX: &[Pin] = &[4, 6, 8, 10, 20, 22, 24, 26, 36, 38, 40, 42];
    pub const UART1_RX: &[Pin] = &[5, 7, 9, 11, 21, 23, 25, 27, 37, 39, 41, 43];
}
use ports::{
    UART0_RX,
    UART0_TX,
    UART1_RX,
    UART1_TX,
};

/// A cable with one wire cannot use the GPIOs from 32 up, which only the
/// RP2350B has: the PIO reaches them only when told to look at GPIO 16 to
/// 47 instead, and the driver does not carry that through for every use the
/// listener makes of the pin.
const WIRE_PINS: usize = if crate::pins::GPIO_COUNT < 32 { crate::pins::GPIO_COUNT } else { 32 };

/// Speed of a cable with two wires, as QMK runs the Svalboard's. Each wire
/// has one driver, which pulls it up as hard as down.
const TWO_WIRE_BAUD: u32 = 1_000_000;

pub fn supported(link: &LinkConfig) -> bool {
    match link {
        LinkConfig::Uart { tx, rx } => {
            tx != rx && (on_uart(*tx, *rx) || ((*tx as usize) < WIRE_PINS && (*rx as usize) < WIRE_PINS))
        }
        LinkConfig::Wire { pin } => (*pin as usize) < WIRE_PINS,
        LinkConfig::Ble { .. } => false,
    }
}

/// Whether one of the UARTs can send on `tx` and receive on `rx`.
fn on_uart(tx: Pin, rx: Pin) -> bool {
    (UART0_TX.contains(&tx) && UART0_RX.contains(&rx)) || (UART1_TX.contains(&tx) && UART1_RX.contains(&rx))
}

/// Run the cable on whichever pins are configured at the time, forever.
/// Nothing else may use the UARTs, this PIO, or those pins.
pub async fn run(wiring: &Wiring, queues: &Queues, mut pio: Peri<'static, PIO1>) -> ! {
    let mut bufs = ([0u8; 128], [0u8; 128]);
    let mut link = wiring.link().await;
    loop {
        let cable = async {
            match link {
                // Dropped with `cable`, which takes the pins off the PIO.
                Some(LinkConfig::Wire { pin }) => return wire(pio.reborrow(), pin, queues).await,
                Some(LinkConfig::Uart { tx, rx }) if !on_uart(tx, rx) => {
                    return two_wires(pio.reborrow(), tx, rx, queues).await
                }
                _ => {}
            }
            match link.and_then(|link| open(&link, &mut bufs)) {
                Some(uart) => {
                    let (tx, rx) = uart.split();
                    jmk_embassy::link::run(tx, rx, queues).await
                }
                None => core::future::pending().await,
            }
        };
        // Ends with a new setting; the UART is dropped with `cable`.
        let next = match select(cable, wiring.link()).await {
            Either::First(()) => link,
            Either::Second(next) => next,
        };
        // The driver leaves its pins on the UART. Take them off, or a UART
        // that moves to other pins keeps listening on the old ones too.
        if let Some(LinkConfig::Uart { tx, rx }) =
            link.filter(|link| matches!(link, LinkConfig::Uart { tx, rx } if on_uart(*tx, *rx)))
        {
            for pin in [tx, rx] {
                pac::IO_BANK0
                    .gpio(pin as usize)
                    .ctrl()
                    .write(|w| w.set_funcsel(pac::io::vals::Gpio0ctrlFuncsel::NULL as _));
            }
        }
        link = next;
    }
}

/// Claims the UART and the two pins. The UART returned before must be gone.
fn open(link: &LinkConfig, bufs: &mut ([u8; 128], [u8; 128])) -> Option<BufferedUart> {
    let LinkConfig::Uart { tx, rx } = *link else { return None };
    if !on_uart(tx, rx) {
        return None;
    }
    let mut config = Config::default();
    config.baudrate = TWO_WIRE_BAUD;

    // The driver wants pin types, the configuration has numbers: these
    // spell out the pins each UART can use.
    macro_rules! open {
        ($uart:ident, tx: [$($txn:literal $txp:ident),*], rx: [$($rxn:literal $rxp:ident),*]) => {{
            fn with_tx(
                tx: Peri<'static, impl TxPin<$uart>>,
                rx: Pin,
                bufs: &mut ([u8; 128], [u8; 128]),
                config: Config,
            ) -> Option<BufferedUart> {
                // SAFETY: see `open`; each arm claims the UART and one pin once.
                let uart = unsafe { peripherals::$uart::steal() };
                match rx {
                    $($rxn => Some(BufferedUart::new(
                        uart, tx, unsafe { peripherals::$rxp::steal() }, Irqs, &mut bufs.0, &mut bufs.1, config,
                    )),)*
                    _ => None,
                }
            }
            match tx {
                $($txn => with_tx(unsafe { peripherals::$txp::steal() }, rx, bufs, config),)*
                _ => None,
            }
        }};
    }
    // The same pins as in `ports`.
    #[cfg(not(feature = "rp235x"))]
    if UART0_TX.contains(&tx) {
        open!(UART0, tx: [0 PIN_0, 12 PIN_12, 16 PIN_16, 28 PIN_28], rx: [1 PIN_1, 13 PIN_13, 17 PIN_17, 29 PIN_29])
    } else {
        open!(UART1, tx: [4 PIN_4, 8 PIN_8, 20 PIN_20, 24 PIN_24], rx: [5 PIN_5, 9 PIN_9, 21 PIN_21, 25 PIN_25])
    }
    #[cfg(all(feature = "rp235x", not(feature = "rp235xb")))]
    if UART0_TX.contains(&tx) {
        open!(UART0,
            tx: [0 PIN_0, 2 PIN_2, 12 PIN_12, 14 PIN_14, 16 PIN_16, 18 PIN_18, 28 PIN_28],
            rx: [1 PIN_1, 3 PIN_3, 13 PIN_13, 15 PIN_15, 17 PIN_17, 19 PIN_19, 29 PIN_29])
    } else {
        open!(UART1,
            tx: [4 PIN_4, 6 PIN_6, 8 PIN_8, 10 PIN_10, 20 PIN_20, 22 PIN_22, 24 PIN_24, 26 PIN_26],
            rx: [5 PIN_5, 7 PIN_7, 9 PIN_9, 11 PIN_11, 21 PIN_21, 23 PIN_23, 25 PIN_25, 27 PIN_27])
    }
    #[cfg(feature = "rp235xb")]
    if UART0_TX.contains(&tx) {
        open!(UART0,
            tx: [0 PIN_0, 2 PIN_2, 12 PIN_12, 14 PIN_14, 16 PIN_16, 18 PIN_18, 28 PIN_28, 30 PIN_30, 32 PIN_32,
                34 PIN_34, 44 PIN_44, 46 PIN_46],
            rx: [1 PIN_1, 3 PIN_3, 13 PIN_13, 15 PIN_15, 17 PIN_17, 19 PIN_19, 29 PIN_29, 31 PIN_31, 33 PIN_33,
                35 PIN_35, 45 PIN_45, 47 PIN_47])
    } else {
        open!(UART1,
            tx: [4 PIN_4, 6 PIN_6, 8 PIN_8, 10 PIN_10, 20 PIN_20, 22 PIN_22, 24 PIN_24, 26 PIN_26, 36 PIN_36,
                38 PIN_38, 40 PIN_40, 42 PIN_42],
            rx: [5 PIN_5, 7 PIN_7, 9 PIN_9, 11 PIN_11, 21 PIN_21, 23 PIN_23, 25 PIN_25, 27 PIN_27, 37 PIN_37,
                39 PIN_39, 41 PIN_41, 43 PIN_43])
    }
}

// --- One wire -----------------------------------------------------------------

/// Slower than the UART: the wire is only ever pulled up by the weak
/// resistors inside the two chips, and needs time to rise.
const WIRE_BAUD: u32 = 57_600;
const WIRE_BYTE_US: u64 = 10 * 1_000_000 / WIRE_BAUD as u64;
/// The wire must have been quiet this long before this half talks: longer
/// than a byte, so one on its way is noticed.
const WIRE_QUIET_US: u64 = 3 * WIRE_BYTE_US;

/// Serial in both directions over one wire, forever.
///
/// Two PIO programs share the pin. The sender never drives the wire high: a
/// zero pulls it to ground, a one lets go and the pull-ups raise it. Both
/// halves talking at once therefore garble the bytes but cannot short the
/// pins against each other. To keep that rare, a half talks only after the
/// wire was quiet for a while, a different while every time, so two halves
/// that collided do not collide again. A garbled message fails its checksum
/// and the state it carried is sent again anyway.
async fn wire(pio: Peri<'_, PIO1>, pin: Pin, queues: &Queues) {
    let Pio { mut common, sm0: mut sender, sm1: mut listener, .. } = Pio::new(pio, Irqs);
    let Some(mut line) = claim(&mut common, pin) else { return core::future::pending().await };
    line.set_pull(Pull::Up);
    let divider = divider(WIRE_BAUD);

    // Sending. The pin's output is fixed at low and the program only
    // switches the pin between driving it and letting go, so it is handed
    // each byte inverted: a zero bit turns the driver on.
    let mut asm: Assembler<32> = Assembler::new_with_side_set(SideSet::new(true, 1, true));
    let mut bit = asm.label();
    // Stop bit, and where it waits for the next byte: let go.
    asm.pull_with_delay_and_side_set(false, true, 7, 0);
    // Start bit: pull low.
    asm.set_with_delay_and_side_set(SetDestination::X, 7, 7, 1);
    asm.bind(&mut bit);
    asm.out(OutDestination::PINDIRS, 1);
    asm.jmp_with_delay(JmpCondition::XDecNonZero, &mut bit, 6);
    let program = common.load_program(&asm.assemble_program());
    sender.set_pins(Level::Low, &[&line]);
    sender.set_pin_dirs(Direction::In, &[&line]);
    let mut config = pio::Config::default();
    config.set_out_pins(&[&line]);
    config.use_program(&program, &[&line]);
    config.clock_divider = divider;
    config.fifo_join = FifoJoin::TxOnly;
    config.shift_out = ShiftConfig { auto_fill: false, threshold: 32, direction: ShiftDirection::Right };
    sender.set_config(&config);
    sender.clear_fifos();
    sender.restart();
    sender.set_enable(true);

    listen(&mut common, &mut listener, &line, divider);

    let mut out = [0u8; 64];
    loop {
        // Until there is something to send, pass on what arrives.
        let len = loop {
            match select(queues.outgoing(&mut out), listener.rx().wait_pull()).await {
                Either::First(len) => break len,
                Either::Second(word) => queues.deliver(&[word as u8]),
            }
        };
        // Let the other half finish, and then some.
        loop {
            let quiet = WIRE_QUIET_US + 8 * RoscRng::next_u8() as u64;
            match with_timeout(Duration::from_micros(quiet), listener.rx().wait_pull()).await {
                Ok(word) => queues.deliver(&[word as u8]),
                Err(_) => break,
            }
        }
        for byte in &out[..len] {
            sender.tx().wait_push(!*byte as u32).await;
        }
        while !sender.tx().empty() {
            Timer::after_micros(WIRE_BYTE_US).await;
        }
        // The last byte is still on its way out.
        Timer::after_micros(2 * WIRE_BYTE_US).await;
        // The listener heard this half talk; none of that is news.
        while listener.rx().try_pull().is_some() {}
    }
}

/// Serial in both directions on two wires of the PIO's choosing, forever:
/// for pin pairs no UART reaches. Both directions run at once.
async fn two_wires(pio: Peri<'_, PIO1>, tx: Pin, rx: Pin, queues: &Queues) {
    let Pio { mut common, sm0: mut sender, sm1: mut listener, .. } = Pio::new(pio, Irqs);
    let (Some(out_pin), Some(mut in_pin)) = (claim(&mut common, tx), claim(&mut common, rx)) else {
        return core::future::pending().await;
    };
    // An unplugged cable reads as a quiet line, not as endless zeros.
    in_pin.set_pull(Pull::Up);
    let divider = divider(TWO_WIRE_BAUD);

    // Sending, as a UART does: a high stop bit, where it also waits for the
    // next byte, a low start bit, then eight bits, lowest first.
    let mut asm: Assembler<32> = Assembler::new_with_side_set(SideSet::new(true, 1, false));
    let mut bit = asm.label();
    asm.pull_with_delay_and_side_set(false, true, 7, 1);
    asm.set_with_delay_and_side_set(SetDestination::X, 7, 7, 0);
    asm.bind(&mut bit);
    asm.out(OutDestination::PINS, 1);
    asm.jmp_with_delay(JmpCondition::XDecNonZero, &mut bit, 6);
    let program = common.load_program(&asm.assemble_program());
    sender.set_pins(Level::High, &[&out_pin]);
    sender.set_pin_dirs(Direction::Out, &[&out_pin]);
    let mut config = pio::Config::default();
    config.set_out_pins(&[&out_pin]);
    config.use_program(&program, &[&out_pin]);
    config.clock_divider = divider;
    config.fifo_join = FifoJoin::TxOnly;
    config.shift_out = ShiftConfig { auto_fill: false, threshold: 32, direction: ShiftDirection::Right };
    sender.set_config(&config);
    sender.clear_fifos();
    sender.restart();
    sender.set_enable(true);

    listen(&mut common, &mut listener, &in_pin, divider);

    let send = async {
        let mut out = [0u8; 64];
        loop {
            let len = queues.outgoing(&mut out).await;
            for byte in &out[..len] {
                sender.tx().wait_push(*byte as u32).await;
            }
        }
    };
    // At this speed the listener's eight places fill in 80 µs, quicker
    // than a busy pass of the main loop: DMA moves every byte into a ring
    // the moment it arrives, and it is collected from there.
    let receive = async {
        let ring = RxRing::start(pac::PIO1.rxf(1).as_ptr() as u32);
        let mut read = 0usize;
        loop {
            Timer::after_micros(250).await;
            let written = ring.written();
            while read != written {
                let end = if written > read { written } else { RING };
                queues.deliver(ring.bytes(read, end));
                read = end % RING;
            }
            ring.keep_going();
        }
    };
    join(send, receive).await;
}

const RING: usize = 256;
/// A DMA channel no other driver uses.
const RX_DMA: usize = 1;

#[repr(C, align(256))]
struct Ring([u8; RING]);
static mut RX_BUF: Ring = Ring([0; RING]);

/// Bytes from the listener, written round and round into `RX_BUF` by DMA.
struct RxRing;

impl RxRing {
    fn start(fifo: u32) -> Self {
        let ch = pac::DMA.ch(RX_DMA);
        ch.ctrl_trig().write(|w| w.set_en(false));
        while ch.ctrl_trig().read().busy() {}
        ch.read_addr().write_value(fifo);
        ch.write_addr().write_value(core::ptr::addr_of_mut!(RX_BUF) as u32);
        Self::set_count();
        ch.ctrl_trig().write(|w| {
            w.set_treq_sel(pac::dma::vals::TreqSel::PIO1_RX1);
            w.set_data_size(pac::dma::vals::DataSize::SIZE_BYTE);
            w.set_incr_read(false);
            w.set_incr_write(true);
            // The write address wraps within the 256 bytes.
            w.set_ring_size(8);
            w.set_ring_sel(true);
            w.set_chain_to(RX_DMA as u8);
            w.set_irq_quiet(true);
            w.set_en(true);
        });
        Self
    }

    #[cfg(not(feature = "rp235x"))]
    fn set_count() {
        pac::DMA.ch(RX_DMA).trans_count().write_value(u32::MAX);
    }

    #[cfg(feature = "rp235x")]
    fn set_count() {
        pac::DMA.ch(RX_DMA).trans_count().write(|w| w.set_mode(pac::dma::vals::TransCountMode::ENDLESS));
    }

    /// Where the next byte will go.
    fn written(&self) -> usize {
        let at = pac::DMA.ch(RX_DMA).write_addr().read() as usize % RING;
        // What DMA wrote before this point must be read after it.
        core::sync::atomic::compiler_fence(core::sync::atomic::Ordering::SeqCst);
        at
    }

    fn bytes(&self, from: usize, to: usize) -> &[u8] {
        // SAFETY: DMA writes only after `written`; these bytes are done.
        let start = core::ptr::addr_of!(RX_BUF) as *const u8;
        unsafe { core::slice::from_raw_parts(start.add(from), to - from) }
    }

    /// The RP2040 counts down from 2³² bytes, which takes hours; start it
    /// again should it ever get there.
    fn keep_going(&self) {
        let ch = pac::DMA.ch(RX_DMA);
        if !ch.ctrl_trig().read().busy() {
            Self::set_count();
            ch.ctrl_trig().modify(|w| w.set_en(true));
        }
    }
}

impl Drop for RxRing {
    fn drop(&mut self) {
        pac::DMA.ch(RX_DMA).ctrl_trig().write(|w| w.set_en(false));
    }
}

/// Hand a GPIO to the PIO by its number. `None` if the chip has no such pin.
fn claim<'d>(common: &mut pio::Common<'d, PIO1>, pin: Pin) -> Option<pio::Pin<'d, PIO1>> {
    macro_rules! arms {
        ($($number:literal $name:ident),*) => {
            match pin {
                // SAFETY: the keyboard logic never touches the cable's pins
                // (it refuses a configuration that uses one twice).
                $($number => Some(common.make_pio_pin(unsafe { peripherals::$name::steal() })),)*
                _ => None,
            }
        };
    }
    crate::pins::each_gpio!(arms)
}

/// The PIO clock divider for eight cycles to a bit at `baud`, for both programs.
fn divider(baud: u32) -> U24F8 {
    U24F8::from_bits((clk_sys_freq() as u64 * 256 / (8 * baud as u64)) as u32)
}

/// Start the listener on `pin`.
fn listen<'d>(
    common: &mut pio::Common<'d, PIO1>,
    listener: &mut pio::StateMachine<'d, PIO1, 1>,
    pin: &pio::Pin<'d, PIO1>,
    divider: U24F8,
) {
    // Listening: wait for a start bit, take eight bits from the middle of
    // each, and keep the byte only if the stop bit is there.
    let mut asm: Assembler<32> = Assembler::new();
    let mut start = asm.label();
    let mut bit = asm.label();
    let mut good = asm.label();
    asm.bind(&mut start);
    asm.wait(0, WaitSource::PIN, 0, false);
    asm.set_with_delay(SetDestination::X, 7, 10);
    asm.bind(&mut bit);
    asm.r#in(InSource::PINS, 1);
    asm.jmp_with_delay(JmpCondition::XDecNonZero, &mut bit, 6);
    asm.jmp(JmpCondition::PinHigh, &mut good);
    // No stop bit: garbled, or the wire is held low. Wait until it is let go.
    asm.wait(1, WaitSource::PIN, 0, false);
    asm.jmp(JmpCondition::Always, &mut start);
    asm.bind(&mut good);
    asm.r#in(InSource::NULL, 24);
    // Not waiting for room: if nobody collects, bytes are lost, not the timing.
    asm.push(false, false);
    let program = common.load_program(&asm.assemble_program());
    let mut config = pio::Config::default();
    config.use_program(&program, &[]);
    config.set_in_pins(&[pin]);
    config.set_jmp_pin(pin);
    config.clock_divider = divider;
    config.fifo_join = FifoJoin::RxOnly;
    config.shift_in = ShiftConfig { auto_fill: false, threshold: 32, direction: ShiftDirection::Right };
    listener.set_config(&config);
    listener.clear_fifos();
    listener.restart();
    listener.set_enable(true);
}
