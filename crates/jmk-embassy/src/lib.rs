//! What every Embassy-based port shares: the three USB HID interfaces, the
//! queues between the keyboard logic and the transports, the main loop, the
//! pump for the split cable and the trackball sensor's driver.
//!
//! A port adds the chip: GPIO by number, flash, the USB driver, the UART and
//! how to reset.
#![cfg_attr(not(test), no_std)]

pub mod link;
pub mod logger;
pub mod pmw33xx;
pub mod queue;
pub mod run;
pub mod usb;
pub mod wiring;
