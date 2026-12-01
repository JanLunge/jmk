//! The firmware's log: what the `log` crate's macros (`log::info!` and the
//! others) write anywhere in the firmware goes into a ring of the newest
//! messages. The main loop sends them to a configurator that asked with
//! [`jmk_proto::Request::WatchLog`]; nobody listening costs only the
//! formatting.
//!
//! Messages keep their place in the ring until newer ones push them out,
//! so a configurator that starts listening late still sees how the
//! keyboard started.

use core::cell::RefCell;
use core::fmt::Write;

use embassy_sync::blocking_mutex::raw::CriticalSectionRawMutex;
use embassy_sync::blocking_mutex::Mutex;
use heapless::Deque;
use jmk_proto::{
    LogLevel,
    String,
    MAX_LOG_TEXT,
};

/// Messages kept; each takes about `MAX_LOG_TEXT` bytes of RAM.
const KEPT: usize = 32;

/// One message, numbered from the start.
#[derive(Clone)]
pub struct Entry {
    pub seq: u32,
    pub level: LogLevel,
    pub text: String<MAX_LOG_TEXT>,
}

struct Ring {
    entries: Deque<Entry, KEPT>,
    next_seq: u32,
}

static RING: Mutex<CriticalSectionRawMutex, RefCell<Ring>> =
    Mutex::new(RefCell::new(Ring { entries: Deque::new(), next_seq: 0 }));

struct Logger;

static LOGGER: Logger = Logger;

/// Start logging. Call once, first thing in `main`, before any task runs.
pub fn init() {
    // SAFETY: called once before anything else logs or sets a logger. The
    // `racy` versions exist for chips without atomic compare-and-swap, such
    // as the RP2040.
    unsafe {
        let _ = log::set_logger_racy(&LOGGER);
        log::set_max_level_racy(log::LevelFilter::Debug);
    }
}

/// The oldest message still kept with a number of `seq` or higher.
pub fn entry(seq: u32) -> Option<Entry> {
    RING.lock(|ring| ring.borrow().entries.iter().find(|entry| entry.seq >= seq).cloned())
}

impl log::Log for Logger {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }

    fn log(&self, record: &log::Record) {
        let mut text = String::new();
        // The last part of the module path is name enough: `cirque`, `run`.
        let module = record.target().rsplit("::").next().unwrap_or_default();
        let _ = write!(Fit(&mut text), "{module}: {}", record.args());
        let level = match record.level() {
            log::Level::Error => LogLevel::Error,
            log::Level::Warn => LogLevel::Warn,
            log::Level::Info => LogLevel::Info,
            log::Level::Debug => LogLevel::Debug,
            log::Level::Trace => LogLevel::Trace,
        };
        RING.lock(|ring| {
            let mut ring = ring.borrow_mut();
            let seq = ring.next_seq;
            ring.next_seq = seq.wrapping_add(1);
            if ring.entries.is_full() {
                ring.entries.pop_front();
            }
            let _ = ring.entries.push_back(Entry { seq, level, text });
        });
    }

    fn flush(&self) {}
}

/// Writes as much as fits and drops the rest, so a long message is cut
/// short rather than lost.
struct Fit<'a>(&'a mut String<MAX_LOG_TEXT>);

impl Write for Fit<'_> {
    fn write_str(&mut self, text: &str) -> core::fmt::Result {
        for c in text.chars() {
            if self.0.push(c).is_err() {
                break;
            }
        }
        Ok(())
    }
}
