//! Bluetooth LE: the keyboard as a HID-over-GATT peripheral, and the link
//! between the halves of a split without a cable.
//!
//! # Hosts
//!
//! The keyboard keeps a host for each of [`PROFILES`] profiles and serves
//! the one of the profile in use, one connection at a time. It advertises
//! whenever that host is not connected. Into an empty profile any host may
//! pair, and stays there. Once a profile has its host, only that host gets
//! keys: a stranger that pairs, and a host of another profile, are dropped.
//! To pair another host there, forget the profile first
//! ([`Wireless::ForgetProfile`]). Switching profiles lets the connected
//! host go.
//!
//! # The configurator
//!
//! The host of the profile in use can configure the keyboard too: the
//! report map has the same 64-byte vendor reports as the USB channel, as
//! one more numbered report beside keys, media keys and mouse. A frame
//! needs a packet of 67 bytes, which hosts ask for by themselves. The
//! keyboard answers on USB or here, wherever the configurator spoke last
//! (`ConfigQueues`). A host that paired before this channel existed keeps
//! the old report map until it forgets the keyboard and pairs anew.
//!
//! # The link between halves
//!
//! The halves exchange the same bytes as over a cable, through a service
//! with one characteristic per direction. The main half, chosen in the
//! configuration, is the one hosts pair with. It looks for a board that
//! advertises the link service and connects to it. The other half
//! advertises that service and nothing else over the radio. Swapping the
//! roles keeps the keys the halves share; hosts pair with the new main
//! half anew, as it is another radio to them.
//!
//! The halves pair on first contact, without a code, and keep each other's
//! keys in flash. From then on the link is encrypted with those keys, the
//! main half connects to that one board only, and the other half serves
//! that one board only: a board that cannot prove it holds the keys, or
//! that asks to pair anew, is dropped. The moment of the first pairing is
//! the weak spot, as with any pairing without a code: whoever answers
//! first is taken. Switching the split off in the configuration forgets
//! the other half, and switching it on again pairs anew; both halves have
//! to do so.

use core::cell::RefCell;

use embassy_futures::join::join3;
use embassy_futures::select::{
    select,
    select3,
    Either,
    Either3,
};
use embassy_sync::blocking_mutex::raw::{
    CriticalSectionRawMutex,
    NoopRawMutex,
};
use embassy_sync::signal::Signal;
use embassy_sync::watch::Watch;
use embassy_time::{
    Duration,
    Timer,
};
use heapless::Vec;
use jmk_core::Wireless;
use jmk_embassy::link::Queues as LinkQueues;
use jmk_embassy::queue::{
    ConfigQueues,
    HidQueues,
};
use jmk_embassy::usb::{
    report_map,
    MANUFACTURER,
    PID,
    PRODUCT,
    REPORT_MAP_SIZE,
    VID,
};
use jmk_proto::frame::REPORT_SIZE;
use nrf_sdc::SoftdeviceController;
use trouble_host::prelude::*;

use crate::battery;
use crate::bonds::{
    Bonds,
    PROFILES,
};

/// A host and the other half of a split, and one more: a connection that
/// ended keeps its place until it is wound down, and a new keyboard
/// advertising for a host gets visits from every device around (over a
/// hundred an hour were seen). With two places, a visitor and the remains
/// of the last one left none for the other half, which was then turned
/// away on every attempt.
const CONNECTIONS_MAX: usize = 3;
/// Signalling, attribute protocol and security manager for each
/// connection, with one to spare.
const L2CAP_CHANNELS_MAX: usize = 3 * CONNECTIONS_MAX + 1;
/// The stored host bonds, the other half of a split, and the one a new
/// pairing adds before the old is dropped.
const BONDS_MAX: usize = crate::bonds::PROFILES + 2;
/// How long the halves get to encrypt their link after connecting.
const LINK_SECURITY_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a host gets to show it is the profile's own, or to pair into
/// an empty one, before the connection is ended for the next to come. A
/// person may be confirming a pairing on the host meanwhile.
const HOST_SECURITY_TIMEOUT: Duration = Duration::from_secs(30);

const KEYBOARD_REPORT_ID: u8 = 1;
const CONSUMER_REPORT_ID: u8 = 2;
const MOUSE_REPORT_ID: u8 = 3;
/// The configurator's channel, as on USB: 64 bytes each way.
const CONFIG_REPORT_ID: u8 = 4;
const INPUT_REPORT: u8 = 1;
const OUTPUT_REPORT: u8 = 2;

static CONNECTED: core::sync::atomic::AtomicBool = core::sync::atomic::AtomicBool::new(false);

/// The profile in use and, one bit each, the profiles with a host: kept
/// for the configurator, which asks from outside this module's task.
static PROFILE: core::sync::atomic::AtomicU8 = core::sync::atomic::AtomicU8::new(0);
static PAIRED: core::sync::atomic::AtomicU8 = core::sync::atomic::AtomicU8::new(0);

/// Note what `bonds` holds, after loading and after every change.
fn note_profiles(bonds: &Bonds<'_>) {
    use core::sync::atomic::Ordering::Relaxed;
    let paired =
        bonds.profiles().iter().enumerate().fold(0u8, |bits, (at, host)| bits | ((host.is_some() as u8) << at));
    PROFILE.store(bonds.active() as u8, Relaxed);
    PAIRED.store(paired, Relaxed);
}

/// Keys go over Bluetooth while its host is connected, even with a
/// computer on USB. The bring-up build starts so: it is for trying
/// Bluetooth on a board that gets its power from the computer's USB port.
static PREFER_BLUETOOTH: core::sync::atomic::AtomicBool =
    core::sync::atomic::AtomicBool::new(cfg!(feature = "bringup"));

