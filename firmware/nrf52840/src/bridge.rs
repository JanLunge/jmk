//! The typing bridge (`--features bridge`): a USB keyboard that types what a
//! paired computer or phone sends it over Bluetooth.
//!
//! Plugged into a computer that is cut off from the network, it lets a
//! laptop or a phone nearby type commands there, character by character,
//! as if on its own keyboard. The laptop side (`tools/bridge`) turns text
//! into keys for the layout the target computer uses, so this firmware
//! knows nothing of layouts: it plays key presses.
//!
//! # The service
//!
//! One service, [`SERVICE`], with two characteristics, both readable and
//! writable only over an encrypted link with a bonded host:
//!
//! - `input` takes packets of at most [`PACKET_MAX`] bytes, written with a
//!   response: a sequence number (u16, little-endian) and then operations.
//!   The response comes once the packet is queued, so a full queue holds
//!   the writer back.
//! - `status` (read, notify) is eight bytes: format version (1), flags
//!   (bit 0 pairing window open, bit 1 keys held, bit 2 a report was lost
//!   since the last pace operation because USB was not listening, bit 3 a trusted
//!   host is connected), the target's lock lights (bit 0 Num, bit 1 Caps,
//!   bit 2 Scroll), USB state (0 away, 1 asleep, 2 listening), the
//!   sequence number of the last packet typed out (u16 LE), packets queued,
//!   and a reserved zero.
//!
//! Operations, each a tag byte and its arguments:
//!
//! | tag | arguments       | does |
//! |-----|-----------------|------|
//! | 1   | mods, key       | tap: modifiers down, key down, key up, modifiers up |
//! | 2   | mods, key       | hold the modifiers and key (key 0: modifiers only) |
//! | 3   | mods, key       | let them go again |
//! | 4   |                 | let every key go |
//! | 5   | ms (u16 LE)     | wait |
//! | 6   | press ms, gap ms| how long a tap holds its key and waits after each change |
//!
//! Keys are HID usages from the keyboard page, modifiers the bits of the
//! boot report's first byte. An unknown tag ends the packet.
//!
//! # Safety
//!
//! - When the host disconnects, whatever is queued is dropped and every key
//!   let go. Held keys are let go too when no packet came for
//!   [`HOLD_TIMEOUT`]. A tap always finishes on its own.
//! - Only a bonded host is served. A new host can pair only while the
//!   pairing window is open: always while no host is bonded, for two
//!   minutes after the reset button is pressed once, and for two minutes
//!   after Caps Lock is switched four times within three seconds on the
//!   target computer (with its own keyboard). A pairing at any other time
//!   is let go, and its keys are not kept. [`HOSTS`] hosts are kept; a new one
//!   replaces the oldest.
//! - Built with `JMK_BRIDGE_PASSKEY=123456` in the environment, pairing needs
//!   that six-digit code on the host (protection against a third device
//!   listening in on the pairing). Without it pairing needs no code.
//!
//! # Lights (Seeed XIAO nRF52840)
//!
//! Blue blinks while the pairing window is open, green is on while a
//! bonded host is connected and flickers while typing, and a short green
//! blink every two seconds means waiting for a host.

use core::cell::RefCell;
use core::sync::atomic::Ordering::Relaxed;
use core::sync::atomic::{
    AtomicBool,
    AtomicU16,
    AtomicU32,
    AtomicU8,
};

use embassy_futures::join::join;
use embassy_futures::select::{
    select,
    Either,
};
use embassy_nrf::gpio::Output;
use embassy_sync::blocking_mutex::raw::{
    CriticalSectionRawMutex,
    NoopRawMutex,
};
use embassy_sync::channel::Channel;
use embassy_sync::signal::Signal;
use embassy_time::{
    Duration,
    Instant,
    Timer,
};
use heapless::Vec;
use jmk_embassy::queue::HidQueues;
use jmk_embassy::usb::{
    MANUFACTURER,
    PRODUCT,
};
use nrf_sdc::SoftdeviceController;
use trouble_host::prelude::*;

use crate::bonds::{
    Bonds,
    PROFILES,
};

