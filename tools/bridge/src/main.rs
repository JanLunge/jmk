//! `jmk-bridge`: type on a computer through the JMK typing bridge.
//!
//! The bridge is an nRF52840 board with the bridge firmware
//! (`firmware/nrf52840`, `--features bridge`) plugged into the target
//! computer's USB port. This tool reaches it over Bluetooth, or through a
//! phone that relays for it (`--via`), and turns text into key presses for
//! the target's keyboard layout.

mod ble;
mod layout;
mod look;
mod protocol;
mod relay;
mod straighten;

use std::io::Read;
use std::time::Duration;

use anyhow::{
    anyhow,
    bail,
    Context,
    Result,
};
use clap::{
    Parser,
    Subcommand,
};
use layout::{
    Layout,
    Stroke,
};
use protocol::{
    Op,
    Status,
};

#[derive(Parser)]
#[command(name = "jmk-bridge", version, about = "Type on a computer through the JMK typing bridge")]
struct Cli {
    /// Keyboard layout the target computer uses (see `layouts`).
    #[arg(long, short, global = true, env = "JMK_BRIDGE_LAYOUT", default_value = "de-win")]
    layout: String,
    /// Only the bridge whose Bluetooth name contains this (e.g. its last
    /// four digits).
    #[arg(long, global = true, env = "JMK_BRIDGE_NAME")]
    name: Option<String>,
    /// Go through a phone running the relay app at this address
    /// (http://host:port), instead of this computer's Bluetooth.
    #[arg(long, global = true, env = "JMK_BRIDGE_VIA")]
    via: Option<String>,
    /// Access token of the relay app.
    #[arg(long, global = true, env = "JMK_BRIDGE_TOKEN", hide_env_values = true)]
    token: Option<String>,
    /// Bytes per packet: 20 works everywhere, up to 64 is faster where the
    /// Bluetooth link allows it.
    #[arg(long, global = true, default_value_t = protocol::PACKET_DEFAULT)]
    packet: usize,
    /// How long a key is held, in milliseconds.
    #[arg(long, global = true, default_value_t = 12)]
    press_ms: u8,
    /// Pause after each key change, in milliseconds. Raise it if the target
    /// drops characters.
    #[arg(long, global = true, default_value_t = 8)]
    gap_ms: u8,
    /// Show what would be typed, without a bridge.
    #[arg(long, global = true)]
    dry_run: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// List bridges in range.
    Scan {
        #[arg(long, default_value_t = 5)]
        seconds: u64,
    },
    /// Connect (pairing if needed) and show the bridge's state: USB, the
    /// target's lock keys, whether keys are held.
    Status,
    /// Type text, character by character.
    Type {
        /// The text; with none, or "-", read it from standard input.
        text: Vec<String>,
        /// Read the text from this file.
        #[arg(long, short)]
        file: Option<String>,
        /// Press Enter after the text.
        #[arg(long, short)]
        enter: bool,
        /// Type characters the layout has no key for as Windows Alt codes
        /// (Alt + keypad digits, Windows-1252 only) instead of refusing.
        #[arg(long)]
        alt_codes: bool,
        /// Leave Caps Lock as it is (normally switched off first).
        #[arg(long)]
        keep_caps_lock: bool,
    },
    /// Press shortcuts in order, e.g. `win+r`, `ctrl+alt+del`, `enter`,
    /// `alt+f4`, `tab`, `f5`. Letters follow the layout.
    Keys {
        #[arg(required = true)]
        chords: Vec<String>,
        /// Wait this long between chords, in milliseconds.
        #[arg(long, default_value_t = 150)]
        between_ms: u16,
    },
    /// Let go of every key.
    Release,
    /// The layouts this tool knows.
    Layouts,
    /// Take a picture with a camera (pointed at the target's screen).
    Look {
        /// Where to write the JPEG.
        #[arg(long, short, default_value = "bridge-look.jpg")]
        output: String,
        /// Camera: /dev/videoN on Linux, a number on macOS.
        #[arg(long)]
        camera: Option<String>,
        /// Keep the camera's picture as it is. Otherwise the screen is
        /// found, straightened and cropped, and the camera's picture, with
        /// the screen outlined, goes next to it as NAME-camera.jpg.
        #[arg(long)]
        raw: bool,
        /// Straighten this picture instead of taking one.
        #[arg(long, conflicts_with = "raw")]
        from: Option<String>,
    },
}