pub fn prefers_bluetooth() -> bool {
    PREFER_BLUETOOTH.load(core::sync::atomic::Ordering::Relaxed)
}

pub fn prefer_bluetooth(on: bool) {
    PREFER_BLUETOOTH.store(on, core::sync::atomic::Ordering::Relaxed);
}

/// The hosts this keyboard is paired with, for [`jmk_proto::Request::GetWireless`].
pub fn status() -> jmk_proto::WirelessStatus {
    use core::sync::atomic::Ordering::Relaxed;
    jmk_proto::WirelessStatus {
        profile: PROFILE.load(Relaxed),
        paired: PAIRED.load(Relaxed),
        connected: connected(),
        usb: jmk_embassy::usb::configured(),
        prefer_bluetooth: prefers_bluetooth(),
    }
}

/// True while a host is connected over Bluetooth.
pub fn connected() -> bool {
    CONNECTED.load(core::sync::atomic::Ordering::Relaxed)
}

/// The part this board has in a link over the radio.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Link {
    /// No such link is configured.
    None,
    /// Serves hosts and connects to the other half.
    Main,
    /// Waits for the main half to connect.
    Other,
}

/// Profile commands from the keys, for the task that serves hosts.
static COMMANDS: Signal<CriticalSectionRawMutex, Wireless> = Signal::new();

/// Act on a key's profile command: [`Wireless::Profile`],
/// [`Wireless::NextProfile`], [`Wireless::PreviousProfile`] or
/// [`Wireless::ForgetProfile`]. The others are not for this module.
pub fn command(command: Wireless) {
    COMMANDS.signal(command);
}

/// Read by the task that serves hosts or the main half, and by the one
/// that connects to the other half.
static LINK: Watch<CriticalSectionRawMutex, Link, 2> = Watch::new();

/// Asked to forget the other half; see [`jmk_proto::Request::ForgetOtherHalf`].
static FORGET_PARTNER: Signal<CriticalSectionRawMutex, ()> = Signal::new();

pub fn forget_other_half() {
    FORGET_PARTNER.signal(());
}

static OTHER_HALF: core::sync::atomic::AtomicBool = core::sync::atomic::AtomicBool::new(false);

/// This board is the other half of a split: it serves the main half and no host.
pub fn is_other_half() -> bool {
    OTHER_HALF.load(core::sync::atomic::Ordering::Relaxed)
}

/// Take up this part in the link from now on.
pub fn set_link(link: Link) {
    OTHER_HALF.store(link == Link::Other, core::sync::atomic::Ordering::Relaxed);
    log::info!(
        "link: this half is {}",
        match link {
            Link::None => "no half of a wireless split",
            Link::Main => "the main half",
            Link::Other => "the other half",
        }
    );
    LINK.sender().send(link);
}

/// The link service and its characteristics ("JMK" and a number, then
/// random digits), as they go over the air: lowest byte first.
const LINK_SERVICE: [u8; 16] = 0x4a4d4b01_2c1f_4e7b_9d53_6b1f0a7c5e01_u128.to_le_bytes();
const LINK_TO_OTHER: [u8; 16] = 0x4a4d4b02_2c1f_4e7b_9d53_6b1f0a7c5e01_u128.to_le_bytes();
const LINK_TO_MAIN: [u8; 16] = 0x4a4d4b03_2c1f_4e7b_9d53_6b1f0a7c5e01_u128.to_le_bytes();
/// Bytes per packet: what fits without negotiating a larger one.
const LINK_CHUNK: usize = 20;

static REPORT_MAP: [u8; REPORT_MAP_SIZE] =
    report_map(KEYBOARD_REPORT_ID, CONSUMER_REPORT_ID, MOUSE_REPORT_ID, CONFIG_REPORT_ID);

/// HID version 1.11, no country, remote wake and normally connectable.
const HID_INFORMATION: [u8; 4] = [0x11, 0x01, 0x00, 0x03];
/// Vendor ID from the USB Implementers Forum, then vendor, product and
/// version, as on USB.
const PNP_ID: [u8; 7] = {
    let (vid, pid) = (VID.to_le_bytes(), PID.to_le_bytes());
    [0x02, vid[0], vid[1], pid[0], pid[1], 0x00, 0x01]
};

#[gatt_server]
struct Server {
    hid: HidService,
    battery: BatteryService,
    link: LinkService,
    /// Read by hosts through the stack, never by this code.
    _device_information: DeviceInformationService,
}