/// Bonded hosts kept: one per slot of the keyboard's bond table.
pub const HOSTS: usize = PROFILES;
/// Largest packet: what fits one link-layer packet of the controller's
/// buffers (72 bytes, less the L2CAP and ATT headers).
pub const PACKET_MAX: usize = 64;
/// Held keys are let go after this long without a packet.
const HOLD_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a host gets to encrypt with its bond, or to pair while the
/// window is open, before it is let go.
const SECURITY_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the pairing window stays open.
const PAIRING_WINDOW: Duration = Duration::from_secs(120);
/// The default tap: key held this long, and this long after each change.
const PRESS_MS: u8 = 12;
const GAP_MS: u8 = 8;
/// A report waits at most this long for USB to take it.
const USB_TIMEOUT: Duration = Duration::from_millis(250);

/// "JMK" and a number, then the random digits of the link service.
const SERVICE: [u8; 16] = 0x4a4d4b10_2c1f_4e7b_9d53_6b1f0a7c5e01_u128.to_le_bytes();
const INPUT: [u8; 16] = 0x4a4d4b11_2c1f_4e7b_9d53_6b1f0a7c5e01_u128.to_le_bytes();
const STATUS: [u8; 16] = 0x4a4d4b12_2c1f_4e7b_9d53_6b1f0a7c5e01_u128.to_le_bytes();

const STATUS_VERSION: u8 = 1;
const FLAG_PAIRING: u8 = 1 << 0;
const FLAG_HOLDING: u8 = 1 << 1;
const FLAG_LOST: u8 = 1 << 2;
const FLAG_TRUSTED: u8 = 1 << 3;

/// The passkey from `JMK_BRIDGE_PASSKEY` at build time, if set and not empty.
const PASSKEY: Option<u32> = match option_env!("JMK_BRIDGE_PASSKEY") {
    Some(digits) if !digits.is_empty() => Some(parse_passkey(digits)),
    _ => None,
};

const fn parse_passkey(digits: &str) -> u32 {
    let bytes = digits.as_bytes();
    assert!(bytes.len() == 6, "JMK_BRIDGE_PASSKEY must be six digits");
    let mut value = 0u32;
    let mut at = 0;
    while at < bytes.len() {
        assert!(bytes[at].is_ascii_digit(), "JMK_BRIDGE_PASSKEY must be six digits");
        value = value * 10 + (bytes[at] - b'0') as u32;
        at += 1;
    }
    value
}

type Packet = Vec<u8, PACKET_MAX>;

/// Packets from the host, waiting to be typed.
static PACKETS: Channel<CriticalSectionRawMutex, Packet, 8> = Channel::new();
/// The host went away: drop what is queued, let go of every key.
static ABORT: Signal<CriticalSectionRawMutex, ()> = Signal::new();
static DONE: AtomicU16 = AtomicU16::new(0);
static HOLDING: AtomicBool = AtomicBool::new(false);
static LOST: AtomicBool = AtomicBool::new(false);
static TYPING: AtomicBool = AtomicBool::new(false);
static TRUSTED: AtomicBool = AtomicBool::new(false);
/// Bonded hosts, for the pairing window.
static BONDED: AtomicU8 = AtomicU8::new(0);
/// Until when, in milliseconds since start, the pairing window is open.
static PAIRING_UNTIL: AtomicU32 = AtomicU32::new(0);

fn now_ms() -> u32 {
    Instant::now().as_millis() as u32
}

fn open_pairing(why: &str) {
    PAIRING_UNTIL.store(now_ms().wrapping_add(PAIRING_WINDOW.as_millis() as u32), Relaxed);
    log::info!("pairing window open for {} s ({})", PAIRING_WINDOW.as_secs(), why);
}

fn pairing_open() -> bool {
    BONDED.load(Relaxed) == 0 || (PAIRING_UNTIL.load(Relaxed).wrapping_sub(now_ms()) as i32) > 0
}

#[gatt_server]
struct Server {
    bridge: BridgeService,
    /// Read by hosts through the stack, never by this code.
    _device_information: DeviceInformationService,
}

#[gatt_service(uuid = SERVICE)]
struct BridgeService {
    #[characteristic(uuid = INPUT, write, permissions(encrypted))]
    input: Vec<u8, PACKET_MAX>,
    #[characteristic(uuid = STATUS, read, notify, permissions(encrypted))]
    status: [u8; 8],
}

#[gatt_service(uuid = service::DEVICE_INFORMATION)]
struct DeviceInformationService {
    #[characteristic(uuid = characteristic::MANUFACTURER_NAME_STRING, read, value = MANUFACTURER)]
    manufacturer: &'static str,
    #[characteristic(uuid = characteristic::MODEL_NUMBER_STRING, read, value = PRODUCT)]
    model: &'static str,
}

