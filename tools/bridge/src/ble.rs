//! The bridge over this computer's Bluetooth (btleplug: CoreBluetooth on
//! macOS, BlueZ on Linux, WinRT on Windows).
//!
//! Pairing is left to the operating system: the bridge's characteristics
//! need an encrypted link, so the first read asks the system to pair, and
//! it shows its own dialog for the passkey where the bridge was built with
//! one. On Linux, pair once with `bluetoothctl` instead (see the README).

use std::pin::Pin;
use std::time::{
    Duration,
    Instant,
};

use anyhow::{
    anyhow,
    bail,
    Context,
    Result,
};
use btleplug::api::{
    Central,
    CharPropFlags,
    Characteristic,
    Manager as _,
    Peripheral as _,
    ScanFilter,
    ValueNotification,
    WriteType,
};
use btleplug::platform::{
    Adapter,
    Manager,
    Peripheral,
};
use futures::{
    Stream,
    StreamExt,
};

use crate::protocol::{
    Status,
    INPUT,
    SERVICE,
    STATUS,
};

pub struct BleLink {
    pub name: String,
    peripheral: Peripheral,
    input: Characteristic,
    status: Characteristic,
    notifications: Pin<Box<dyn Stream<Item = ValueNotification> + Send>>,
    last: Option<Status>,
}

async fn adapter() -> Result<Adapter> {
    let manager = Manager::new().await.context("Bluetooth is not available")?;
    manager.adapters().await?.into_iter().next().ok_or_else(|| anyhow!("no Bluetooth adapter"))
}

async fn name_of(peripheral: &Peripheral) -> Option<String> {
    peripheral.properties().await.ok().flatten().and_then(|p| p.local_name)
}

async fn is_bridge(peripheral: &Peripheral) -> bool {
    let Ok(Some(props)) = peripheral.properties().await else { return false };
    props.services.contains(&SERVICE) || props.local_name.is_some_and(|n| n.starts_with("JMK Bridge"))
}

/// Bridges seen within `time`: name and the system's id for each.
pub async fn scan(time: Duration) -> Result<Vec<(String, String)>> {
    let adapter = adapter().await?;
    adapter.start_scan(ScanFilter { services: vec![SERVICE] }).await?;
    tokio::time::sleep(time).await;
    let _ = adapter.stop_scan().await;
    let mut found = Vec::new();
    for peripheral in adapter.peripherals().await? {
        if is_bridge(&peripheral).await {
            let name = name_of(&peripheral).await.unwrap_or_else(|| "(no name)".into());
            found.push((name, peripheral.id().to_string()));
        }
    }
    Ok(found)
}

impl BleLink {
    /// Find a bridge (the one whose name contains `name`, if given),
    /// connect and subscribe to its status.
    pub async fn connect(name: Option<&str>) -> Result<Self> {
        let adapter = adapter().await?;
        // A bridge the system is already connected to does not advertise.
        let mut chosen = None;
        for peripheral in adapter.peripherals().await.unwrap_or_default() {
            if peripheral.is_connected().await.unwrap_or(false) && matches(&peripheral, name).await {
                chosen = Some(peripheral);
                break;
            }
        }
        if chosen.is_none() {
            adapter.start_scan(ScanFilter { services: vec![SERVICE] }).await?;
            let deadline = Instant::now() + Duration::from_secs(10);
            'search: while Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(300)).await;
                for peripheral in adapter.peripherals().await? {
                    if matches(&peripheral, name).await {
                        chosen = Some(peripheral);
                        break 'search;
                    }
                }
            }
            let _ = adapter.stop_scan().await;
        }
        let peripheral = chosen.ok_or_else(|| {
            anyhow!(
                "no bridge found{}: is it plugged in, and not connected to another computer or phone?",
                name.map(|n| format!(" with {n:?} in its name")).unwrap_or_default()
            )
        })?;
        let label = name_of(&peripheral).await.unwrap_or_else(|| "JMK Bridge".into());
        if !peripheral.is_connected().await.unwrap_or(false) {
            tokio::time::timeout(Duration::from_secs(15), peripheral.connect())
                .await
                .context("connecting timed out")?
                .with_context(|| format!("could not connect to {label}"))?;
        }
        peripheral.discover_services().await?;
        let find = |uuid| {
            peripheral
                .characteristics()
                .into_iter()
                .find(|c| c.uuid == uuid && c.service_uuid == SERVICE)
                .ok_or_else(|| anyhow!("{label} lacks the bridge service: other firmware?"))
        };
        let input = find(INPUT)?;
        let status = find(STATUS)?;
        if !status.properties.contains(CharPropFlags::NOTIFY) {
            bail!("{label}: unexpected status characteristic");
        }
        let notifications = peripheral.notifications().await?;
        let mut link = BleLink { name: label, peripheral, input, status, notifications, last: None };
        // The first encrypted access: pairs, or encrypts with the bond.
        let first = link.read_status().await?;
        link.peripheral.subscribe(&link.status).await.context("subscribing to the status")?;
        if !first.trusted {
            // Encrypted, but not with a bond the bridge knows.
            link.wait_for(Duration::from_secs(20), |s| s.trusted).await.map_err(|_| {
                anyhow!(
                    "{} does not trust this computer. Open its pairing window (press its reset button once, or \
                     switch Caps Lock four times within three seconds on the target computer), remove the bridge \
                     from this computer's Bluetooth devices, and connect again.",
                    link.name
                )
            })?;
        }
        Ok(link)
    }

    async fn read_status(&mut self) -> Result<Status> {
        let bytes = tokio::time::timeout(Duration::from_secs(40), self.peripheral.read(&self.status))
            .await
            .context("reading the bridge's status timed out (a pairing dialog waiting?)")?
            .context("reading the bridge's status (pairing refused?)")?;
        let status = Status::parse(&bytes).ok_or_else(|| anyhow!("unknown status format"))?;
        self.last = Some(status);
        Ok(status)
    }

    pub async fn status(&mut self) -> Result<Status> {
        self.read_status().await
    }

    /// Let the bridge go: it serves one connection at a time, and a phone
    /// or another computer may want it next.
    pub async fn close(self) {
        let _ = self.peripheral.disconnect().await;
    }

    pub async fn send(&mut self, packet: &[u8]) -> Result<()> {
        self.peripheral
            .write(&self.input, packet, WriteType::WithResponse)
            .await
            .context("sending to the bridge (connection lost? not trusted?)")
    }

    pub async fn wait_for(&mut self, timeout: Duration, done: impl Fn(&Status) -> bool) -> Result<Status> {
        let deadline = tokio::time::Instant::now() + timeout;
        if let Some(last) = self.last.filter(|s| done(s)) {
            return Ok(last);
        }
        loop {
            let next = tokio::time::timeout_at(deadline, self.notifications.next())
                .await
                .map_err(|_| anyhow!("timed out"))?
                .ok_or_else(|| anyhow!("the bridge disconnected"))?;
            if next.uuid != STATUS {
                continue;
            }
            if let Some(status) = Status::parse(&next.value) {
                self.last = Some(status);
                if done(&status) {
                    return Ok(status);
                }
            }
        }
    }
}

async fn matches(peripheral: &Peripheral, name: Option<&str>) -> bool {
    if !is_bridge(peripheral).await {
        return false;
    }
    match name {
        None => true,
        Some(part) => name_of(peripheral).await.is_some_and(|n| n.contains(part)),
    }
}