/// Report protocol only; the reports are the ones sent over USB. With
/// report IDs in the map, the values here leave the ID out.
#[gatt_service(uuid = service::HUMAN_INTERFACE_DEVICE)]
struct HidService {
    #[characteristic(uuid = characteristic::HID_INFORMATION, read, value = HID_INFORMATION)]
    information: [u8; 4],
    #[characteristic(uuid = characteristic::REPORT_MAP, read, value = REPORT_MAP, permissions(encrypted))]
    report_map: [u8; REPORT_MAP_SIZE],
    #[characteristic(uuid = characteristic::HID_CONTROL_POINT, write_without_response, permissions(encrypted))]
    control_point: u8,
    #[descriptor(uuid = descriptors::REPORT_REFERENCE, read, value = [KEYBOARD_REPORT_ID, INPUT_REPORT])]
    #[characteristic(uuid = characteristic::REPORT, read, notify, permissions(encrypted))]
    keyboard_input: [u8; 8],
    /// Lock-key LEDs.
    #[descriptor(uuid = descriptors::REPORT_REFERENCE, read, value = [KEYBOARD_REPORT_ID, OUTPUT_REPORT])]
    #[characteristic(uuid = characteristic::REPORT, read, write, write_without_response, permissions(encrypted))]
    keyboard_output: [u8; 1],
    #[descriptor(uuid = descriptors::REPORT_REFERENCE, read, value = [CONSUMER_REPORT_ID, INPUT_REPORT])]
    #[characteristic(uuid = characteristic::REPORT, read, notify, permissions(encrypted))]
    consumer_input: [u8; 2],
    #[descriptor(uuid = descriptors::REPORT_REFERENCE, read, value = [MOUSE_REPORT_ID, INPUT_REPORT])]
    #[characteristic(uuid = characteristic::REPORT, read, notify, permissions(encrypted))]
    mouse_input: [u8; 7],
    /// Frames to the configurator.
    #[descriptor(uuid = descriptors::REPORT_REFERENCE, read, value = [CONFIG_REPORT_ID, INPUT_REPORT])]
    #[characteristic(uuid = characteristic::REPORT, read, notify, value = [0; REPORT_SIZE], permissions(encrypted))]
    config_input: [u8; REPORT_SIZE],
    /// Frames from the configurator.
    #[descriptor(uuid = descriptors::REPORT_REFERENCE, read, value = [CONFIG_REPORT_ID, OUTPUT_REPORT])]
    #[characteristic(
        uuid = characteristic::REPORT,
        read,
        write,
        write_without_response,
        value = [0; REPORT_SIZE],
        permissions(encrypted)
    )]
    config_output: [u8; REPORT_SIZE],
}

/// The cable's two directions. The bytes are a stream: where one packet
/// ends means nothing.
#[gatt_service(uuid = LINK_SERVICE)]
struct LinkService {
    #[characteristic(uuid = LINK_TO_OTHER, write_without_response, permissions(encrypted))]
    to_other: Vec<u8, LINK_CHUNK>,
    #[characteristic(uuid = LINK_TO_MAIN, notify, permissions(encrypted))]
    to_main: Vec<u8, LINK_CHUNK>,
}

#[gatt_service(uuid = service::BATTERY)]
struct BatteryService {
    #[characteristic(uuid = characteristic::BATTERY_LEVEL, read, notify)]
    level: u8,
}

#[gatt_service(uuid = service::DEVICE_INFORMATION)]
struct DeviceInformationService {
    #[characteristic(uuid = characteristic::MANUFACTURER_NAME_STRING, read, value = MANUFACTURER)]
    manufacturer: &'static str,
    #[characteristic(uuid = characteristic::MODEL_NUMBER_STRING, read, value = PRODUCT)]
    model: &'static str,
    #[characteristic(uuid = characteristic::PNP_ID, read, value = PNP_ID)]
    pnp_id: [u8; 7],
}

/// Note a point of the link's set-up in the bring-up record.
fn mark(_point: u8) {
    #[cfg(feature = "bringup")]
    crate::bringup::reached(_point);
}

/// Hears the other half advertising while the main half scans.
struct Found(Signal<NoopRawMutex, Address>);

impl EventHandler for Found {
    fn on_adv_reports(&self, reports: LeAdvReportsIter) {
        for report in reports.flatten() {
            if advertises_link(report.data) {
                self.0.signal(Address { kind: report.addr_kind, addr: report.addr });
            }
        }
    }
}

/// What happened on the link between the halves, for the log. Each is
/// written once and again only after something else: a half that is away
/// would otherwise fill the log with the same line twice a second.
#[derive(Clone, Copy, PartialEq, Eq)]
enum LinkNote {
    NotThere,
    NoKeys,
    BondLost,
    NotSecured,
    Joined,
}

static LAST_LINK_NOTE: core::sync::atomic::AtomicU8 = core::sync::atomic::AtomicU8::new(u8::MAX);

fn link_note(note: LinkNote) {
    if LAST_LINK_NOTE.swap(note as u8, core::sync::atomic::Ordering::Relaxed) == note as u8 {
        return;
    }
    match note {
        LinkNote::NotThere => log::warn!("link: the other half does not answer"),
        LinkNote::NoKeys => {
            log::warn!("link: a board answers at the other half's address, but this half has no keys for it")
        }
        LinkNote::BondLost => {
            log::warn!("link: the other board no longer has this half's keys: the halves have to be paired again")
        }
        LinkNote::NotSecured => log::warn!("link: connected, but the halves could not agree on their keys in time"),
        LinkNote::Joined => log::info!("link: the halves are joined"),
    }
}

/// Whether advertising data lists the link service.
fn advertises_link(mut data: &[u8]) -> bool {
    while let [len, rest @ ..] = data {
        let len = *len as usize;
        if len == 0 || len > rest.len() {
            return false;
        }
        let (field, next) = rest.split_at(len);
        // Incomplete or complete list of 128-bit service UUIDs.
        if matches!(field[0], 0x06 | 0x07) && field[1..].chunks(16).any(|uuid| uuid == LINK_SERVICE) {
            return true;
        }
        data = next;
    }
    false
}

