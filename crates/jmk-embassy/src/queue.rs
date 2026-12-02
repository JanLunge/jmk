//! Queues between the keyboard logic and a transport to the computer.

use core::cell::Cell;

use embassy_sync::blocking_mutex::raw::NoopRawMutex;
use embassy_sync::channel::Channel;
use embassy_sync::signal::Signal;
use jmk_core::{
    KeyboardReport,
    MouseReport,
    Output,
};
use jmk_proto::frame::REPORT_SIZE;

pub type KeyboardQueue = Channel<NoopRawMutex, [u8; 8], 32>;
pub type ConsumerQueue = Channel<NoopRawMutex, u16, 8>;
pub type MouseQueue = Channel<NoopRawMutex, [u8; 7], 16>;
pub type FrameQueue = Channel<NoopRawMutex, [u8; REPORT_SIZE], 16>;

/// Key reports waiting for one transport (USB, Bluetooth).
pub struct HidQueues {
    pub keyboard: KeyboardQueue,
    pub consumer: ConsumerQueue,
    pub mouse: MouseQueue,
}

impl HidQueues {
    pub const fn new() -> Self {
        Self { keyboard: Channel::new(), consumer: Channel::new(), mouse: Channel::new() }
    }

    /// Forget reports nobody collected, e.g. from before a host connected.
    pub fn clear(&self) {
        self.keyboard.clear();
        self.consumer.clear();
        self.mouse.clear();
    }
}

impl Default for HidQueues {
    fn default() -> Self {
        Self::new()
    }
}

impl Output for &HidQueues {
    fn keyboard(&mut self, report: &KeyboardReport) {
        if self.keyboard.try_send(report.boot()).is_err() {
            // The host stopped polling. Reports carry the full state, so
            // only the newest one matters once it listens again.
            self.keyboard.clear();
            let _ = self.keyboard.try_send(report.boot());
        }
    }

    fn consumer(&mut self, usage: u16) {
        if self.consumer.try_send(usage).is_err() {
            self.consumer.clear();
            let _ = self.consumer.try_send(usage);
        }
    }

    fn mouse(&mut self, report: &MouseReport) {
        if self.mouse.try_send(report.bytes()).is_err() {
            // Movement waiting here is lost; the buttons are in every report.
            self.mouse.clear();
            let _ = self.mouse.try_send(report.bytes());
        }
    }
}

/// Configurator frames in both directions.
///
/// The configurator talks over USB, or on boards with a radio over
/// Bluetooth too. Whatever the keyboard says goes to the side that spoke
/// last: a reply follows its request, and what the keyboard reports
/// unasked (keys, wiring found) goes where someone listens.
pub struct ConfigQueues {
    pub to_host: FrameQueue,
    pub from_host: FrameQueue,
    /// What `to_host` held while the radio side spoke last.
    to_radio: FrameQueue,
    over_radio: Cell<bool>,
    /// The radio side just spoke after USB had: a frame on its way out
    /// over USB is given up.
    radio_spoke: Signal<NoopRawMutex, ()>,
}

impl ConfigQueues {
    pub const fn new() -> Self {
        Self {
            to_host: Channel::new(),
            from_host: Channel::new(),
            to_radio: Channel::new(),
            over_radio: Cell::new(false),
            radio_spoke: Signal::new(),
        }
    }

    /// A frame the configurator sent over USB.
    pub async fn from_usb(&self, frame: [u8; REPORT_SIZE]) {
        self.over_radio.set(false);
        self.radio_spoke.reset();
        self.from_host.send(frame).await;
    }

    /// A frame the configurator sent over the radio. Dropped if the
    /// keyboard is behind with the ones before it; the configurator asks
    /// again.
    pub fn from_radio(&self, frame: [u8; REPORT_SIZE]) {
        if !self.over_radio.replace(true) {
            self.radio_spoke.signal(());
        }
        let _ = self.from_host.try_send(frame);
    }

    /// The radio side is gone: USB hears the keyboard again.
    pub fn radio_gone(&self) {
        self.over_radio.set(false);
        self.to_radio.clear();
    }

    /// The next frame for the configurator on USB. Frames meant for the
    /// radio side are passed on to it meanwhile.
    pub async fn next_for_usb(&self) -> [u8; REPORT_SIZE] {
        loop {
            let frame = self.to_host.receive().await;
            if !self.over_radio.get() {
                return frame;
            }
            // Full only while nobody collects there; then it is not missed.
            let _ = self.to_radio.try_send(frame);
        }
    }

    /// Resolves when the radio side takes over from USB.
    pub async fn radio_takes_over(&self) {
        self.radio_spoke.wait().await
    }

    /// The next frame for the configurator on the radio.
    pub async fn next_for_radio(&self) -> [u8; REPORT_SIZE] {
        self.to_radio.receive().await
    }
}

impl Default for ConfigQueues {
    fn default() -> Self {
        Self::new()
    }
}
