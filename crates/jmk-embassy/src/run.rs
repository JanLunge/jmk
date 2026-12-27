//! The main loop: scan every millisecond, answer the configurator.

use embassy_futures::select::{
    select,
    Either,
};
use embassy_futures::yield_now;
use embassy_time::{
    Duration,
    Instant,
    Ticker,
    Timer,
};
use embedded_storage::nor_flash::NorFlash;
use heapless::Vec;
use jmk_core::{
    Millis,
    Output,
};
use jmk_device::{
    Device,
    HostState,
    Link,
    Pins,
    WakePlan,
};
use jmk_proto::frame::{
    self,
    Assembler,
};
use jmk_proto::{
    DeviceMessage,
    Error,
    Event,
    FoundSensor,
    Request,
    Response,
    MAX_POINTERS,
};

use crate::attachment_manager::Channels;
use crate::queue::ConfigQueues;
use crate::wiring::{
    ConfiguredOnI2c,
    Parts,
    Pointers,
    Wiring,
};

/// When a port may switch the chip off to save its battery.
pub struct Sleep {
    /// After this long without a key going down or up on either half, in
    /// place of the configured time: for trying sleep without waiting.
    pub after_ms: Option<Millis>,
    /// Whether it may now, e.g. not while it gets power over USB.
    pub allowed: fn() -> bool,
    /// Set the pins as the plan says and switch off; a key wakes the chip
    /// with a reset. Not called for wiring that cannot wake it.
    pub enter: fn(&WakePlan) -> !,
}

/// What differs from chip to chip around the main loop.
pub struct Chip<W: FnMut(), H: Fn() -> HostState> {
    /// Called on every pass, so a watchdog started by the port resets the
    /// chip if the loop stops and a hang never needs a hand on the board.
    /// Saving to flash blocks one pass for a few hundred milliseconds; the
    /// timeout must allow for that.
    pub feed_watchdog: W,
    /// What the computer is doing right now; of two connected halves the
    /// one with a computer types, also while it sleeps.
    pub host: H,
    /// Restart; true for the bootloader.
    pub reboot: fn(bool) -> !,
    /// With this the chip switches off when idle.
    pub sleep: Option<Sleep>,
}