/// Run Bluetooth forever. Returns only if the stack cannot be set up; the
/// keyboard then keeps working over USB.
///
/// `address` must be a static random address. Reports queued in `reports`
/// go to the connected host, and `link` is the firmware's end of the link
/// to the other half.
pub async fn run(
    controller: SoftdeviceController<'_>,
    address: [u8; 6],
    bonds: Bonds<'_>,
    reports: &HidQueues,
    config: &ConfigQueues,
    link: &LinkQueues,
    name: &str,
) {
    let mut resources: HostResources<DefaultPacketPool, CONNECTIONS_MAX, L2CAP_CHANNELS_MAX, 1, BONDS_MAX> =
        HostResources::new();
    let stack = trouble_host::new(controller, &mut resources).set_random_address(Address::random(address)).build();
    for bond in bonds.profiles().iter().flatten().chain(bonds.partner()) {
        // Cannot fail: the table has room for all of them.
        let _ = stack.add_bond_information(bond.clone());
    }
    note_profiles(&bonds);
    let bonds = &RefCell::new(bonds);
    let Ok(server) = Server::new_with_config(GapConfig::Peripheral(PeripheralConfig {
        name,
        appearance: &appearance::human_interface_device::KEYBOARD,
    })) else {
        return;
    };
    #[cfg(feature = "bringup")]
    crate::bringup::reached(18);
    let mut runner = stack.runner();
    let mut peripheral = stack.peripheral();
    let mut central = stack.central();
    let found = Found(Signal::new());
    let (Some(mut near_link), Some(mut far_link)) = (LINK.receiver(), LINK.receiver()) else { return };

    let host = async {
        loop {
            // Ends on a controller error; start over rather than stop.
            let _ = runner.run_with_handler(&found).await;
            Timer::after(Duration::from_secs(1)).await;
        }
    };
    // What this board is to others: a keyboard to a host, or the other
    // half to the main one.
    let near = async {
        loop {
            let part = near_link.try_get();
            // The split was switched off, or the halves are to pair anew:
            // forget the other half.
            if part == Some(Link::None) || FORGET_PARTNER.try_take().is_some() {
                let partner = bonds.borrow().partner().cloned();
                if let Some(partner) = partner {
                    let _ = stack.remove_bond_information(partner.identity);
                    let _ = bonds.borrow_mut().set_partner(None);
                    log::info!("link: the other half is forgotten");
                }
            }
            let serve = async {
                loop {
                    if part == Some(Link::Other) {
                        // Keys are pressed on the main half's behalf; a
                        // command left from before is not for later.
                        COMMANDS.reset();
                        if serve_main_half(&stack, &mut peripheral, &server, bonds, link).await.is_err() {
                            Timer::after(Duration::from_secs(1)).await;
                        }
                    } else if let Some(command) =
                        serve_host(&stack, &mut peripheral, &server, bonds, reports, config, name).await
                    {
                        apply(&stack, bonds, command);
                    }
                }
            };
            // Either ends what is served now; the loop then starts over with what holds.
            select3(serve, near_link.changed(), async {
                FORGET_PARTNER.wait().await;
                // Left for the top of the loop to act on.
                FORGET_PARTNER.signal(());
            })
            .await;
        }
    };
    // The main half's connection to the other.
    let far = async {
        loop {
            let as_main = far_link.try_get() == Some(Link::Main);
            let reach = async {
                if !as_main {
                    core::future::pending::<()>().await;
                }
                loop {
                    let _ = reach_other_half(&stack, &mut central, &found, bonds, link).await;
                    Timer::after(Duration::from_millis(500)).await;
                }
            };
            select(reach, far_link.changed()).await;
        }
    };
    join3(host, near, far).await;
}

/// Advertise as a keyboard and serve one host until it disconnects. Ends
/// early, and lets the host go, for a profile command that changes which
/// host to serve; it is returned to be carried out.
async fn serve_host<'values>(
    stack: &Stack<'_, SoftdeviceController<'_>, DefaultPacketPool>,
    peripheral: &mut Peripheral<'values, SoftdeviceController<'_>, DefaultPacketPool>,
    server: &Server<'values>,
    bonds: &RefCell<Bonds<'_>>,
    reports: &HidQueues,
    config: &ConfigQueues,
    name: &str,
) -> Option<Wireless> {
    let commanded = async {
        loop {
            let command = COMMANDS.wait().await;
            if changes_host(&bonds.borrow(), command) {
                return command;
            }
        }
    };
    let serve = async {
        let Ok(connection) = advertise(peripheral, server, name).await else {
            Timer::after(Duration::from_secs(1)).await;
            return None;
        };
        #[cfg(feature = "bringup")]
        crate::bringup::note(format_args!(
            "host {:?}, profile {}",
            connection.raw().peer_address(),
            bonds.borrow().active()
        ));
        // Keys are only handed out to a profile without a host. Without
        // this a pairing would leave none to reconnect with.
        let _ = connection.raw().set_bondable(bonds.borrow().active_host().is_none());
        log::info!(
            "bluetooth: a host connected, profile {} {}",
            bonds.borrow().active() + 1,
            if bonds.borrow().active_host().is_some() { "has its host" } else { "is empty" }
        );
        let trusted = Signal::<NoopRawMutex, ()>::new();
        let serve = async {
            if embassy_time::with_timeout(HOST_SECURITY_TIMEOUT, trusted.wait()).await.is_err() {
                log::warn!("bluetooth: the host did not pair or prove itself in time, let go");
                #[cfg(feature = "bringup")]
                crate::bringup::note(format_args!("host not trusted in time"));
                return;
            }
            log::info!("bluetooth: the host is the profile's own, keys go to it");
            // Whatever was typed while no host listened must not arrive now.
            reports.clear();
            CONNECTED.store(true, core::sync::atomic::Ordering::Relaxed);
            select3(
                send_reports(server, &connection, reports),
                report_battery(server, &connection),
                send_config(server, &connection, config),
            )
            .await;
        };
        let ended = select(handle_events(stack, server, &connection, bonds, &trusted, config), serve).await;
        CONNECTED.store(false, core::sync::atomic::Ordering::Relaxed);
        config.radio_gone();
        if let Either::Second(()) = ended {
            connection.raw().disconnect();
        }
        None
    };
    match select(serve, commanded).await {
        Either::First(none) => none,
        Either::Second(command) => {
            // The connection, if there was one, ended with its future;
            // make sure the host hears so at once.
            CONNECTED.store(false, core::sync::atomic::Ordering::Relaxed);
            config.radio_gone();
            Some(command)
        }
    }
}