/// The XIAO's three lights, active low.
pub struct Lights {
    pub red: Output<'static>,
    pub green: Output<'static>,
    pub blue: Output<'static>,
}

/// Whether the chip was reset with its reset button, which opens the
/// pairing window. Clears the record so the next start reads afresh.
pub fn reset_by_button() -> bool {
    let reasons = embassy_nrf::pac::POWER.resetreas().read();
    let pin = reasons.resetpin();
    log::info!("reset reasons {:#x}", reasons.0);
    // Write-one-to-clear.
    embassy_nrf::pac::POWER.resetreas().write_value(reasons);
    pin
}

/// Run the bridge forever: Bluetooth, the typing and the lights.
pub async fn run(
    controller: SoftdeviceController<'_>,
    address: [u8; 6],
    bonds: Bonds<'_>,
    usb: &HidQueues,
    lights: Lights,
    by_button: bool,
    name: &str,
) {
    if by_button {
        open_pairing("reset button");
    }
    join(serve(controller, address, bonds, name), join(type_out(usb), show(lights))).await;
}

async fn serve(controller: SoftdeviceController<'_>, address: [u8; 6], bonds: Bonds<'_>, name: &str) {
    let mut resources: HostResources<DefaultPacketPool, 2, 7, 1, { HOSTS + 1 }> = HostResources::new();
    let mut builder = trouble_host::new(controller, &mut resources).set_random_address(Address::random(address));
    if let Some(passkey) = PASSKEY {
        builder = builder.set_io_capabilities(IoCapabilities::DisplayOnly).set_passkey(Some(passkey));
    }
    let stack = builder.build();
    for bond in bonds.profiles().iter().flatten() {
        // Cannot fail: the table has room for all of them.
        let _ = stack.add_bond_information(bond.clone());
    }
    note_bonds(&bonds);
    log::info!(
        "{} host(s) bonded, pairing {}",
        BONDED.load(Relaxed),
        if PASSKEY.is_some() { "with a passkey" } else { "without a code" }
    );
    let bonds = &RefCell::new(bonds);
    let Ok(server) = Server::new_with_config(GapConfig::Peripheral(PeripheralConfig {
        name,
        // Not a keyboard: Android pairs a keyboard by showing a code for it
        // to type, and answers that code itself, which fails the passkey.
        appearance: &appearance::UNKNOWN,
    })) else {
        log::error!("the attribute table did not fit");
        return;
    };
    let mut runner = stack.runner();
    let mut peripheral = stack.peripheral();
    let host = async {
        loop {
            // Ends on a controller error; start over rather than stop.
            let _ = runner.run().await;
            Timer::after(Duration::from_secs(1)).await;
        }
    };
    let hosts = async {
        loop {
            let Ok(connection) = advertise(&mut peripheral, &server, name).await else {
                Timer::after(Duration::from_secs(1)).await;
                continue;
            };
            serve_host(&stack, &server, &connection, bonds).await;
            TRUSTED.store(false, Relaxed);
            ABORT.signal(());
        }
    };
    join(host, hosts).await;
}

fn note_bonds(bonds: &Bonds<'_>) {
    BONDED.store(bonds.profiles().iter().flatten().count() as u8, Relaxed);
}

async fn advertise<'values, 'server>(
    peripheral: &mut Peripheral<'values, SoftdeviceController<'_>, DefaultPacketPool>,
    server: &'server Server<'values>,
    name: &str,
) -> Result<GattConnection<'values, 'server, DefaultPacketPool>, BleHostError<nrf_sdc::Error>> {
    let mut data = [0; 31];
    let len = AdStructure::encode_slice(
        &[
            AdStructure::Flags(LE_GENERAL_DISCOVERABLE | BR_EDR_NOT_SUPPORTED),
            AdStructure::CompleteServiceUuids128(&[SERVICE]),
        ],
        &mut data,
    )?;
    let mut scan = [0; 31];
    let scan_len = AdStructure::encode_slice(&[AdStructure::CompleteLocalName(name.as_bytes())], &mut scan)?;
    let advertiser = peripheral
        .advertise(
            &Default::default(),
            Advertisement::ConnectableScannableUndirected { adv_data: &data[..len], scan_data: &scan[..scan_len] },
        )
        .await?;
    let connection = advertiser.accept().await?;
    Ok(connection.with_attribute_server(server)?)
}