/// Run the keyboard forever.
///
/// The port's tasks for the cable and the lights must run next to this one
/// in the same `join`, and follow `wiring` as described there.
pub async fn run<P: Pins, F: NorFlash>(
    device: &mut Device<'_, P, F>,
    mut out: impl Output,
    mut link: impl Link,
    config: &ConfigQueues,
    wiring: &Wiring,
    channels: &impl Channels,
    chip: Chip<impl FnMut(), impl Fn() -> HostState>,
) -> ! {
    let Chip { mut feed_watchdog, host, reboot, sleep } = chip;
    let send = |message: &DeviceMessage| {
        // If the configurator is not reading, messages are dropped and it
        // has to ask again.
        let _ = frame::encode(message, |report| {
            let _ = config.to_host.try_send(*report);
        });
    };
    let mut ticker = Ticker::every(Duration::from_millis(1));
    let mut assembler = Assembler::new();
    let mut reboot_at: Option<(Instant, bool)> = None;
    let pointers = |device: &Device<'_, P, F>| -> Pointers { device.pointers().iter().cloned().collect() };
    wiring.set_link(device.hardware().split.link());
    wiring.set_light(device.lighting().pin);
    let parts = |device: &Device<'_, P, F>| Parts { pointers: pointers(device), display: device.display().cloned() };
    wiring.set_parts(parts(device));
    let mut wired = (device.hardware().split.link(), device.lighting().pin);
    // The pointers and the display as the drivers were last set up with them.
    let mut running = parts(device);
    wiring.set_battery(device.power().battery);
    let mut battery = device.power().battery;
    // The number of the next log message to send, while someone listens.
    let mut log_from: Option<u32> = None;
    // A search has yet to answer the last request.
    let mut usb_waits = false;
    let (major, minor, patch) = jmk_proto::FIRMWARE_VERSION;
    log::info!("firmware {major}.{minor}.{patch} started, protocol {}", jmk_proto::PROTOCOL_VERSION);
    loop {
        feed_watchdog();
        // If a pass overruns its millisecond the ticker is ready again at
        // once; yielding keeps USB and the other futures running.
        yield_now().await;
        // A waiting request goes first: with a slow scan (sensor keys that
        // need long to settle) the ticker is always ready, and the
        // configurator would never get an answer.
        let next = if usb_waits {
            // Replies carry no number: the configurator takes the next one for
            // the answer, so other requests wait until the search is done.
            ticker.next().await;
            Either::Second(())
        } else {
            select(config.from_host.receive(), ticker.next()).await
        };
        // Before the next request: it may wire one of them to a key, or
        // search them for a trackpad.
        if wiring.take_pins_freed() {
            device.claim_pins();
        }
        match next {
            Either::Second(()) => {
                let now = Instant::now();
                device.set_host(host());
                device.set_locks(crate::usb::locks());
                device.set_fine_wheel(crate::usb::fine_wheel());
                read_channels(device, channels, now.as_millis());
                if let Some(found) = wiring.take_found_on_buses() {
                    device.add_found_on_buses(found);
                }
                device.poll(now.as_millis(), &mut out, &mut link, |event| send(&DeviceMessage::Event(event)));
                update_display(device, channels);
                if let Some(answer) = device.take_search_answer() {
                    usb_waits = false;
                    send(&DeviceMessage::Response(answer));
                }
                if let Some((at, bootloader)) = reboot_at {
                    if now >= at {
                        reboot(bootloader);
                    }
                }
                if let Some(sleep) = &sleep {
                    let configured = device.power().sleep_after_min as Millis * 60_000;
                    let after = sleep.after_ms.unwrap_or(configured);
                    if after != 0 && device.idle_ms() >= after && device.keys_released() && (sleep.allowed)() {
                        if let Some(plan) = device.wake_plan() {
                            device.before_sleep();
                            (sleep.enter)(&plan);
                        }
                    }
                }
                // Only while nothing else waits to go to the computer, so a
                // log message never takes room a reply needs.
                if let (Some(from), true) = (&mut log_from, config.to_host.is_empty()) {
                    if let Some(entry) = crate::logger::entry(*from) {
                        *from = entry.seq.wrapping_add(1);
                        send(&DeviceMessage::Event(Event::Log {
                            seq: entry.seq,
                            level: entry.level,
                            text: entry.text,
                        }));
                    }
                }
            }
            Either::First(report) => {
                let Some(request) = assembler.push::<Request>(&report) else { continue };
                let response = match request {
                    Ok(Request::WatchLog(on)) => {
                        log_from = on.then_some(0);
                        Response::Ok
                    }
                    Ok(Request::FindSensors) => match device.search_for_usb() {
                        Ok(()) => {
                            usb_waits = true;
                            continue;
                        }
                        Err(error) => Response::Error(error),
                    },
                    Ok(request) => device.handle(request, &mut out),
                    Err(_) => Response::Error(Error::Malformed),
                };
                send(&DeviceMessage::Response(response));
            }
        }
        // A request changes these, from the computer or passed on by the
        // other half over the cable.
        if device.power().battery != battery {
            battery = device.power().battery;
            wiring.set_battery(battery);
        }
        let now = (device.hardware().split.link(), device.lighting().pin);
        if now != wired {
            if now.0 != wired.0 {
                wiring.set_link(now.0);
            }
            if now.1 != wired.1 {
                // The chain on the old pin keeps its colours: it gets dark
                // ones while its driver still has it. A whole chain goes
                // out in under 6 ms, after the one that may be on its way.
                if device.darken_lights() {
                    Timer::after_millis(15).await;
                }
                wiring.set_light(now.1);
            }
            wired = now;
            // The drivers let go of their old pins during this
            // pause. One of them may be wired to a key now.
            yield_now().await;
            device.claim_pins();
        }
        let current = parts(device);
        let parts_changed = running != current;
        if parts_changed {
            wiring.set_parts(current.clone());
        }
        // New parts end a search on the buses, so it starts over.
        if device.take_search_started() || parts_changed && device.searching() {
            wiring.search_buses(configured_on_i2c(device));
        }
        running = current;
        if let Some(bootloader) = device.take_reboot() {
            // Give the reply time to reach the host, or the other half, first.
            reboot_at = Some((Instant::now() + Duration::from_millis(100), bootloader));
        }
    }
}