/// Whether a profile command changes the host to serve.
fn changes_host(bonds: &Bonds<'_>, command: Wireless) -> bool {
    match command {
        Wireless::Profile(profile) => (profile as usize) < PROFILES && profile as usize != bonds.active(),
        Wireless::NextProfile | Wireless::PreviousProfile => PROFILES > 1,
        Wireless::ForgetProfile => bonds.active_host().is_some(),
        Wireless::PreferUsb | Wireless::PreferBluetooth | Wireless::ToggleOutput => false,
    }
}

/// Carry out a profile command that [`changes_host`]. If flash fails, the
/// change lasts until the next restart.
fn apply(
    stack: &Stack<'_, SoftdeviceController<'_>, DefaultPacketPool>,
    bonds: &RefCell<Bonds<'_>>,
    command: Wireless,
) {
    let mut bonds = bonds.borrow_mut();
    let active = bonds.active();
    let _ = match command {
        Wireless::Profile(profile) => bonds.set_active(profile as usize),
        Wireless::NextProfile => bonds.set_active((active + 1) % PROFILES),
        Wireless::PreviousProfile => bonds.set_active((active + PROFILES - 1) % PROFILES),
        Wireless::ForgetProfile => {
            if let Some(host) = bonds.active_host() {
                let _ = stack.remove_bond_information(host.identity);
            }
            bonds.set_active_host(None)
        }
        Wireless::PreferUsb | Wireless::PreferBluetooth | Wireless::ToggleOutput => Ok(()),
    };
    note_profiles(&bonds);
    #[cfg(feature = "bringup")]
    crate::bringup::note(format_args!("{:?}: profile {} now", command, bonds.active()));
}

/// Judge a host's security event: whether it is the host of the profile in
/// use, or just paired into it while it was empty.
fn judge_host(
    stack: &Stack<'_, SoftdeviceController<'_>, DefaultPacketPool>,
    bonds: &RefCell<Bonds<'_>>,
    event: &GattConnectionEvent<'_, '_, DefaultPacketPool>,
) -> Trust {
    let mut bonds = bonds.borrow_mut();
    let own =
        |bond: &BondInformation| bonds.active_host().is_some_and(|host| host.identity.match_identity(&bond.identity));
    match event {
        // Reconnected with the keys of an earlier pairing.
        GattConnectionEvent::Encrypted { bond: Some(used), .. } => {
            if own(used) {
                Trust::Granted
            } else {
                // The host of another profile.
                log::warn!("bluetooth: refused, that host belongs to another profile");
                Trust::Refused
            }
        }
        GattConnectionEvent::PairingComplete { bond: Some(bond), .. } => {
            if bonds.active_host().is_none() || own(bond) {
                // If flash fails the bond lasts until the next restart.
                let kept = bonds.set_active_host(Some(bond.clone())).is_ok();
                note_profiles(&bonds);
                log::info!(
                    "bluetooth: paired into profile {}{}",
                    bonds.active() + 1,
                    if kept { "" } else { ", not written to flash" }
                );
                Trust::Granted
            } else {
                // Keys are not handed out then, so this should not come;
                // if it does, they are not kept.
                let _ = stack.remove_bond_information(bond.identity);
                log::warn!("bluetooth: refused a pairing, the profile has another host");
                Trust::Refused
            }
        }
        // A pairing without keys decides nothing: the stack reports one
        // too when the profile's host encrypts with its keys, and a
        // stranger that pairs so is never granted and times out.
        GattConnectionEvent::PairingComplete { bond: None, .. } => {
            log::info!("bluetooth: a pairing left no keys to keep");
            Trust::Open
        }
        GattConnectionEvent::PairingFailed(_) => {
            log::warn!("bluetooth: pairing failed");
            Trust::Open
        }
        GattConnectionEvent::Disconnected { .. } => {
            log::info!("bluetooth: the host is gone");
            Trust::Open
        }
        _ => Trust::Open,
    }
}

/// What a security event on the link means for it.
enum Trust {
    /// The other board proved it is the other half, or just became it.
    Granted,
    /// The other board is not the other half: end the connection.
    Refused,
    /// Nothing that decides it.
    Open,
}

/// Judge a pairing that just completed on the link. The first one that
/// leaves keys makes the other board the other half. A later one that
/// leaves keys comes from a board without ours, whatever address it uses.
/// One that leaves none decides nothing: the stack reports it too when the
/// halves meet again and encrypt with their keys, and a stranger gets no
/// further with it.
fn judge_pairing(bonds: &RefCell<Bonds<'_>>, bond: Option<BondInformation>) -> Trust {
    let has_partner = bonds.borrow().partner().is_some();
    #[cfg(feature = "bringup")]
    crate::bringup::note(format_args!("paired: had partner {}, got keys {}", has_partner, bond.is_some()));
    match (has_partner, bond) {
        (false, Some(bond)) => match bonds.borrow_mut().set_partner(Some(bond)) {
            Ok(()) => Trust::Granted,
            Err(_) => Trust::Refused,
        },
        (true, Some(_)) => Trust::Refused,
        (_, None) => Trust::Open,
    }
}

/// After a connection on the link: a board that paired without becoming
/// the other half may have pushed the other half's keys out of the stack.
fn restore_partner(stack: &Stack<'_, SoftdeviceController<'_>, DefaultPacketPool>, bonds: &RefCell<Bonds<'_>>) {
    if let Some(partner) = bonds.borrow().partner() {
        let _ = stack.add_bond_information(partner.clone());
    }
}