/// Replace the picture at `path` by its screen, straightened, and keep the
/// camera's picture with the screen outlined next to it.
fn straighten_picture(path: &str) -> Result<()> {
    let picture = image::ImageReader::open(path)
        .and_then(|reader| reader.with_guessed_format())
        .with_context(|| path.to_string())?
        .decode()
        .with_context(|| path.to_string())?
        .to_rgb8();
    let camera = match path.rsplit_once('.') {
        Some((stem, ext)) => format!("{stem}-camera.{ext}"),
        None => format!("{path}-camera.jpg"),
    };
    let Some(quad) = straighten::find(&picture) else {
        eprintln!("no screen found in the picture: kept it as the camera took it");
        return Ok(());
    };
    let Some(flat) = straighten::flatten(&picture, quad) else {
        eprintln!("the screen found was too small: kept the picture as the camera took it");
        return Ok(());
    };
    straighten::outline(&picture, quad).save(&camera).with_context(|| camera.clone())?;
    flat.save(path).with_context(|| path.to_string())?;
    eprintln!("straightened the screen; the camera's picture, outlined: {camera}");
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    match &cli.command {
        Command::Layouts => {
            for name in layout::names() {
                let layout = layout::by_name(name).ok_or_else(|| anyhow!("{name}"))?;
                println!("{:8} {}", layout.name, layout.description);
            }
            Ok(())
        }
        Command::Look { output, camera, raw, from } => {
            if let Some(from) = from {
                std::fs::copy(from, output).with_context(|| from.clone())?;
            } else {
                match &cli.via {
                    Some(base) => {
                        let jpeg = relay::Relay::new(base, cli.token.clone())?.frame().await?;
                        std::fs::write(output, jpeg).with_context(|| output.clone())?;
                    }
                    None => look::capture(output, camera.as_deref())?,
                }
            }
            if !raw {
                straighten_picture(output)?;
            }
            println!("{output}");
            Ok(())
        }
        Command::Scan { seconds } => {
            if cli.via.is_some() {
                bail!("scan looks for bridges near this computer; with --via, ask `status`");
            }
            for (name, id) in ble::scan(Duration::from_secs(*seconds)).await? {
                println!("{name}  ({id})");
            }
            Ok(())
        }
        Command::Status => {
            let mut link = connect(&cli).await?;
            let status = link.status().await?;
            println!("{}: {status}", link.name());
            link.close().await;
            Ok(())
        }
        Command::Release => run(&cli, vec![Op::ReleaseAll]).await,
        Command::Keys { chords, between_ms } => {
            let layout = chosen_layout(&cli)?;
            let mut ops = Vec::new();
            for (at, text) in chords.iter().enumerate() {
                if at > 0 {
                    ops.push(Op::Wait(*between_ms));
                }
                let stroke = layout::chord(&layout, text).map_err(|e| anyhow!(e))?;
                if stroke.key == 0 {
                    // Modifiers alone, e.g. "win": hold and let go.
                    ops.push(Op::Hold(stroke));
                    ops.push(Op::LetGo(stroke));
                } else {
                    ops.push(Op::Tap(stroke));
                }
            }
            run(&cli, ops).await
        }
        Command::Type { text, file, enter, alt_codes, keep_caps_lock } => {
            let layout = chosen_layout(&cli)?;
            let mut content = match file {
                Some(path) => std::fs::read_to_string(path).with_context(|| path.clone())?,
                None if text.is_empty() || text == &["-"] => {
                    let mut all = String::new();
                    std::io::stdin().read_to_string(&mut all)?;
                    all
                }
                None => text.join(" "),
            };
            if *enter {
                content.push('\n');
            }
            let (ops, needs_num_lock) = plan_text(&layout, &content, *alt_codes)?;
            run_text(&cli, ops, needs_num_lock, !*keep_caps_lock).await
        }
    }
}

fn chosen_layout(cli: &Cli) -> Result<Layout> {
    layout::by_name(&cli.layout)
        .ok_or_else(|| anyhow!("unknown layout {:?}; known: {}", cli.layout, layout::names().join(", ")))
}

/// Key presses for `text`, and whether Num Lock has to be on for them.
fn plan_text(layout: &Layout, text: &str, alt_codes: bool) -> Result<(Vec<Op>, bool)> {
    let mut ops = Vec::new();
    let mut missing = Vec::new();
    let mut needs_num_lock = false;
    for c in text.chars() {
        if c == '\r' {
            continue;
        }
        if let Some(strokes) = layout.strokes(c) {
            ops.extend(strokes.iter().copied().map(Op::Tap));
        } else if let Some(strokes) = alt_codes.then(|| layout::alt_code(c)).flatten() {
            needs_num_lock = true;
            let alt = Stroke { mods: layout::ALT, key: 0 };
            ops.push(Op::Hold(alt));
            ops.extend(strokes.into_iter().map(Op::Tap));
            ops.push(Op::LetGo(alt));
        } else if !missing.contains(&c) {
            missing.push(c);
        }
    }
    if !missing.is_empty() {
        let list: String = missing.iter().map(|c| format!("{c:?} ")).collect();
        bail!(
            "layout {} has no key for: {}(--alt-codes types Windows-1252 characters as Alt codes)",
            layout.name,
            list
        );
    }
    Ok((ops, needs_num_lock))
}

