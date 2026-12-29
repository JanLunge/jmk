#!/usr/bin/env bash
# Everything that must pass before a merge. Run from anywhere.
set -euo pipefail
cd "$(dirname "$0")/.."

# A cargo from Homebrew comes first on many Macs and has no rustfmt or clippy
# for these targets; rustup's own toolchain does.
if toolchain=$(rustup which cargo 2>/dev/null); then PATH="$(dirname "$toolchain"):$PATH"; fi

# Formatting first: it is quick and says nothing about whether the code works.
# The import settings in rustfmt.toml need a nightly rustfmt; a dated one, so
# that the formatting only changes when this line does. Building stays on the
# Rust in rust-toolchain.toml. The firmware crates and jmk-embassy are outside
# the workspace.
fmt=nightly-2026-11-29
rustup toolchain install "$fmt" --profile minimal --component rustfmt >/dev/null 2>&1
RUSTFMT=$(rustup which --toolchain "$fmt" rustfmt)
export RUSTFMT
for dir in . crates/jmk-embassy firmware/rp2040 firmware/rp2350 firmware/nrf52840 tools/bridge; do
    (cd "$dir" && rustup run "$fmt" cargo fmt --all --check)
done

# Clippy with every warning an error, for each firmware feature that changes
# which code is built.
cargo clippy --workspace --all-targets -- -D warnings
(cd crates/jmk-embassy && cargo clippy --all-targets -- -D warnings)
(cd firmware/rp2040 && cargo clippy --release -- -D warnings)
(cd firmware/rp2350 && cargo clippy --release -- -D warnings \
    && cargo clippy --release --no-default-features --features rp235xb -- -D warnings)
for features in "" bringup sleep-soon behind-s140-6 behind-s140-7 bridge bridge,behind-s140-7; do
    (cd firmware/nrf52840 && cargo clippy --release --features "$features" -- -D warnings)
done

cargo test --workspace
# The typing bridge's laptop tool, outside the workspace (see its Cargo.toml).
(cd tools/bridge && cargo clippy --all-targets -- -D warnings && cargo test)
(cd crates/jmk-embassy && cargo test)
(cd firmware/rp2040 && cargo build --release)
cargo run -q -p jmk-uf2 -- rp2040 \
    firmware/rp2040/target/thumbv6m-none-eabi/release/jmk-rp2040 target/jmk-rp2040.uf2
# Builds only: no RP2350 board has run this firmware yet. The package with
# 48 GPIOs is built too, so that it keeps compiling; the image is the other.
(cd firmware/rp2350 && cargo build --release --no-default-features --features rp235xb && cargo build --release)
cargo run -q -p jmk-uf2 -- rp2350 \
    firmware/rp2350/target/thumbv8m.main-none-eabihf/release/jmk-rp2350 target/jmk-rp2350.uf2
# The bring-up and quick-sleep variants are built too, so that it keeps compiling.
(cd firmware/nrf52840 && cargo build --release --features bringup \
    && cargo build --release --features sleep-soon \
    && cargo build --release --features behind-s140-6 && cargo build --release --features behind-s140-7 \
    && cargo build --release)
cargo run -q -p jmk-uf2 -- nrf52840 \
    firmware/nrf52840/target/thumbv7em-none-eabihf/release/jmk-nrf52840 target/jmk-nrf52840.uf2

(cd app && npm install --no-audit --no-fund --silent && npm run lint --silent && npm test --silent \
    && npm run e2e --silent -- --reporter=dot)
echo "all checks passed; firmware images at target/jmk-rp2040.uf2, target/jmk-rp2350.uf2 and target/jmk-nrf52840.uf2"