/// As the other half: judge a link that became encrypted. There the
/// event names the keys of an earlier pairing that were used.
fn judge_encryption(bonds: &RefCell<Bonds<'_>>, bond: Option<BondInformation>) -> Trust {
    #[cfg(feature = "bringup")]
    crate::bringup::note(format_args!(
        "encrypted: partner {:?}, with keys of {:?}",
        bonds.borrow().partner().map(|b| b.identity.addr),
        bond.as_ref().map(|b| b.identity.addr)
    ));
    match (bonds.borrow().partner(), bond) {
        (Some(partner), Some(bond)) if partner.identity.match_identity(&bond.identity) => Trust::Granted,
        // Encrypted by a pairing just now: that event decides.
        (_, None) => Trust::Open,
        // A bonded host, say, that found this service.
        _ => Trust::Refused,
    }
}

/// As the other half: advertise the link service and move the link's
/// bytes for as long as the main half stays connected.
async fn serve_main_half<'values>(
    stack: &Stack<'_, SoftdeviceController<'_>, DefaultPacketPool>,
    peripheral: &mut Peripheral<'values, SoftdeviceController<'_>, DefaultPacketPool>,
    server: &Server<'values>,
    bonds: &RefCell<Bonds<'_>>,
    link: &LinkQueues,
) -> Result<(), ()> {
    let mut data = [0; 31];
    let len = AdStructure::encode_slice(
        &[
            AdStructure::Flags(LE_GENERAL_DISCOVERABLE | BR_EDR_NOT_SUPPORTED),
            AdStructure::CompleteServiceUuids128(&[LINK_SERVICE]),
        ],
        &mut data,
    )
    .map_err(|_| ())?;
    let advertiser = peripheral
        .advertise(
            &Default::default(),
            Advertisement::ConnectableScannableUndirected { adv_data: &data[..len], scan_data: &[] },
        )
        .await
        .map_err(|_| ())?;
    let connection = advertiser.accept().await.map_err(|_| ())?.with_attribute_server(server).map_err(|_| ())?;
    #[cfg(feature = "bringup")]
    crate::bringup::note(format_args!("other: main half {:?}", connection.raw().peer_address()));
    // Keys are only handed out while there is no other half yet.
    let _ = connection.raw().set_bondable(bonds.borrow().partner().is_none());
    let trusted = Signal::<NoopRawMutex, ()>::new();
    // The stack remembers a bonded peer's subscription from its last
    // connection, so sending could start before the main half, maybe
    // just restarted, has set itself up; it then never did, and the link
    // dropped. It writes only once it has subscribed: wait for that.
    let listening = Signal::<NoopRawMutex, ()>::new();
    let receive = async {
        let mut granted = false;
        #[cfg(feature = "bringup")]
        let mut heard = false;
        loop {
            let trust = match connection.next().await {
                GattConnectionEvent::Disconnected { reason } => {
                    #[cfg(feature = "bringup")]
                    crate::bringup::note(format_args!("other: gone {:?}", reason));
                    let _ = reason;
                    return;
                }
                GattConnectionEvent::PairingComplete { bond, .. } => judge_pairing(bonds, bond),
                GattConnectionEvent::Encrypted { bond, .. } => judge_encryption(bonds, bond),
                #[cfg(feature = "bringup")]
                GattConnectionEvent::PairingFailed(error) => {
                    crate::bringup::note(format_args!("other: pairing failed {:?}", error));
                    Trust::Open
                }
                GattConnectionEvent::BondLost => {
                    #[cfg(feature = "bringup")]
                    crate::bringup::note(format_args!("other: bond lost"));
                    link_note(LinkNote::BondLost);
                    Trust::Refused
                }
                GattConnectionEvent::Gatt { event } => {
                    if let GattEvent::Write(write) = &event {
                        if granted && write.handle() == server.link.to_other.handle {
                            write.with_data(|_, bytes| link.deliver(bytes));
                            listening.signal(());
                            #[cfg(feature = "bringup")]
                            if !core::mem::replace(&mut heard, true) {
                                crate::bringup::note(format_args!("other: first bytes in"));
                            }
                        }
                    }
                    if let Ok(reply) = event.accept() {
                        reply.send().await;
                    }
                    Trust::Open
                }
                _ => Trust::Open,
            };
            match trust {
                Trust::Granted => {
                    granted = true;
                    trusted.signal(());
                }
                Trust::Refused => return,
                Trust::Open => {}
            }
        }
    };
    let send = async {
        // A board that does not get there in time is dropped.
        if embassy_time::with_timeout(LINK_SECURITY_TIMEOUT, trusted.wait()).await.is_err() {
            return;
        }
        listening.wait().await;
        let mut buf = [0u8; LINK_CHUNK];
        #[cfg(feature = "bringup")]
        let mut said = true;
        loop {
            let len = link.outgoing(&mut buf).await;
            // Fails while the main half has not subscribed yet; the bytes
            // are lost then and the firmware repeats its state.
            if let Ok(chunk) = Vec::from_slice(&buf[..len]) {
                let _sent = server.link.to_main.notify(&connection, &chunk, true).await;
                #[cfg(feature = "bringup")]
                if _sent.is_ok() != said {
                    said = _sent.is_ok();
                    crate::bringup::note(format_args!("other: sending {:?}", _sent));
                }
            }
        }
    };
    select(receive, send).await;
    connection.raw().disconnect();
    restore_partner(stack, bonds);
    Ok(())
}

