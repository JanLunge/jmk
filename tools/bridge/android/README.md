# JMK Bridge Relay (Android)

A small Android app that keeps the Bluetooth connection to a typing bridge
and passes it on over HTTP. An agent somewhere else can then type on the
target computer and see its screen through the phone's camera. Example:
the agent runs on wdesk at home, and you are next to the broken PC with
the phone, chatting with the agent in T3 Code.

```
agent (wdesk) ──Tailscale/HTTP──► phone: relay app ──Bluetooth──► bridge ──USB──► target PC
       ▲                               │ camera
       └────────── GET /frame.jpg ◄────┘ pointed at the target's screen
```

## Build and install

No Gradle: `build.sh` uses javac, d8, aapt2 and apksigner from the Android
SDK (platform 36, build-tools 36.0.0).

```sh
tools/bridge/android/build.sh                  # → build/jmk-bridge-relay.apk
adb install -r -g tools/bridge/android/build/jmk-bridge-relay.apk
```

`-g` grants the Bluetooth and camera permissions. Without it, the app asks
for them on first start.

## Use

1. **Install Tailscale** on the phone and connect it. The relay answers only
   Tailscale addresses (100.64.0.0/10) and the phone itself (for
   `adb forward`), and only with the token the app shows.
2. **Pair the bridge.**
   1. Open the bridge's pairing window: press its reset button once, or
      switch Caps Lock four times on the target PC.
   2. Open the app. It finds the bridge, and Android asks for a PIN: enter
      the bridge's passkey.
   3. The app then shows "ready".
3. **Point the camera at the target's screen**, on a stand or leaning
   against something. The app keeps the screen on and shows over the lock
   screen.
   - To chat with the agent on the same phone, leave the app (Home, Back
     or **Float**): the camera floats in a small window over other apps,
     with a pause button, and keeps running. Split screen works too.
   - **Pause camera** turns the camera off: the agent's `look` then fails
     with "the camera is paused on the phone" until you tap **Share camera**.
   - The agent's picture is turned by how the phone is held, so it is
     upright even with auto-rotate off.
   - Closed or with the camera paused, the app keeps running with a
     notification, so the agent can still type, but the camera is off and
     `look` says so.
4. **Give the agent the line the app shows**, with the token:
   ```sh
   jmk-bridge --via http://100.x.y.z:8765 --token TOKEN look -o screen.jpg
   jmk-bridge --via http://100.x.y.z:8765 --token TOKEN --packet 64 type "ipconfig /all" --enter
   ```
   Or set `JMK_BRIDGE_VIA` and `JMK_BRIDGE_TOKEN` once.

The token is new each time the app process starts.

**The bridge serves one connection at a time.** While the app is connected,
a laptop can't reach the bridge. Close the app, or swipe it away, to free
it.

## Endpoints

These are what `tools/bridge/src/relay.rs` uses. All need
`Authorization: Bearer TOKEN`.

| Request | Answer |
|---|---|
| `GET /status` | The bridge's eight status bytes, hex. |
| `POST /packet` | The body is one packet (3 to 64 bytes). Answers once the bridge has queued it. |
| `GET /frame.jpg` | The newest camera frame, upright, up to 1920×1080. |

## Tested

20 December 2026 on a Galaxy Z Flip6 (Android 16), with the bridge in
wdesk's USB port and the agent's side on wdesk through `adb forward`:

- Pairing worked with the passkey entered in Android's PIN prompt.
- A 168-character German test text went through phone and bridge in 4.9 s
  with `--packet 64`. Decoded on wdesk, every character matched.
- `look` returned a 1080×1920 frame.

Not tried yet: over Tailscale (the Flip6 is not on the tailnet), and the
split-screen camera.

Two Android quirks found on the way, both handled in the firmware:
- Android pairs a device that calls itself a keyboard by showing a random
  PIN for it to type, and answers that PIN itself. So the bridge no
  longer calls itself a keyboard.
- Android remembers per address what it learned about a device. So the
  bridge firmware uses a different Bluetooth address from the keyboard
  firmware on the same board.
