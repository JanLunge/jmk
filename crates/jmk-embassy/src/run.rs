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
    MAX_FOUND_SENSORS,
    MAX_POINTERS,
};

use crate::attachment_manager::Channels;
use crate::queue::ConfigQueues;
use crate::wiring::{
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
        let next = select(config.from_host.receive(), ticker.next()).await;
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
                device.poll(now.as_millis(), &mut out, &mut link, |event| send(&DeviceMessage::Event(event)));
                update_display(device, channels);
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
                    Ok(Request::FindSensors) => match find_sensors(device, channels).await {
                        Ok(all_found) => Response::Sensors(all_found),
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
        if running != current {
            wiring.set_parts(current.clone());
        }
        running = current;
        if let Some(bootloader) = device.take_reboot() {
            // Give the reply time to reach the host, or the other half, first.
            reboot_at = Some((Instant::now() + Duration::from_millis(100), bootloader));
        }
    }
}

/// The devices on free pins and on the I2C buses in use, besides the
/// configured ones.
async fn find_sensors<P: Pins, F: NorFlash>(
    device: &mut Device<'_, P, F>,
    channels: &impl Channels,
) -> Result<Vec<FoundSensor, MAX_FOUND_SENSORS>, Error> {
    let mut all_found = device.search_free_pins()?;
    for found in channels.find_on_buses_in_use(&configured_on_i2c(device)).await {
        // Those past the most that a response holds are left out.
        let _ = all_found.push(found);
    }
    Ok(all_found)
}

/// The configured pointers and display that are on I2C.
fn configured_on_i2c<P: Pins, F: NorFlash>(device: &Device<'_, P, F>) -> Vec<FoundSensor, { MAX_POINTERS + 1 }> {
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
    use embassy_futures::select::select3;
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
        I2cPins,
        Mcu,
        Pin,
        Pointer,
        PointerSetting,
        PointerWiring,
        SpiPins,
    };

    use super::*;
    use crate::attachment_manager::{
        self,
        AttachmentManager,
    };
    use crate::buses::Buses;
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
    }

    impl ChipPins {
        fn new() -> Self {
            Self {
                connected: RefCell::new([Connected::ToKeys; PINS]),
                buses_opened: Cell::new(0),
                display: Cell::new(None),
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
            if self.chip.display.get() != Some(address) {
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

    /// Flash that has nothing saved and is not written to.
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
            unreachable!("no test saves")
        }
        fn write(&mut self, _: u32, _: &[u8]) -> Result<(), NorFlashErrorKind> {
            unreachable!("no test saves")
        }
    }

    struct NoComputer;

    impl Output for NoComputer {
        fn keyboard(&mut self, _: &KeyboardReport) {}
    }

    /// Run the main loop next to the drivers of the attachments, as a
    /// port does, until `test` is done.
    fn run_with(chip: &ChipPins, config: &ConfigQueues, test: impl Future<Output = ()>) {
        let storage = Storage::new(EmptyFlash, 0, Box::leak(Box::new([0; 16 * 1024])));
        let board = Board { mcu: Mcu::Simulated, firmware: (0, 0, 0), uid: [0; 8] };
        let mut settings = Box::new(Config::new());
        let mut device = Device::new(board, chip, storage, &mut settings);
        let wiring = Wiring::new();
        let around = Chip {
            feed_watchdog: || {},
            host: || HostState::Away,
            reboot: |_| unreachable!("no test restarts the chip"),
            sleep: None,
        };
        let buses = Buses::new(chip);
        let attachment_manager = AttachmentManager::new(&buses);
        block_on(select3(
            run(&mut device, NoComputer, (), config, &wiring, &attachment_manager, around),
            attachment_manager::run(&wiring, &attachment_manager),
            test,
        ));
    }

    /// Send a request as the app does, and wait for the answer.
    async fn ask(config: &ConfigQueues, request: Request) -> Response {
        // A frame takes at least this long over USB.
        Timer::after_millis(1).await;
        let mut frames = std::vec::Vec::new();
        frame::encode(&request, |frame| frames.push(*frame)).unwrap();
        for frame in frames {
            config.from_usb(frame).await;
        }
        let mut assembler = Assembler::new();
        loop {
            let frame = config.next_for_usb().await;
            if let Some(Ok(DeviceMessage::Response(response))) = assembler.push(&frame) {
                return response;
            }
        }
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
        chip.display.set(Some(0x3C));
        let config = ConfigQueues::new();
        run_with(&chip, &config, async {
            let trackpad = Pointer::new(PointerWiring::new(PointerChip::Iqs5xx, Bus::I2c(I2cPins { sda: 2, scl: 3 })));
            assert_eq!(ask(&config, Request::SetPointers([trackpad].into_iter().collect())).await, Response::Ok);
            ask(&config, Request::GetPointers).await;

            let found = FoundSensor { address: 0x3C, sda: 2, scl: 3 };
            assert_eq!(ask(&config, Request::FindSensors).await, Response::Sensors([found].into_iter().collect()));

            assert_eq!(ask(&config, Request::SetDisplay(Some(DisplayConfig::new(2, 3)))).await, Response::Ok);
            assert_eq!(ask(&config, Request::FindSensors).await, Response::Sensors(Vec::new()));
        });
        // The trackpad kept its bus, and the display shares it.
        assert_eq!(chip.buses_opened.get(), 1);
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