/// As the main half: find the other half, connect, and move the link's
/// bytes until the connection ends.
async fn reach_other_half<'d>(
    stack: &Stack<'_, SoftdeviceController<'d>, DefaultPacketPool>,
    central: &mut Central<'_, SoftdeviceController<'d>, DefaultPacketPool>,
    found: &Found,
    bonds: &RefCell<Bonds<'_>>,
    link: &LinkQueues,
) -> Result<(), ()> {
    found.0.reset();
    restore_partner(stack, bonds);
    let partner = bonds.borrow().partner().map(|partner| partner.identity.addr);
    let other = if let Some(partner) = partner {
        // The halves use fixed addresses, so the other half is known by
        // its own; whether a board there really is it shows below.
        partner
    } else {
        let mut scanner = Scanner::new(central);
        let listen = ScanConfig {
            active: false,
            interval: Duration::from_millis(60),
            window: Duration::from_millis(30),
            ..Default::default()
        };
        let _scanning = scanner.scan(&listen).await.map_err(|_error| {
            #[cfg(feature = "bringup")]
            crate::bringup::note(format_args!("scan: {:?}", _error));
        })?;
        mark(21);
        let other = found.0.wait().await;
        mark(22);
        other
    };
    let config = ConnectConfig {
        scan_config: ScanConfig { filter_accept_list: &[other], ..Default::default() },
        // As often as Bluetooth allows: a key press waits for the next
        // connection event.
        connect_params: RequestedConnParams {
            min_connection_interval: Duration::from_micros(7500),
            max_connection_interval: Duration::from_micros(7500),
            max_latency: 0,
            supervision_timeout: Duration::from_secs(2),
            ..Default::default()
        },
    };
    // Scanning stops a moment after the scan above is let go, and until
    // then the controller refuses to connect ("command disallowed").
    let mut attempts = 0;
    let connection = loop {
        Timer::after(Duration::from_millis(50)).await;
        match central.connect(&config).await {
            Ok(connection) => break connection,
            Err(_error) => {
                attempts += 1;
                if attempts == 10 {
                    link_note(LinkNote::NotThere);
                    #[cfg(feature = "bringup")]
                    crate::bringup::note(format_args!("connect to {:?}: {:?}", other, _error));
                    return Err(());
                }
            }
        }
    };
    mark(23);
    // Encrypt, with the keys of the other half or by pairing with a board
    // that is to become it, before a byte of the link moves.
    let _ = connection.set_bondable(partner.is_none());
    let secure = async {
        // With the other half's keys in the stack it encrypts with them,
        // and says "bond lost" before it would pair anew. Without them it
        // would pair with whoever is there: make sure of them first.
        if partner.is_some() && !connection.is_bonded_peer() {
            link_note(LinkNote::NoKeys);
            return Err(());
        }
        connection.request_security().map_err(|_| ())?;
        loop {
            let trust = match connection.next().await {
                ConnectionEvent::Disconnected { reason } => {
                    #[cfg(feature = "bringup")]
                    crate::bringup::note(format_args!("main: gone {:?}", reason));
                    let _ = reason;
                    Trust::Refused
                }
                ConnectionEvent::PairingFailed(error) => {
                    #[cfg(feature = "bringup")]
                    crate::bringup::note(format_args!("main: pairing failed {:?}", error));
                    let _ = error;
                    Trust::Refused
                }
                ConnectionEvent::BondLost => {
                    #[cfg(feature = "bringup")]
                    crate::bringup::note(format_args!("main: bond lost"));
                    link_note(LinkNote::BondLost);
                    Trust::Refused
                }
                ConnectionEvent::PairingComplete { bond, .. } => judge_pairing(bonds, bond),
                // On this side the event does not say which keys were
                // used; see above for why they were the other half's.
                ConnectionEvent::Encrypted { .. } if partner.is_some() => Trust::Granted,
                _ => Trust::Open,
            };
            match trust {
                Trust::Granted => return Ok(()),
                Trust::Refused => return Err(()),
                Trust::Open => {}
            }
        }
    };
    if !matches!(embassy_time::with_timeout(LINK_SECURITY_TIMEOUT, secure).await, Ok(Ok(()))) {
        mark(31);
        link_note(LinkNote::NotSecured);
        connection.disconnect();
        restore_partner(stack, bonds);
        return Err(());
    }
    mark(15);
    link_note(LinkNote::Joined);
    let client = GattClient::<_, DefaultPacketPool, 4>::new(stack, &connection).await.map_err(|_| mark(29))?;
    mark(24);
    let exchange = async {
        let services = client.services_by_uuid(&Uuid::new_long(LINK_SERVICE)).await.map_err(|_| ())?;
        let service = services.first().ok_or(())?;
        mark(25);
        let to_other: Characteristic<[u8]> =
            client.characteristic_by_uuid(service, &Uuid::new_long(LINK_TO_OTHER)).await.map_err(|_| ())?;
        let to_main: Characteristic<[u8]> =
            client.characteristic_by_uuid(service, &Uuid::new_long(LINK_TO_MAIN)).await.map_err(|_| ())?;
        let mut incoming = client.subscribe(&to_main, false).await.map_err(|_| mark(30))?;
        mark(26);
        let send = async {
            let mut buf = [0u8; LINK_CHUNK];
            #[cfg(feature = "bringup")]
            let mut wrote = false;
            loop {
                let len = link.outgoing(&mut buf).await;
                if let Err(_error) = client.write_characteristic_without_response(&to_other, &buf[..len]).await {
                    #[cfg(feature = "bringup")]
                    crate::bringup::note(format_args!("main: send {:?}", _error));
                    return;
                }
                #[cfg(feature = "bringup")]
                if !core::mem::replace(&mut wrote, true) {
                    crate::bringup::note(format_args!("main: first bytes out"));
                }
            }
        };
        let receive = async {
            #[cfg(feature = "bringup")]
            let mut heard = false;
            loop {
                link.deliver(incoming.next().await.as_ref());
                #[cfg(feature = "bringup")]
                if !core::mem::replace(&mut heard, true) {
                    crate::bringup::note(format_args!("main: first bytes in"));
                }
            }
        };
        // A pairing now could only be an attempt to swap the keys.
        let gone = async {
            while !matches!(
                connection.next().await,
                ConnectionEvent::Disconnected { .. } | ConnectionEvent::PairingComplete { .. }
            ) {}
        };
        select3(send, receive, gone).await;
        Ok::<(), ()>(())
    };
    let result = match select(client.task(), exchange).await {
        Either::First(_) => Err(()),
        Either::Second(result) => result,
    };
    connection.disconnect();
    restore_partner(stack, bonds);
    result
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
            // Only the one a host looks for: with the serial in the name,
            // a second one would not fit the 31 bytes.
            AdStructure::IncompleteServiceUuids16(&[service::HUMAN_INTERFACE_DEVICE.to_le_bytes()]),
            AdStructure::Unknown {
                ty: 0x19, // Appearance
                data: &appearance::human_interface_device::KEYBOARD.to_le_bytes(),
            },
            AdStructure::CompleteLocalName(name.as_bytes()),
        ],
        &mut data,
    )?;
    #[cfg(feature = "bringup")]
    crate::bringup::reached(19);
    let advertiser = peripheral
        .advertise(
            &Default::default(),
            Advertisement::ConnectableScannableUndirected { adv_data: &data[..len], scan_data: &[] },
        )
        .await?;
    #[cfg(feature = "bringup")]
    crate::bringup::reached(20);
    let connection = advertiser.accept().await?;
    Ok(connection.with_attribute_server(server)?)
}

