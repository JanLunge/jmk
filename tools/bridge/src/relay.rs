//! The bridge through a phone: the relay app keeps the Bluetooth
//! connection and passes packets on over HTTP (over Tailscale, say).
//!
//! The app answers:
//! - `GET /status`: the status characteristic's eight bytes, hex-encoded.
//! - `POST /packet`: body is one packet (raw bytes); answers once the bridge
//!   took it, with the status after it, hex-encoded.
//! - `GET /frame.jpg`: a picture from the phone's camera.
//!
//! Every request carries `Authorization: Bearer <token>`, the token the app
//! shows.

use std::time::Duration;

use anyhow::{
    anyhow,
    bail,
    Context,
    Result,
};

use crate::protocol::Status;

pub struct Relay {
    pub base: String,
    token: Option<String>,
    client: reqwest::Client,
}

fn parse_hex(text: &str) -> Result<Status> {
    let text = text.trim();
    let bytes: Vec<u8> = (0..text.len() / 2)
        .map(|i| u8::from_str_radix(&text[2 * i..2 * i + 2], 16))
        .collect::<Result<_, _>>()
        .map_err(|_| anyhow!("relay: status is not hex: {text:?}"))?;
    Status::parse(&bytes).ok_or_else(|| anyhow!("relay: unknown status {text:?}"))
}

impl Relay {
    pub fn new(base: &str, token: Option<String>) -> Result<Self> {
        let client = reqwest::Client::builder().timeout(Duration::from_secs(60)).build()?;
        Ok(Relay { base: base.trim_end_matches('/').to_string(), token, client })
    }

    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        let request = self.client.request(method, format!("{}{}", self.base, path));
        match &self.token {
            Some(token) => request.bearer_auth(token),
            None => request,
        }
    }

    async fn checked(response: reqwest::Response) -> Result<String> {
        let code = response.status();
        let body = response.text().await.unwrap_or_default();
        if !code.is_success() {
            bail!("relay answered {code}: {}", body.trim());
        }
        Ok(body)
    }

    pub async fn status(&mut self) -> Result<Status> {
        let response = self.request(reqwest::Method::GET, "/status").send().await.context("reaching the relay")?;
        parse_hex(&Self::checked(response).await?)
    }

    pub async fn send(&mut self, packet: &[u8]) -> Result<()> {
        let response = self
            .request(reqwest::Method::POST, "/packet")
            .header("content-type", "application/octet-stream")
            .body(packet.to_vec())
            .send()
            .await
            .context("reaching the relay")?;
        Self::checked(response).await.map(|_| ())
    }

    pub async fn wait_for(&mut self, timeout: Duration, done: impl Fn(&Status) -> bool) -> Result<Status> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let status = self.status().await?;
            if done(&status) {
                return Ok(status);
            }
            if tokio::time::Instant::now() > deadline {
                bail!("timed out");
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }

    /// The phone camera's current picture.
    pub async fn frame(&self) -> Result<Vec<u8>> {
        let response = self.request(reqwest::Method::GET, "/frame.jpg").send().await.context("reaching the relay")?;
        let code = response.status();
        if !code.is_success() {
            let text = response.text().await.unwrap_or_default();
            bail!("relay answered {code}: {}", text.trim());
        }
        Ok(response.bytes().await?.to_vec())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn hex_status() {
        let status = super::parse_hex("0108020205000000\n").unwrap();
        assert!(status.trusted && status.caps_lock);
        assert_eq!(status.done, 5);
    }
}