/// Serve one host until it goes or is refused.
async fn serve_host(
    stack: &Stack<'_, SoftdeviceController<'_>, DefaultPacketPool>,
    server: &Server<'_>,
    connection: &GattConnection<'_, '_, DefaultPacketPool>,
    bonds: &RefCell<Bonds<'_>>,
) {
    // Bonding is always offered; whether a pairing counts is decided when
    // it completes (see `judge`), so a window opened while the host is
    // already connected still lets it pair.
    let _ = connection.raw().set_bondable(true);
    log::info!("a host connected, pairing window {}", if pairing_open() { "open" } else { "closed" });
    let trusted = Signal::<NoopRawMutex, ()>::new();
    let watch = async {
        if embassy_time::with_timeout(SECURITY_TIMEOUT, trusted.wait()).await.is_err() {
            log::warn!("the host did not pair or prove itself in time, let go");
            return;
        }
        log::info!("the host is trusted");
        TRUSTED.store(true, Relaxed);
        // A packet from a host before must not be typed for this one.
        PACKETS.clear();
        LOST.store(false, Relaxed);
        report_status(server, connection).await;
    };
    let ended = select(handle_events(stack, server, connection, bonds, &trusted), watch).await;
    if let Either::Second(()) = ended {
        connection.raw().disconnect();
    }
}

/// Answer the host until it disconnects or is refused.
async fn handle_events(
    stack: &Stack<'_, SoftdeviceController<'_>, DefaultPacketPool>,
    server: &Server<'_>,
    connection: &GattConnection<'_, '_, DefaultPacketPool>,
    bonds: &RefCell<Bonds<'_>>,
    trusted: &Signal<NoopRawMutex, ()>,
) {
    let mut granted = false;
    loop {
        let event = connection.next().await;
        match judge(stack, bonds, &event) {
            Trust::Granted => {
                granted = true;
                trusted.signal(());
            }
            Trust::Refused => {
                connection.raw().disconnect();
                return;
            }
            Trust::Open => {}
        }
        match event {
            GattConnectionEvent::Disconnected { .. } => {
                log::info!("the host is gone");
                return;
            }
            GattConnectionEvent::PassKeyDisplay(_) => {
                log::info!("the host asks for the passkey");
            }
            GattConnectionEvent::Gatt { event } => {
                let input = matches!(&event, GattEvent::Write(write) if write.handle() == server.bridge.input.handle);
                if input {
                    if !granted {
                        if let Ok(reply) = event.reject(AttErrorCode::INSUFFICIENT_AUTHORISATION) {
                            reply.send().await;
                        }
                        continue;
                    }
                    let mut packet = Packet::new();
                    if let GattEvent::Write(write) = &event {
                        write.with_data(|_, bytes| {
                            let len = bytes.len().min(PACKET_MAX);
                            let _ = packet.extend_from_slice(&bytes[..len]);
                        });
                    }
                    // Waits while the queue is full: the host's write
                    // waits for this reply, which holds it back.
                    PACKETS.send(packet).await;
                }
                if let Ok(reply) = event.accept() {
                    reply.send().await;
                }
            }
            _ => {}
        }
    }
}

enum Trust {
    Granted,
    Refused,
    Open,
}

/// Judge a security event: a bonded host that encrypted with its keys, or
/// a new one that paired while the window was open.
fn judge(
    stack: &Stack<'_, SoftdeviceController<'_>, DefaultPacketPool>,
    bonds: &RefCell<Bonds<'_>>,
    event: &GattConnectionEvent<'_, '_, DefaultPacketPool>,
) -> Trust {
    let known = |bond: &BondInformation| {
        bonds.borrow().profiles().iter().flatten().any(|host| host.identity.match_identity(&bond.identity))
    };
    match event {
        GattConnectionEvent::Encrypted { bond: Some(used), .. } => {
            if known(used) {
                Trust::Granted
            } else {
                log::warn!("refused, keys of an unknown host");
                Trust::Refused
            }
        }
        GattConnectionEvent::PairingComplete { bond: Some(bond), .. } => {
            if pairing_open() {
                let kept = keep(stack, &mut bonds.borrow_mut(), bond.clone());
                log::info!("a new host paired{}", if kept { "" } else { ", not written to flash" });
                // One pairing per opening.
                PAIRING_UNTIL.store(now_ms(), Relaxed);
                Trust::Granted
            } else {
                let _ = stack.remove_bond_information(bond.identity);
                log::warn!("refused a pairing, the pairing window is closed");
                Trust::Refused
            }
        }
        GattConnectionEvent::PairingComplete { bond: None, .. } => {
            log::info!("a pairing without keys, not trusted");
            Trust::Open
        }
        GattConnectionEvent::PairingFailed(_) => {
            log::warn!("pairing failed");
            Trust::Open
        }
        _ => Trust::Open,
    }
}