/// Answer the host until it disconnects or is refused, and say when it
/// has shown to be the profile's own.
async fn handle_events(
    stack: &Stack<'_, SoftdeviceController<'_>, DefaultPacketPool>,
    server: &Server<'_>,
    connection: &GattConnection<'_, '_, DefaultPacketPool>,
    bonds: &RefCell<Bonds<'_>>,
    trusted: &Signal<NoopRawMutex, ()>,
    config: &ConfigQueues,
) {
    let mut granted = false;
    loop {
        let event = connection.next().await;
        match judge_host(stack, bonds, &event) {
            Trust::Granted => {
                granted = true;
                trusted.signal(());
            }
            Trust::Refused => {
                #[cfg(feature = "bringup")]
                crate::bringup::note(format_args!("host refused"));
                connection.raw().disconnect();
                return;
            }
            Trust::Open => {}
        }
        match event {
            GattConnectionEvent::Disconnected { reason } => {
                #[cfg(feature = "bringup")]
                crate::bringup::note(format_args!("host gone: {:?}", reason));
                let _ = reason;
                return;
            }
            #[cfg(feature = "bringup")]
            GattConnectionEvent::PairingFailed(error) => {
                crate::bringup::note(format_args!("pairing failed: {:?}", error));
            }
            GattConnectionEvent::Gatt { event } => {
                // Reads and writes are served from the attribute table.
                // The lock keys' state is passed on to the indicator
                // lights; a suspend through the control point is not acted
                // on.
                if let GattEvent::Write(write) = &event {
                    if granted && write.handle() == server.hid.keyboard_output.handle {
                        write.with_data(|_, bytes| bytes.first().copied().map(jmk_embassy::usb::set_locks));
                    }
                    // The configurator, from a host that is this profile's own.
                    if granted && write.handle() == server.hid.config_output.handle {
                        write.with_data(|_, bytes| {
                            let mut frame = [0u8; REPORT_SIZE];
                            let len = bytes.len().min(REPORT_SIZE);
                            frame[..len].copy_from_slice(&bytes[..len]);
                            config.from_radio(frame);
                        });
                    }
                }
                if let Ok(reply) = event.accept() {
                    reply.send().await;
                }
            }
            _ => {}
        }
    }
}

/// Notify the host of queued reports. Fails quietly while the host has not
/// subscribed; the next report carries the complete state again.
async fn send_reports(
    server: &Server<'_>,
    connection: &GattConnection<'_, '_, DefaultPacketPool>,
    reports: &HidQueues,
) {
    loop {
        match select3(reports.keyboard.receive(), reports.consumer.receive(), reports.mouse.receive()).await {
            Either3::First(report) => {
                let _ = server.hid.keyboard_input.notify(connection, &report, true).await;
            }
            Either3::Second(usage) => {
                let _ = server.hid.consumer_input.notify(connection, &usage.to_le_bytes(), true).await;
            }
            Either3::Third(report) => {
                let _ = server.hid.mouse_input.notify(connection, &report, true).await;
            }
        }
    }
}

/// Notify the host of the keyboard's frames for the configurator. They
/// only come while a configurator there has spoken last.
async fn send_config(
    server: &Server<'_>,
    connection: &GattConnection<'_, '_, DefaultPacketPool>,
    config: &ConfigQueues,
) {
    loop {
        let frame = config.next_for_radio().await;
        let _ = server.hid.config_input.notify(connection, &frame, true).await;
    }
}

async fn report_battery(server: &Server<'_>, connection: &GattConnection<'_, '_, DefaultPacketPool>) {
    let mut reported = None;
    loop {
        let level = battery::level_percent();
        if reported != Some(level) {
            let _ = server.battery.level.notify(connection, &level, true).await;
            reported = Some(level);
        }
        Timer::after(Duration::from_secs(60)).await;
    }
}