/// The configured pointers and display that are on I2C.
fn configured_on_i2c<P: Pins, F: NorFlash>(device: &Device<'_, P, F>) -> ConfiguredOnI2c {
    let mut configured = Vec::new();
    for pointer in device.pointers() {
        if let (Some((sda, scl)), Some(address)) = (pointer.wiring.i2c(), pointer.wiring.address()) {
            let _ = configured.push(FoundSensor { address, sda, scl });
        }
    }
    if let Some(display) = device.display() {
        if let Some((sda, scl)) = display.i2c() {
            let _ = configured.push(FoundSensor { address: display.address, sda, scl });
        }
    }
    configured
}

/// Hand the device what its pointing devices saw since the last time.
fn read_channels<P: Pins, F: NorFlash>(device: &mut Device<'_, P, F>, channels: &impl Channels, now: Millis) {
    let mut found = [false; MAX_POINTERS];
    for (index, found) in found.iter_mut().enumerate() {
        let Some(channel) = device.pointers().get(index).and_then(|pointer| channels.pointer_channel_for(pointer))
        else {
            continue;
        };
        *found = channel.found();
        channel.hand_over(device, index, now);
    }
    device.set_found(found);
}

/// Hand the display what it is to show, and the device whether it answers.
fn update_display<P: Pins, F: NorFlash>(device: &mut Device<'_, P, F>, channels: &impl Channels) {
    let channel = device.display().and_then(|display| channels.display_channel_for(display));
    if let Some(channel) = &channel {
        channel.set_screen(device.screen());
        channel.set_picture(device.picture_revision(), device.display_picture());
    }
    device.set_display_found(channel.is_some_and(|channel| channel.found()));
}

#[cfg(test)]
mod tests {
    use core::cell::{
        Cell,
        RefCell,
    };
    use core::future::Future;

    use embassy_futures::block_on;
    use embassy_futures::join::join;
    use embassy_futures::select::select4;
    use embedded_hal_async::i2c::{
        ErrorKind,
        ErrorType as I2cErrorType,
        I2c,
        Operation,
    };
    use embedded_storage::nor_flash::{
        ErrorType as FlashErrorType,
        NorFlashErrorKind,
        ReadNorFlash,
    };
    use jmk_core::KeyboardReport;
    use jmk_device::{
        Board,
        Config,
        Pull,
        Storage,
    };
    use jmk_proto::{
        Bus,
        Chip as PointerChip,
        DisplayConfig,
        HardwareConfig,
        I2cPins,
        LinkConfig,
        Mcu,
        Pin,
        Pointer,
        PointerSetting,
        PointerWiring,
        SpiPins,
        SplitConfig,
    };

    use super::*;
    use crate::attachment_manager::{
        self,
        AttachmentManager,
    };
    use crate::buses::Buses;
    use crate::link::Queues;
    use crate::pointers::PointerPort;
    use crate::spi::{
        Mode,
        Spi,
    };

    const PINS: usize = 8;

    /// What a pin of the chip is connected to.
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Connected {
        /// To the scan, which reads keys.
        ToKeys,
        ToI2c,
        /// To nothing, as the RP2040 leaves a pin that a driver let go of.
        ToNothing,
    }

