#!/usr/bin/env bash
# Build the typing bridge's firmware images (firmware/nrf52840/src/bridge.rs):
#   target/jmk-bridge.uf2         at 0x1000, for a board without SoftDevice
#   target/jmk-bridge-s140v7.uf2  behind S140 7.x (Seeed XIAO nRF52840 as shipped)
#   target/jmk-bridge-s140v6.uf2  behind S140 6.1.x (nice!nano)
# The bootloader drive's INFO_UF2.TXT names the SoftDevice. With
# JMK_BRIDGE_PASSKEY=123456 set, pairing needs that code; without, none.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -z "${JMK_BRIDGE_PASSKEY:-}" ]; then
    echo "note: JMK_BRIDGE_PASSKEY is not set, the bridge will pair without a code" >&2
fi
build() {
    (cd firmware/nrf52840 && cargo build --release --features "$1")
    cargo run -q -p jmk-uf2 -- nrf52840 firmware/nrf52840/target/thumbv7em-none-eabihf/release/jmk-nrf52840 "target/$2"
}
build bridge jmk-bridge.uf2
build bridge,behind-s140-7 jmk-bridge-s140v7.uf2
build bridge,behind-s140-6 jmk-bridge-s140v6.uf2
echo "bridge images: target/jmk-bridge.uf2, target/jmk-bridge-s140v7.uf2, target/jmk-bridge-s140v6.uf2"