/// Keep a new host's keys: in its own slot if it paired before, else in an
/// empty one, else in place of the oldest. The bond table's "profile in
/// use" marks the slot written last.
fn keep(
    stack: &Stack<'_, SoftdeviceController<'_>, DefaultPacketPool>,
    bonds: &mut Bonds<'_>,
    bond: BondInformation,
) -> bool {
    let slots = bonds.profiles();
    let slot = slots
        .iter()
        .position(|host| host.as_ref().is_some_and(|host| host.identity.match_identity(&bond.identity)))
        .or_else(|| slots.iter().position(Option::is_none))
        .unwrap_or((bonds.active() + 1) % HOSTS);
    if let Some(old) = bonds.profiles()[slot].as_ref() {
        if !old.identity.match_identity(&bond.identity) {
            let _ = stack.remove_bond_information(old.identity);
        }
    }
    let kept = bonds.set_active(slot).is_ok() && bonds.set_active_host(Some(bond)).is_ok();
    note_bonds(bonds);
    kept
}

fn status() -> [u8; 8] {
    let flags = (pairing_open() as u8 * FLAG_PAIRING)
        | (HOLDING.load(Relaxed) as u8 * FLAG_HOLDING)
        | (LOST.load(Relaxed) as u8 * FLAG_LOST)
        | (TRUSTED.load(Relaxed) as u8 * FLAG_TRUSTED);
    let usb = match jmk_embassy::usb::host() {
        jmk_device::HostState::Away => 0,
        jmk_device::HostState::Asleep => 1,
        jmk_device::HostState::Listening => 2,
    };
    let done = DONE.load(Relaxed).to_le_bytes();
    [STATUS_VERSION, flags, jmk_embassy::usb::locks(), usb, done[0], done[1], PACKETS.len() as u8, 0]
}

/// Keep the status characteristic current and notify the host of changes.
async fn report_status(server: &Server<'_>, connection: &GattConnection<'_, '_, DefaultPacketPool>) {
    let mut last = None;
    loop {
        let now = status();
        if last != Some(now) {
            let _ = server.bridge.status.notify(connection, &now, true).await;
            last = Some(now);
        }
        Timer::after(Duration::from_millis(20)).await;
    }
}

/// The keyboard state of the operations: what is held, and the tap timing.
struct Typist<'a> {
    usb: &'a HidQueues,
    held_mods: u8,
    held_keys: Vec<u8, 6>,
    press_ms: u8,
    gap_ms: u8,
}

