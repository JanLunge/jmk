//! A picture from a camera pointed at the target's screen, with ffmpeg.

use std::process::Command;

use anyhow::{
    bail,
    Context,
    Result,
};

/// Write one JPEG from `camera` to `output`. The camera runs a second
/// first, so exposure and focus settle.
pub fn capture(output: &str, camera: Option<&str>) -> Result<()> {
    let mut command = Command::new("ffmpeg");
    command.args(["-hide_banner", "-loglevel", "error", "-y"]);
    if cfg!(target_os = "macos") {
        // AVFoundation: "N" picks video device N; `ffmpeg -f avfoundation
        // -list_devices true -i ""` lists them.
        command.args(["-f", "avfoundation", "-framerate", "30", "-video_size", "1920x1080"]);
        command.args(["-i", camera.unwrap_or("0")]);
    } else if cfg!(target_os = "linux") {
        command.args(["-f", "v4l2", "-i", camera.unwrap_or("/dev/video0")]);
    } else {
        command.args(["-f", "dshow", "-i", &format!("video={}", camera.unwrap_or("Integrated Camera"))]);
    }
    command.args(["-ss", "1", "-frames:v", "1", "-q:v", "3", output]);
    let status = command.status().context("ffmpeg is needed for `look` (brew install ffmpeg)")?;
    if !status.success() {
        bail!("ffmpeg could not take a picture ({status})");
    }
    println!("{output}");
    Ok(())
}
