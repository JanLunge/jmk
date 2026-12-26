//! What every Embassy-based port shares: the three USB HID interfaces, the
//! queues between the keyboard logic and the transports, the main loop, the
//! pump for the split cable, and the drivers of the pointing devices and
//! the display.
//!
//! A port adds the chip: GPIO by number, flash, the USB driver, the UART and
//! how to reset.
#![cfg_attr(not(test), no_std)]
// A panic stops the keys until the watchdog restarts the chip, so code that
// runs on a keyboard has no unwrap or expect; tests may.
#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used))]

pub mod attached;
pub mod buses;
pub mod cirque;
pub mod devices;
pub mod display;
pub mod iqs5xx;
pub mod link;
pub mod logger;
pub mod pmw33xx;
pub mod pointers;
pub mod queue;
pub mod run;
pub mod spi;
pub mod usb;
pub mod wiring;