    /// The pins of a chip, as the main loop and the drivers share them.
    struct ChipPins {
        connected: RefCell<[Connected; PINS]>,
        /// How often an I2C bus was opened: once each time a trackpad alone
        /// on it starts.
        buses_opened: Cell<usize>,
        /// The address at which a display answers on every bus.
        display: Cell<Option<u8>>,
        /// How long an I2C bus takes to notice that nothing answers.
        no_answer: Cell<Duration>,
        /// How often the address of a Cirque trackpad was asked. No test has one.
        cirque_asked: Cell<usize>,
        /// How often the main loop went round.
        passes: Cell<usize>,
    }

    impl ChipPins {
        fn new() -> Self {
            Self {
                connected: RefCell::new([Connected::ToKeys; PINS]),
                buses_opened: Cell::new(0),
                display: Cell::new(None),
                no_answer: Cell::new(Duration::from_ticks(0)),
                cirque_asked: Cell::new(0),
                passes: Cell::new(0),
            }
        }

        fn connect(&self, pins: I2cPins, to: Connected) {
            let mut connected = self.connected.borrow_mut();
            connected[pins.sda as usize] = to;
            connected[pins.scl as usize] = to;
        }

        /// What the data and the clock pin are connected to.
        fn of(&self, pins: I2cPins) -> [Connected; 2] {
            let connected = self.connected.borrow();
            [connected[pins.sda as usize], connected[pins.scl as usize]]
        }
    }

    impl Pins for &ChipPins {
        fn usable(&self) -> u64 {
            (1 << PINS) - 1
        }
        fn input(&mut self, _: Pin, _: Pull) {}
        fn drive_low(&mut self, _: Pin) {}
        fn drive_high(&mut self, _: Pin) {}
        fn read(&mut self, _: Pin) -> bool {
            true
        }
        fn reclaim(&mut self) {
            for pin in self.connected.borrow_mut().iter_mut().filter(|pin| **pin == Connected::ToNothing) {
                *pin = Connected::ToKeys;
            }
        }
        fn settle(&mut self) {}
        fn i2c_pins(&self) -> Option<(u64, u64)> {
            Some((0b0101_0101, 0b1010_1010))
        }
        fn supports_link(&self, _: &LinkConfig) -> bool {
            true
        }
    }

