# FoxKey

Sign in with your phone's passkeys on Firefox and Zen for Linux: scan a QR code, confirm on the phone, done.

[![Latest release](https://img.shields.io/github/v/release/Kawi16/FoxKey?include_prereleases&sort=semver)](https://github.com/Kawi16/FoxKey/releases)
![Platform: Linux](https://img.shields.io/badge/platform-Linux-informational)
![Firefox ≥ 142](https://img.shields.io/badge/Firefox-%E2%89%A5%20142-orange)
![Development: active](https://img.shields.io/badge/development-active-green)

Chrome, Edge and Safari let you use a passkey stored on your phone by scanning a QR code
(FIDO "hybrid" transport, formerly caBLE). Firefox on Linux doesn't. FoxKey adds it, for
passkeys in Google Password Manager (Android) and iCloud Keychain (iPhone/iPad).

## Contents

- [How it works](#how-it-works)
- [Installation](#installation)
- [Usage](#usage)
- [Troubleshooting](#troubleshooting)
- [Security](#security)
- [Project status](#project-status)
- [Building from source](#building-from-source)
- [Contributing](#contributing)
- [License](#license)

## How it works

FoxKey has two parts:

| Part | What it does | Where to get it |
|---|---|---|
| Extension (`extension/`) | Holds all the logic: intercepts `navigator.credentials`, shows the QR code, decrypts the phone's Bluetooth advert, opens the end-to-end encrypted (Noise) tunnel to the phone, speaks CTAP2 and verifies the response. | [Firefox Add-ons](https://addons.mozilla.org/it/addon/foxkey) |
| Bridge (`bridge/`, Go) | Scans Bluetooth only: asks BlueZ for BLE adverts with the FIDO UUIDs and passes them to the extension unchanged. | [Releases](https://github.com/Kawi16/FoxKey/releases) |

The bridge exists because Firefox gives extensions no Bluetooth access (it doesn't implement
Web Bluetooth), and the QR flow needs Bluetooth: over BLE the phone proves it is physically
nearby and tells the browser how to reach it.

The bridge is a single static binary of about 3 MB with no dependencies. It never receives
keys, decrypts nothing and never connects to the internet; it only talks to BlueZ over D-Bus.

Without the bridge, FoxKey breaks nothing: every request is passed on to Firefox as usual.

## Installation

### Requirements

- Linux on x86_64 or ARM64
- BlueZ (`bluetoothd` running) and a Bluetooth adapter with BLE support
- Firefox ≥ 142 or Zen (not the Snap package; Flatpak needs one extra option, [see below](#flatpak))
- A phone with passkeys: Android with Google Password Manager, or iPhone/iPad with iCloud Keychain

### 1. Install the extension

Install FoxKey from [Firefox Add-ons](https://addons.mozilla.org/it/addon/foxkey). On first install
it opens a setup page that shows whether the bridge is installed (reopen it any time from
*Add-ons → FoxKey → Options*).

### 2. Install the bridge

Download `foxkey-bridge-<version>.tar.gz` from the
[latest release](https://github.com/Kawi16/FoxKey/releases/latest), then:

```bash
tar xzf foxkey-bridge-*.tar.gz
cd foxkey-bridge-*/
bash install.sh
```

No root needed. The script verifies the binary against `SHA256SUMS`, copies it to
`~/.local/share/foxkey/`, registers it with Firefox (and Zen, if present) and checks that it
responds.

To verify the download itself, compare `sha256sum foxkey-bridge-*.tar.gz` with the checksum in
the release notes.

### 3. Check the setup

On the FoxKey setup page, press *Check again*. No browser restart needed.

To update, run `install.sh` from the new release. To uninstall, run `bash install.sh --uninstall`
(it also revokes any Flatpak permission the script granted).

### Flatpak

Flatpak Firefox and Zen are supported. `bash install.sh --flatpak` copies the bridge into the
browser's own data directory (`~/.var/app/<app>/data/foxkey/`) and runs it inside the sandbox.
The only permission it grants is access to BlueZ on the system bus (`org.bluez`). The script
asks before doing it.

To revoke just that permission later (`--uninstall` does it too):

```bash
flatpak override --user --no-system-talk-name=org.bluez app.zen_browser.zen   # or org.mozilla.firefox
```

#### Host mode (not recommended)

`bash install.sh --flatpak-host` lets the browser start the bridge outside the sandbox with
`flatpak-spawn --host`. That requires granting the browser
`--talk-name=org.freedesktop.Flatpak`, and **that permission alone lets the browser run any
command on your system**, so the sandbox is effectively gone. The script asks before doing it.

To revoke that permission later:

```bash
flatpak override --user --no-talk-name=org.freedesktop.Flatpak app.zen_browser.zen   # or org.mozilla.firefox
```

If you installed an earlier version that used this mode, running `install.sh --flatpak` again
switches to the sandboxed setup and revokes the old permission if the script had granted it.

## Usage

1. On a site that supports passkeys, choose *Sign in with a passkey* (or *Create a passkey*).
2. An overlay with a QR code appears. Scan it with your phone's camera.
3. Keep Bluetooth on on both devices and confirm on the phone.

*Use another method* switches to Firefox's own flow (USB security keys, etc.).

The overlay only appears when the request follows your own click or key press in the
foreground tab. If a site asks for a passkey on its own while the page loads, Firefox handles
it as usual.

Not supported: passkey autofill (conditional UI), "remember this phone", and WebAuthn
extensions such as PRF or largeBlob (`getClientExtensionResults()` always returns `{}`).

## Troubleshooting

| Symptom | What to check |
|---|---|
| The setup page says the bridge is missing | Run `bash install.sh` again, then press *Check again*. Snap Firefox can't run native programs. |
| "Bluetooth is turned off" / "No Bluetooth adapter" | `bluetoothctl show` must list a powered controller. Start the service with `sudo systemctl enable --now bluetooth`. |
| The QR code appears but the phone never connects | Usually Bluetooth: keep the phone close and make sure its Bluetooth is on. |
| Something else | Open the extension console: `about:debugging#/runtime/this-firefox` → FoxKey → *Inspect*. |

You can check the bridge on its own with `~/.local/share/foxkey/foxkey-bridge --version`.

## Security

### Separation of duties

- The bridge only sees the encrypted BLE adverts that the phone broadcasts to anyone nearby.
  QR secrets, handshake keys, requests and responses never leave the extension.
- The bridge only accepts connections from FoxKey (`allowed_extensions` in its native
  manifest), rejects messages over 64 KB and unknown commands, and exits on its own after
  6 minutes.

### What the extension enforces

- `origin` and `clientDataJSON` are built from the frame's real URL, never from page data.
- The RP ID requested by the page must equal the hostname or be a parent domain of it; TLDs,
  domains like `co.uk` and known multi-tenant hosts (`github.io`, `vercel.app`, …) are
  rejected. The full Public Suffix List is not bundled, so rarer public suffixes are not
  blocked.
- The phone's response is checked like a browser would: `rpIdHash` must match, *user
  presence* must be set and, when the site requires it, so must *user verification*.
- Cross-origin iframes are handed to Firefox, which enforces the
  `publickey-credentials-*` Permissions Policy.
- A recent user gesture and a foreground tab are required; a new request from the same tab
  cancels the previous one.
- The QR code lives in a closed shadow DOM inside the content script, so the page can't read
  it. Detailed errors stay in the overlay; the page only sees a generic `NotAllowedError`.
- No telemetry, no remote code, a single permission: `nativeMessaging`.

### Network traffic

The extension connects over WebSocket to the tunnel server chosen by the phone (for Google,
`cable.ua5v.com`). The server only relays end-to-end encrypted traffic whose keys were
exchanged via the QR code and Bluetooth.

### Known limitations

- A page can detect that FoxKey is installed, because `navigator.credentials` is replaced.
- Same-origin iframes nested inside a cross-origin iframe (A → B → A) are treated as same-origin.

### Reporting a vulnerability

Please don't open a public issue. Use
[GitHub's private vulnerability reporting](https://github.com/Kawi16/FoxKey/security/advisories/new) instead.

## Project status

What the automated tests cover:

- Extension: QR encoding, advert decryption, Noise handshake and transport, padding, CBOR,
  CTAP2 and the security checks above, against a simulated phone (`npm test`).
- Compatibility with the earlier Python implementation (0.2): derived keys, QR code,
  adverts, handshake, encryption and CTAP requests match byte for byte.
- Bridge: framing, advert filtering and error handling (`go test`), plus a run against a
  simulated BlueZ on a private D-Bus bus.

## Building from source

Requirements: Go ≥ 1.22, Node ≥ 20, `zip`, `unzip`. The build scripts need bash (Linux or WSL).

```bash
git clone https://github.com/Kawi16/FoxKey.git
cd FoxKey
./build.sh --install
```

That runs all tests, builds the packages into `dist/` and installs the freshly built bridge.
Then load the extension from `about:debugging#/runtime/this-firefox` →
*Load Temporary Add-on…* → `extension/manifest.json`.

Other commands:

```bash
npm test                       # extension tests (no dependencies)
(cd bridge && go test ./...)   # bridge tests
npm run check                  # syntax check of the extension scripts
./build.sh                     # tests + packages, no install
./build.sh --skip-tests        # packages only
bash install.sh                # from a checkout: builds the bridge with Go and installs it
bash install.sh --yes          # no questions asked (add --flatpak / --no-flatpak as needed)
```

`./build.sh` produces, in `dist/`:

- `foxkey-extension-<ver>.zip`: the extension package for addons.mozilla.org
- `foxkey-bridge-<ver>.tar.gz`: static x86_64 and ARM64 bridge binaries, `install.sh`, README and licenses
- `SHA256SUMS`: checksums for the release notes

Builds are reproducible: the same commit produces byte-identical archives.

## Contributing

Contributions are welcome, test reports with real phones included.

### Reporting a bug

[Open an issue](https://github.com/Kawi16/FoxKey/issues/new) and include:

- distro, browser and version (and whether it's Flatpak), Bluetooth adapter
- phone model, OS version and password manager (Google or iCloud)
- what you did, what you expected and what happened
- the extension console output (`about:debugging` → FoxKey → *Inspect*)
- the output of `bluetoothctl show` and `~/.local/share/foxkey/foxkey-bridge --version`

The console can show the site you were signing in to; remove anything you don't want to share.

### Code

- Run `./build.sh` before opening a pull request: it runs all tests and consistency checks.
- Code, comments, error messages and tests are in English.
- User-facing text goes in `extension/_locales/en/messages.json` and
  `extension/_locales/it/messages.json`, never in the code. `npm test` checks that every key
  exists in both languages with the same placeholders. New translations are welcome: to add a language,
  open a pull request that creates `extension/_locales/<lang>/messages.json` with the same keys.
  That file is all it takes.
- If you change the protocol between the extension and the bridge, bump `HOST_MIN_VERSION` in
  `extension/background.js`. The bridge version always follows `extension/manifest.json`.

## License

See [`LICENSE`](LICENSE). Third-party components and their licenses are listed in
[`THIRD_PARTY_LICENSES`](THIRD_PARTY_LICENSES); the QR code generator
([qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator), MIT) is included
unmodified.

## Acknowledgements

- [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase
- [godbus/dbus](https://github.com/godbus/dbus) for talking to BlueZ
- Chromium's open-source implementation of the FIDO hybrid transport, used as the reference
  for the protocol details