/// A way to reach the bridge.
enum Link {
    Ble(ble::BleLink),
    Relay(relay::Relay),
}

impl Link {
    fn name(&self) -> String {
        match self {
            Link::Ble(link) => link.name.clone(),
            Link::Relay(relay) => format!("bridge via {}", relay.base),
        }
    }

    async fn status(&mut self) -> Result<Status> {
        match self {
            Link::Ble(link) => link.status().await,
            Link::Relay(relay) => relay.status().await,
        }
    }

    async fn close(self) {
        if let Link::Ble(link) = self {
            link.close().await;
        }
    }

    async fn send(&mut self, packet: &[u8]) -> Result<()> {
        match self {
            Link::Ble(link) => link.send(packet).await,
            Link::Relay(relay) => relay.send(packet).await,
        }
    }

    /// Wait for a status that satisfies `done`, up to `timeout`.
    async fn wait_for(&mut self, timeout: Duration, done: impl Fn(&Status) -> bool) -> Result<Status> {
        match self {
            Link::Ble(link) => link.wait_for(timeout, done).await,
            Link::Relay(relay) => relay.wait_for(timeout, done).await,
        }
    }
}

async fn connect(cli: &Cli) -> Result<Link> {
    match &cli.via {
        Some(base) => Ok(Link::Relay(relay::Relay::new(base, cli.token.clone())?)),
        None => Ok(Link::Ble(ble::BleLink::connect(cli.name.as_deref()).await?)),
    }
}

async fn run_text(cli: &Cli, ops: Vec<Op>, needs_num_lock: bool, caps_off: bool) -> Result<()> {
    if cli.dry_run {
        return run(cli, ops).await;
    }
    let mut link = connect(cli).await?;
    let status = link.status().await?;
    let mut prefix = Vec::new();
    if caps_off && status.caps_lock {
        eprintln!("caps lock is on at the target: switching it off");
        prefix.push(Op::Tap(Stroke { mods: 0, key: layout::CAPS_LOCK }));
    }
    if needs_num_lock && !status.num_lock {
        eprintln!("num lock is off at the target: switching it on for the Alt codes");
        prefix.push(Op::Tap(Stroke { mods: 0, key: layout::NUM_LOCK }));
    }
    prefix.extend(ops);
    let result = play(cli, &mut link, status, prefix).await;
    link.close().await;
    result
}

async fn run(cli: &Cli, ops: Vec<Op>) -> Result<()> {
    if cli.dry_run {
        for op in &ops {
            println!("{op:?}");
        }
        let packets = protocol::packets(&ops, cli.packet, 0);
        println!("{} operations in {} packets", ops.len(), packets.len());
        return Ok(());
    }
    let mut link = connect(cli).await?;
    let status = link.status().await?;
    let result = play(cli, &mut link, status, ops).await;
    link.close().await;
    result
}

/// Send the operations and wait until the bridge has typed them all.
async fn play(cli: &Cli, link: &mut Link, status: Status, ops: Vec<Op>) -> Result<()> {
    if status.usb != 2 {
        bail!("the bridge says: {}; nothing typed", status.usb_text());
    }
    let mut all = vec![Op::Pace { press_ms: cli.press_ms, gap_ms: cli.gap_ms }];
    all.extend(ops);
    let millis: u32 = all.iter().map(|op| op.millis(cli.press_ms.into(), cli.gap_ms.into())).sum();
    let first = status.done.wrapping_add(1);
    let packets = protocol::packets(&all, cli.packet, first);
    let Some(&(last, _)) = packets.last() else { return Ok(()) };
    for (_, packet) in &packets {
        link.send(packet).await?;
    }
    // Packets are typed in order; the last one done means all are.
    let timeout = Duration::from_millis(millis as u64 * 2 + 5000);
    let end = link.wait_for(timeout, |s| s.done == last).await.context("the bridge did not finish typing in time")?;
    if end.lost {
        bail!("typed, but some keys were lost: the target's USB stopped listening");
    }
    eprintln!("typed {} operations ({} packets)", all.len() - 1, packets.len());
    Ok(())
}