    impl<'a> PointerPort for &'a ChipPins {
        type SpiDevice = NoSpi;
        type I2c = EmptyBus<'a>;
        fn open_spi(&mut self, _: SpiPins, _: Mode) -> NoSpi {
            unreachable!("no test has an SPI device")
        }
        fn open_i2c(&mut self, sda: Pin, scl: Pin) -> Option<EmptyBus<'a>> {
            let pins = I2cPins { sda, scl };
            self.connect(pins, Connected::ToI2c);
            self.buses_opened.set(self.buses_opened.get() + 1);
            Some(EmptyBus { chip: self, pins })
        }
    }

    /// An I2C bus on which nothing but the display answers. It has its pins until it is dropped.
    struct EmptyBus<'a> {
        chip: &'a ChipPins,
        pins: I2cPins,
    }

    impl Drop for EmptyBus<'_> {
        fn drop(&mut self) {
            self.chip.connect(self.pins, Connected::ToNothing);
        }
    }

    impl I2cErrorType for EmptyBus<'_> {
        type Error = ErrorKind;
    }

    impl I2c for EmptyBus<'_> {
        async fn transaction(&mut self, address: u8, operations: &mut [Operation<'_>]) -> Result<(), ErrorKind> {
            if Some(address) == PointerChip::Cirque.address() {
                self.chip.cirque_asked.set(self.chip.cirque_asked.get() + 1);
            }
            if self.chip.display.get() != Some(address) {
                Timer::after(self.chip.no_answer.get()).await;
                return Err(ErrorKind::Other);
            }
            for operation in operations {
                if let Operation::Read(bytes) = operation {
                    bytes.fill(0x68);
                }
            }
            Ok(())
        }
    }

    struct NoSpi;

    impl Spi for NoSpi {
        fn select(&mut self, _: bool) {}
        fn exchange(&mut self, _: u8) -> u8 {
            0
        }
    }

    /// Flash that has nothing saved and forgets what is written to it. Two
    /// halves save which keymap they agreed on.
    struct EmptyFlash;

    impl FlashErrorType for EmptyFlash {
        type Error = NorFlashErrorKind;
    }

    impl ReadNorFlash for EmptyFlash {
        const READ_SIZE: usize = 1;
        fn read(&mut self, _: u32, bytes: &mut [u8]) -> Result<(), NorFlashErrorKind> {
            bytes.fill(0xFF);
            Ok(())
        }
        fn capacity(&self) -> usize {
            64 * 1024
        }
    }

    impl NorFlash for EmptyFlash {
        const WRITE_SIZE: usize = 4;
        const ERASE_SIZE: usize = 4096;
        fn erase(&mut self, _: u32, _: u32) -> Result<(), NorFlashErrorKind> {
            Ok(())
        }
        fn write(&mut self, _: u32, _: &[u8]) -> Result<(), NorFlashErrorKind> {
            Ok(())
        }
    }

    struct NoComputer;

    impl Output for NoComputer {
        fn keyboard(&mut self, _: &KeyboardReport) {}
    }

    /// Run the main loop next to the drivers of the attachments, as a port does.
    async fn keyboard(chip: &ChipPins, config: &ConfigQueues, link: impl Link, uid: [u8; 8]) {
        let storage = Storage::new(EmptyFlash, 0, Box::leak(Box::new([0; 16 * 1024])));
        let board = Board { mcu: Mcu::Simulated, firmware: (0, 0, 0), uid };
        let mut settings = Box::new(Config::new());
        let mut device = Device::new(board, chip, storage, &mut settings);
        let wiring = Wiring::new();
        let around = Chip {
            feed_watchdog: || chip.passes.set(chip.passes.get() + 1),
            host: || HostState::Away,
            reboot: |_| unreachable!("no test restarts the chip"),
            sleep: None,
        };
        let buses = Buses::new(chip);
        let attachment_manager = AttachmentManager::new(&buses);
        select(
            run(&mut device, NoComputer, link, config, &wiring, &attachment_manager, around),
            attachment_manager::run(&wiring, &attachment_manager),
        )
        .await;
    }

    /// Run a keyboard until `test` is done.
    fn run_with(chip: &ChipPins, config: &ConfigQueues, test: impl Future<Output = ()>) {
        block_on(select(keyboard(chip, config, (), [0; 8]), test));
    }

    /// Carry what one half sends to the other.
    async fn cable(from: &Queues, to: &Queues) {
        let mut buf = [0; 64];
        loop {
            let len = from.outgoing(&mut buf).await;
            to.deliver(&buf[..len]);
        }
    }

    async fn send_request(config: &ConfigQueues, request: &Request) {
        // A frame takes at least this long over USB.
        Timer::after_millis(1).await;
        let mut frames = std::vec::Vec::new();
        frame::encode(request, |frame| frames.push(*frame)).unwrap();
        for frame in frames {
            config.from_usb(frame).await;
        }
    }

    async fn next_message(config: &ConfigQueues) -> DeviceMessage {
        let mut assembler = Assembler::new();
        loop {
            if let Some(Ok(message)) = assembler.push(&config.next_for_usb().await) {
                return message;
            }
        }
    }

    async fn next_response(config: &ConfigQueues) -> Response {
        loop {
            if let DeviceMessage::Response(response) = next_message(config).await {
                return response;
            }
        }
    }

    /// Send a request as the app does, and wait for the answer.
    async fn ask(config: &ConfigQueues, request: Request) -> Response {
        send_request(config, &request).await;
        next_response(config).await
    }

    /// Pass a request on to the other half as the app does, and wait for the
    /// answer.
    async fn ask_other_half(config: &ConfigQueues, request: Request) -> Response {
        let mut buf = [0; jmk_proto::MAX_PEER_MESSAGE];
        let bytes = postcard::to_slice(&request, &mut buf).unwrap().iter().copied().collect();
        assert_eq!(ask(config, Request::Peer(bytes)).await, Response::Ok);
        loop {
            if let DeviceMessage::Event(Event::Peer(bytes)) = next_message(config).await {
                if let Ok(DeviceMessage::Response(response)) = postcard::from_bytes(&bytes) {
                    return response;
                }
            }
        }
    }

    /// Add a trackpad, on whose bus a display answers.
    async fn add_trackpad_beside_a_display(chip: &ChipPins, config: &ConfigQueues) {
        chip.display.set(Some(0x3C));
        let trackpad = Pointer::new(PointerWiring::new(PointerChip::Iqs5xx, Bus::I2c(I2cPins { sda: 2, scl: 3 })));
        assert_eq!(ask(config, Request::SetPointers([trackpad].into_iter().collect())).await, Response::Ok);
        ask(config, Request::GetPointers).await;
    }

    fn the_display() -> Response {
        Response::Sensors([FoundSensor { address: 0x3C, sda: 2, scl: 3 }].into_iter().collect())
    }

    #[test]
    fn the_pins_of_a_removed_trackpad_can_be_used_again() {
        let chip = ChipPins::new();
        let config = ConfigQueues::new();
        run_with(&chip, &config, async {
            let pins = I2cPins { sda: 2, scl: 3 };
            let trackpad = Pointer::new(PointerWiring::new(PointerChip::Iqs5xx, Bus::I2c(pins)));
            assert_eq!(ask(&config, Request::SetPointers([trackpad].into_iter().collect())).await, Response::Ok);
            // An answer goes out before the drivers hear of the change. By
            // the next one they have.
            ask(&config, Request::GetPointers).await;
            assert_eq!(chip.of(pins), [Connected::ToI2c; 2]);

            assert_eq!(ask(&config, Request::SetPointers([].into_iter().collect())).await, Response::Ok);
            ask(&config, Request::GetPointers).await;
            assert_eq!(chip.of(pins), [Connected::ToKeys; 2]);
        });
    }

    #[test]
    fn a_display_on_the_bus_of_a_trackpad_is_found() {
        let chip = ChipPins::new();
        let config = ConfigQueues::new();
        run_with(&chip, &config, async {
            add_trackpad_beside_a_display(&chip, &config).await;
            assert_eq!(ask(&config, Request::FindSensors).await, the_display());

            assert_eq!(ask(&config, Request::SetDisplay(Some(DisplayConfig::new(2, 3)))).await, Response::Ok);
            assert_eq!(ask(&config, Request::FindSensors).await, Response::Sensors(Vec::new()));
        });
        // The trackpad kept its bus, and the display shares it.
        assert_eq!(chip.buses_opened.get(), 1);
    }

    #[test]
    fn the_keyboard_keeps_running_during_a_search() {
        let chip = ChipPins::new();
        let config = ConfigQueues::new();
        run_with(&chip, &config, async {
            add_trackpad_beside_a_display(&chip, &config).await;
            chip.no_answer.set(Duration::from_millis(20));
            let before = chip.passes.get();
            assert_eq!(ask(&config, Request::FindSensors).await, the_display());
            let passes = chip.passes.get() - before;
            assert!(passes > 50, "{passes} passes");
        });
    }

    #[test]
    fn a_request_during_a_search_is_answered_after_it() {
        let chip = ChipPins::new();
        let config = ConfigQueues::new();
        run_with(&chip, &config, async {
            add_trackpad_beside_a_display(&chip, &config).await;
            send_request(&config, &Request::FindSensors).await;
            send_request(&config, &Request::GetDisplay).await;
            assert_eq!(next_response(&config).await, the_display());
            assert!(matches!(next_response(&config).await, Response::Display(_)));
        });
    }

    #[test]
    fn a_search_on_a_bus_that_never_answers_ends() {
        let chip = ChipPins::new();
        let config = ConfigQueues::new();
        run_with(&chip, &config, async {
            add_trackpad_beside_a_display(&chip, &config).await;
            chip.no_answer.set(Duration::from_secs(60));
            let asked = Instant::now();
            assert!(matches!(ask(&config, Request::FindSensors).await, Response::Sensors(_)));
            assert!(asked.elapsed() < Duration::from_millis(1400), "took {} ms", asked.elapsed().as_millis());
        });
    }

    /// Run two halves on a cable until `test` is done. The right one has a
    /// trackpad, on whose bus a display answers.
    fn run_halves(left: (&ChipPins, &ConfigQueues), right: (&ChipPins, &ConfigQueues), test: impl Future<Output = ()>) {
        let (left_cable, right_cable) = (Queues::new(), Queues::new());
        let split = SplitConfig::Half { link: LinkConfig::Uart { tx: 0, rx: 1 }, offset: 0 };
        let half = Request::SetHardware(HardwareConfig { split, ..HardwareConfig::default() });
        let connect_then_test = async {
            assert_eq!(ask(left.1, half.clone()).await, Response::Ok);
            assert_eq!(ask(right.1, half).await, Response::Ok);
            add_trackpad_beside_a_display(right.0, right.1).await;
            Timer::after_millis(600).await;
            test.await;
        };
        block_on(select4(
            keyboard(left.0, left.1, &left_cable, [1; 8]),
            keyboard(right.0, right.1, &right_cable, [2; 8]),
            select(cable(&left_cable, &right_cable), cable(&right_cable, &left_cable)),
            connect_then_test,
        ));
    }

    #[test]
    fn the_other_half_searches_over_the_cable() {
        let (left, right) = (ChipPins::new(), ChipPins::new());
        let (left_app, right_app) = (ConfigQueues::new(), ConfigQueues::new());
        run_halves((&left, &left_app), (&right, &right_app), async {
            // Long enough for the left half to ask again meanwhile.
            right.no_answer.set(Duration::from_millis(20));
            right.cirque_asked.set(0);
            assert_eq!(ask_other_half(&left_app, Request::FindSensors).await, the_display());
            // It is asked five times before it counts as not there.
            assert_eq!(right.cirque_asked.get(), 5, "one search answers the request however often it comes");

            // The next request is answered as usual.
            assert!(matches!(ask_other_half(&left_app, Request::GetDisplay).await, Response::Display(_)));
        });
    }

    #[test]
    fn a_trackpad_removed_during_a_search_lets_go_of_its_pins() {
        let (left, right) = (ChipPins::new(), ChipPins::new());
        let (left_app, right_app) = (ConfigQueues::new(), ConfigQueues::new());
        run_halves((&left, &left_app), (&right, &right_app), async {
            right.no_answer.set(Duration::from_millis(50));
            right.cirque_asked.set(0);
            let search = ask_other_half(&left_app, Request::FindSensors);
            let remove = async {
                while right.cirque_asked.get() == 0 {
                    Timer::after_millis(1).await;
                }
                assert_eq!(ask(&right_app, Request::SetPointers(Vec::new())).await, Response::Ok);
                ask(&right_app, Request::GetPointers).await;
                assert_eq!(right.of(I2cPins { sda: 2, scl: 3 }), [Connected::ToKeys; 2]);
            };
            let (answer, ()) = join(search, remove).await;
            assert_eq!(answer, Response::Sensors(Vec::new()));
        });
    }

    /// How often the driver of a trackpad starts when `setting` is changed
    /// after it was added.
    fn starts_when_changing(setting: PointerSetting) -> usize {
        let chip = ChipPins::new();
        let config = ConfigQueues::new();
        run_with(&chip, &config, async {
            let bus = Bus::I2c(I2cPins { sda: 2, scl: 3 });
            let mut trackpad = Pointer::new(PointerWiring::new(PointerChip::Iqs5xx, bus));
            for settings in [None, Some(setting)] {
                trackpad.settings = settings.into_iter().collect();
                let pointers = [trackpad.clone()].into_iter().collect();
                assert_eq!(ask(&config, Request::SetPointers(pointers)).await, Response::Ok);
                ask(&config, Request::GetPointers).await;
            }
        });
        chip.buses_opened.get()
    }

    #[test]
    fn changed_tap_settings_leave_the_trackpads_driver_running() {
        assert_eq!(starts_when_changing(PointerSetting::TapMs(0)), 1);
        assert_eq!(starts_when_changing(PointerSetting::TapTravel(20)), 1);
        assert_eq!(starts_when_changing(PointerSetting::TapDragMs(0)), 1);
    }

    #[test]
    fn a_removed_trackpad_leaves_the_other_one_running() {
        let chip = ChipPins::new();
        let config = ConfigQueues::new();
        run_with(&chip, &config, async {
            let trackpad =
                |sda, scl| Pointer::new(PointerWiring::new(PointerChip::Iqs5xx, Bus::I2c(I2cPins { sda, scl })));
            let (first, second) = (trackpad(2, 3), trackpad(4, 5));
            for pointers in [vec![first, second.clone()], vec![second]] {
                let pointers = pointers.into_iter().collect();
                assert_eq!(ask(&config, Request::SetPointers(pointers)).await, Response::Ok);
                ask(&config, Request::GetPointers).await;
            }
            assert_eq!(chip.of(I2cPins { sda: 2, scl: 3 }), [Connected::ToKeys; 2]);
            assert_eq!(chip.of(I2cPins { sda: 4, scl: 5 }), [Connected::ToI2c; 2]);
        });
        assert_eq!(chip.buses_opened.get(), 2);
    }

    /// The main loop applies these itself. Starting the driver again would
    /// recalibrate the trackpad.
    #[test]
    fn changed_glide_settings_leave_the_trackpads_driver_running() {
        assert_eq!(starts_when_changing(PointerSetting::GlideFriction(0)), 1);
    }

    #[test]
    fn a_display_keeps_running_when_what_it_shows_or_a_trackpad_changes() {
        let chip = ChipPins::new();
        let config = ConfigQueues::new();
        let trackpad = Pointer::new(PointerWiring::new(PointerChip::Iqs5xx, Bus::I2c(I2cPins { sda: 4, scl: 5 })));
        run_with(&chip, &config, async {
            let display = DisplayConfig::new(2, 3);
            let layer_only = DisplayConfig { widgets: DisplayConfig::LAYER, ..display.clone() };
            for request in [
                Request::SetDisplay(Some(display)),
                Request::SetDisplay(Some(layer_only)),
                Request::SetPointers([trackpad].into_iter().collect()),
            ] {
                assert_eq!(ask(&config, request).await, Response::Ok);
                ask(&config, Request::GetPointers).await;
            }
            assert_eq!(chip.of(I2cPins { sda: 2, scl: 3 }), [Connected::ToI2c; 2]);
        });
        // One for the display and one for the trackpad.
        assert_eq!(chip.buses_opened.get(), 2);
    }

    #[test]
    fn a_display_that_moves_lets_go_of_its_old_pins() {
        let chip = ChipPins::new();
        let config = ConfigQueues::new();
        run_with(&chip, &config, async {
            for display in [DisplayConfig::new(2, 3), DisplayConfig::new(4, 5)] {
                assert_eq!(ask(&config, Request::SetDisplay(Some(display))).await, Response::Ok);
                ask(&config, Request::GetPointers).await;
            }
            assert_eq!(chip.of(I2cPins { sda: 2, scl: 3 }), [Connected::ToKeys; 2]);
            assert_eq!(chip.of(I2cPins { sda: 4, scl: 5 }), [Connected::ToI2c; 2]);
        });
    }
}
