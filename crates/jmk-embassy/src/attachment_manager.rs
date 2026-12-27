//! Every attachment of the keyboard, and the task that runs them. They
//! are run together because devices of any category may share an I2C bus.
//!
//! A new [`Category`] gets a place in [`AttachmentManager`] and in each of its
//! methods.

use core::cell::Ref;

use embassy_futures::select::{
    select,
    Either,
};
use embassy_sync::blocking_mutex::raw::NoopRawMutex;
use embassy_sync::signal::Signal;
use embassy_time::Timer;
use heapless::Vec;
use jmk_device::channels::MovementChannel;
use jmk_proto::{
    Chip,
    DisplayConfig,
    FoundSensor,
    Pointer,
    MAX_FOUND_SENSORS,
};

use crate::attachment::Category;
use crate::buses::Buses;
use crate::display::{
    DisplayAttachments,
    DisplayChannel,
};
use crate::pointers::{
    BusStuck,
    PointerAttachments,
    PointerPort,
};
use crate::wiring::{
    Parts,
    Wiring,
};

pub struct AttachmentManager<'a, P: PointerPort> {
    buses: &'a Buses<P>,
    pointer_attachments: PointerAttachments<'a, P>,
    display_attachments: DisplayAttachments<'a, P>,
}

impl<'a, P: PointerPort> AttachmentManager<'a, P> {
    pub fn new(buses: &'a Buses<P>) -> Self {
        Self { buses, pointer_attachments: Category::new(buses), display_attachments: Category::new(buses) }
    }

    /// Stop the devices that are not among the `wanted` parts, and let go of
    /// their pins.
    async fn clear_removed(&self, wanted: &Parts) {
        self.pointer_attachments.clear_removed(&wanted.pointers).await;
        self.display_attachments.clear_removed(wanted.display.as_slice()).await;
        self.buses.close_unused();
    }

    /// Have a device running for each of the `wanted` parts.
    fn ensure_configured(&self, wanted: &Parts) {
        self.pointer_attachments.ensure_configured(&wanted.pointers);
        self.display_attachments.ensure_configured(wanted.display.as_slice());
    }

    /// Run the devices, also those that come later, until a bus is stuck.
    async fn run(&self) -> BusStuck {
        match select(self.pointer_attachments.run(), self.display_attachments.run()).await {
            Either::First(stuck) | Either::Second(stuck) => stuck,
        }
    }
}

/// Where the main loop finds the channels of the devices that run, and others
/// on their buses. A port that runs none gives it `()`.
// One thread runs the keyboard: see `Attachment`.
#[allow(async_fn_in_trait)]
pub trait Channels {
    /// The devices on the I2C buses in use, besides the `configured` ones,
    /// which are not asked: their drivers are talking to them. Asks only for
    /// devices that a category has a driver for.
    async fn find_on_buses_in_use(&self, configured: &[FoundSensor]) -> Vec<FoundSensor, MAX_FOUND_SENSORS>;
    fn pointer_channel_for(&self, pointer: &Pointer) -> Option<Ref<'_, MovementChannel>>;
    fn display_channel_for(&self, display: &DisplayConfig) -> Option<Ref<'_, DisplayChannel>>;
}

impl<P: PointerPort> Channels for AttachmentManager<'_, P> {
    async fn find_on_buses_in_use(&self, configured: &[FoundSensor]) -> Vec<FoundSensor, MAX_FOUND_SENSORS> {
        let mut all_found = Vec::new();
        for (sda, scl) in self.buses.i2c_in_use() {
            let Ok(mut bus) = self.buses.i2c(sda, scl) else { continue };
            let pointers = Chip::ALL.into_iter().filter_map(|chip| chip.address());
            for address in pointers.chain(DisplayConfig::ADDRESSES) {
                let device = FoundSensor { address, sda, scl };
                if !configured.contains(&device) && bus.answers(address).await {
                    // Has room for every address on two buses, which is as
                    // many as a chip has.
                    let _ = all_found.push(device);
                }
            }
        }
        all_found
    }

    fn pointer_channel_for(&self, pointer: &Pointer) -> Option<Ref<'_, MovementChannel>> {
        self.pointer_attachments.channel_for(pointer)
    }

    fn display_channel_for(&self, display: &DisplayConfig) -> Option<Ref<'_, DisplayChannel>> {
        self.display_attachments.channel_for(display)
    }
}

impl Channels for () {
    async fn find_on_buses_in_use(&self, _: &[FoundSensor]) -> Vec<FoundSensor, MAX_FOUND_SENSORS> {
        Vec::new()
    }

    fn pointer_channel_for(&self, _: &Pointer) -> Option<Ref<'_, MovementChannel>> {
        None
    }

    fn display_channel_for(&self, _: &DisplayConfig) -> Option<Ref<'_, DisplayChannel>> {
        None
    }
}

/// Run the attachments of the configuration, forever.
pub async fn run<P: PointerPort>(wiring: &Wiring, attachment_manager: &AttachmentManager<'_, P>) -> ! {
    let stuck = Signal::new();
    let opened_again = Signal::new();
    let driving = drive(attachment_manager, &stuck, &opened_again);
    match select(driving, follow(wiring, attachment_manager, &stuck, &opened_again)).await {
        Either::First(never) | Either::Second(never) => never,
    }
}

type Told = Signal<NoopRawMutex, ()>;

/// Run the devices. After a stuck bus they wait until the buses were opened
/// again.
async fn drive<P: PointerPort>(attachment_manager: &AttachmentManager<'_, P>, stuck: &Told, opened_again: &Told) -> ! {
    loop {
        let BusStuck = attachment_manager.run().await;
        opened_again.reset();
        stuck.signal(());
        opened_again.wait().await;
    }
}

/// Keep what runs the same as what is configured.
async fn follow<P: PointerPort>(
    wiring: &Wiring,
    attachment_manager: &AttachmentManager<'_, P>,
    stuck: &Told,
    opened_again: &Told,
) -> ! {
    let mut parts = wiring.parts().await;
    loop {
        attachment_manager.clear_removed(&parts).await;
        wiring.set_pins_freed();
        attachment_manager.ensure_configured(&parts);
        match select(stuck.wait(), wiring.parts()).await {
            Either::First(()) => {
                log::warn!("a bus is stuck: opening the buses again");
                attachment_manager.clear_removed(&Parts::default()).await;
                // A new list meanwhile waits in `wiring` until it is asked for.
                Timer::after_secs(1).await;
                stuck.reset();
                opened_again.signal(());
            }
            Either::Second(new) => parts = new,
        }
    }
}