impl Typist<'_> {
    async fn send(&self, mods: u8, extra: Option<u8>) {
        let mut report = [0u8; 8];
        report[0] = mods;
        for (slot, key) in report[2..].iter_mut().zip(self.held_keys.iter().chain(extra.iter())) {
            *slot = *key;
        }
        if !jmk_embassy::usb::listening() {
            LOST.store(true, Relaxed);
            return;
        }
        if embassy_time::with_timeout(USB_TIMEOUT, self.usb.keyboard.send(report)).await.is_err() {
            LOST.store(true, Relaxed);
        }
    }

    async fn pause(&self, ms: u8) {
        Timer::after(Duration::from_millis(ms as u64)).await;
    }

    async fn tap(&mut self, mods: u8, key: u8) {
        let base = self.held_mods;
        let with = base | mods;
        if with != base {
            self.send(with, None).await;
            self.pause(self.gap_ms).await;
        }
        self.send(with, Some(key)).await;
        self.pause(self.press_ms).await;
        self.send(with, None).await;
        self.pause(self.gap_ms).await;
        if with != base {
            self.send(base, None).await;
            self.pause(self.gap_ms).await;
        }
    }

    async fn hold(&mut self, mods: u8, key: u8) {
        self.held_mods |= mods;
        if key != 0 && !self.held_keys.contains(&key) {
            let _ = self.held_keys.push(key);
        }
        self.send(self.held_mods, None).await;
        self.pause(self.gap_ms).await;
        self.note_holding();
    }

    async fn let_go(&mut self, mods: u8, key: u8) {
        self.held_mods &= !mods;
        self.held_keys.retain(|held| *held != key);
        self.send(self.held_mods, None).await;
        self.pause(self.gap_ms).await;
        self.note_holding();
    }

    async fn release_all(&mut self) {
        self.held_mods = 0;
        self.held_keys.clear();
        self.send(0, None).await;
        self.note_holding();
    }

    fn holding(&self) -> bool {
        self.held_mods != 0 || !self.held_keys.is_empty()
    }

    fn note_holding(&self) {
        HOLDING.store(self.holding(), Relaxed);
    }

    /// Play one packet's operations.
    async fn play(&mut self, ops: &[u8]) {
        let mut at = 0;
        while let Some(&tag) = ops.get(at) {
            let arg = |n: usize| ops.get(at + 1 + n).copied();
            match (tag, arg(0), arg(1)) {
                (1, Some(mods), Some(key)) => self.tap(mods, key).await,
                (2, Some(mods), Some(key)) => self.hold(mods, key).await,
                (3, Some(mods), Some(key)) => self.let_go(mods, key).await,
                (4, ..) => {
                    self.release_all().await;
                    at += 1;
                    continue;
                }
                (5, Some(low), Some(high)) => {
                    Timer::after(Duration::from_millis(u16::from_le_bytes([low, high]) as u64)).await
                }
                (6, Some(press), Some(gap)) => {
                    // A host starts each run of packets with its pace: what
                    // was lost before is not this run's.
                    LOST.store(false, Relaxed);
                    self.press_ms = press.max(1);
                    self.gap_ms = gap.max(1);
                }
                _ => {
                    log::warn!("unknown operation {}, rest of the packet dropped", tag);
                    return;
                }
            }
            at += 3;
        }
    }
}

/// Type the queued packets out over USB.
async fn type_out(usb: &HidQueues) {
    let mut typist = Typist { usb, held_mods: 0, held_keys: Vec::new(), press_ms: PRESS_MS, gap_ms: GAP_MS };
    loop {
        let next = async {
            if typist.holding() {
                embassy_time::with_timeout(HOLD_TIMEOUT, PACKETS.receive()).await.ok()
            } else {
                Some(PACKETS.receive().await)
            }
        };
        let packet = match select(next, ABORT.wait()).await {
            Either::First(Some(packet)) => packet,
            Either::First(None) => {
                log::warn!("keys held without news, let go");
                typist.release_all().await;
                continue;
            }
            Either::Second(()) => {
                PACKETS.clear();
                typist.release_all().await;
                continue;
            }
        };
        let [low, high, ops @ ..] = packet.as_slice() else { continue };
        let seq = u16::from_le_bytes([*low, *high]);
        TYPING.store(true, Relaxed);
        let played = select(typist.play(ops), ABORT.wait()).await;
        TYPING.store(false, Relaxed);
        if let Either::Second(()) = played {
            log::info!("host gone while typing, queue dropped");
            PACKETS.clear();
            typist.release_all().await;
            continue;
        }
        DONE.store(seq, Relaxed);
    }
}

/// The lights, and the Caps Lock signal that opens the pairing window.
async fn show(mut lights: Lights) {
    lights.red.set_high();
    let mut tick: u32 = 0;
    let mut last_locks = jmk_embassy::usb::locks();
    let mut toggles: [u32; 4] = [0; 4];
    loop {
        let locks = jmk_embassy::usb::locks();
        if (locks ^ last_locks) & 0b10 != 0 {
            toggles.rotate_left(1);
            toggles[3] = now_ms();
            if toggles[0] != 0 && toggles[3].wrapping_sub(toggles[0]) < 3000 {
                open_pairing("Caps Lock four times");
                toggles = [0; 4];
            }
        }
        last_locks = locks;
        let pairing = pairing_open();
        let trusted = TRUSTED.load(Relaxed);
        let typing = TYPING.load(Relaxed);
        // 50 ms ticks.
        let blue = pairing && (tick / 5).is_multiple_of(2);
        let green = if trusted { !(typing && tick.is_multiple_of(2)) } else { tick.is_multiple_of(40) };
        lights.blue.set_level((!blue).into());
        lights.green.set_level((!green).into());
        tick = tick.wrapping_add(1);
        Timer::after(Duration::from_millis(50)).await;
    }
}
