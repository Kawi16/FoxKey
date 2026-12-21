#!/usr/bin/env bash
# install.sh — install the FoxKey Bluetooth bridge for your user (no root needed).
#
# Usage: bash install.sh [options]
#   --flatpak      also set up Flatpak Firefox/Zen without asking which ones
#                  (sandboxed: the browser only gets access to BlueZ)
#   --flatpak-host like --flatpak, but start the bridge with flatpak-spawn --host.
#                  Grants org.freedesktop.Flatpak: the sandbox is effectively gone
#   --no-flatpak   ignore Flatpak browsers even if installed
#   -y, --yes      don't ask for confirmation (including the Flatpak permission)
#   --uninstall    remove the bridge, manifests, wrappers and granted permissions
#   -h, --help     show this help
#
# From a release package it installs the binary in bin/ after checking its hash.
# From a repository checkout it builds the bridge with Go (if available).
set -euo pipefail

EXT_ID="foxkey@kawi16.github.io"
HOST_NAME="foxkey_bridge"
OLD_HOST_NAME="passkey_qr_bridge"

INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/foxkey"
BIN="$INSTALL_DIR/foxkey-bridge"
FLATPAK_MARK_DIR="$INSTALL_DIR/flatpak-granted"
FLATPAK_APPS=(org.mozilla.firefox app.zen_browser.zen)

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
WORK=""
trap '[[ -n "$WORK" ]] && rm -rf -- "$WORK"' EXIT

say()  { printf '%s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die()  { printf 'Error: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,/^[^#]/s/^# \{0,1\}//p' "${BASH_SOURCE[0]}"; }

ASSUME_YES=0
FLATPAK_HOST=0
PERM_TEXT="Bluetooth (BlueZ) access"

ask() {
  local prompt="$1" default="$2" reply=""
  if [[ "$ASSUME_YES" == 1 ]]; then return 0; fi
  if [[ ! -t 0 ]]; then [[ "$default" == y ]]; return; fi
  local hint="[y/N]"; [[ "$default" == y ]] && hint="[Y/n]"
  read -r -p "$prompt $hint " reply || true
  reply="${reply,,}"
  [[ -z "$reply" ]] && reply="$default"
  [[ "$reply" == y || "$reply" == yes ]]
}

native_dirs() {
  printf '%s\n' "$HOME/.mozilla/native-messaging-hosts"
  [[ -d "${XDG_CONFIG_HOME:-$HOME/.config}/mozilla" ]] &&
    printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/mozilla/native-messaging-hosts"
  [[ -d "$HOME/.zen" ]] && printf '%s\n' "$HOME/.zen/native-messaging-hosts"
  return 0
}

flatpak_native_dirs() {
  local app="$1" base="$HOME/.var/app/$1"
  printf '%s\n' "$base/.mozilla/native-messaging-hosts"
  [[ "$app" == app.zen_browser.zen ]] && printf '%s\n' "$base/.zen/native-messaging-hosts"
  return 0
}

all_dirs() {
  local app
  native_dirs
  for app in "${FLATPAK_APPS[@]}"; do flatpak_native_dirs "$app"; done
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

write_manifest() {
  local dir="$1" path="$2" tmp
  mkdir -p "$dir"
  tmp="$(mktemp "$dir/.${HOST_NAME}.XXXXXX")"
  cat >"$tmp" <<EOF
{
  "name": "$HOST_NAME",
  "description": "FoxKey: Bluetooth bridge for phone passkeys",
  "path": "$(json_escape "$path")",
  "type": "stdio",
  "allowed_extensions": ["$(json_escape "$EXT_ID")"]
}
EOF
  chmod 644 "$tmp"
  mv -f "$tmp" "$dir/$HOST_NAME.json"
  say "  manifest: $dir/$HOST_NAME.json"
}

remove_old_bridge() {
  local dir manifest old_path
  while IFS= read -r dir; do
    manifest="$dir/$OLD_HOST_NAME.json"
    [[ -f "$manifest" ]] || continue
    old_path="$(sed -n 's/.*"path"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$manifest" | head -n1)"
    rm -f -- "$manifest"
    say "  removed old manifest $manifest"
    if [[ -n "$old_path" && -f "$old_path" && "$old_path" == "$HOME/"* && "$old_path" != "$BIN" ]]; then
      rm -f -- "$old_path"
      say "  removed old bridge $old_path"
      rmdir --ignore-fail-on-non-empty -- "$(dirname -- "$old_path")" 2>/dev/null || true
    fi
  done < <(all_dirs)
}

detect_arch() {
  case "$(uname -m)" in
    x86_64 | amd64) echo amd64 ;;
    aarch64 | arm64) echo arm64 ;;
    *) die "unsupported architecture: $(uname -m) (x86_64 or ARM64 required)" ;;
  esac
}

verify_binary() {
  local rel="$1" line
  command -v sha256sum >/dev/null || die "sha256sum is missing (coreutils package)."
  line="$(grep -E "^[0-9a-f]{64}  \*?${rel//./\\.}\$" "$SCRIPT_DIR/SHA256SUMS" || true)"
  [[ -n "$line" ]] || die "$rel is not listed in SHA256SUMS."
  (cd "$SCRIPT_DIR" && printf '%s\n' "$line" | sha256sum -c --status) ||
    die "the hash of $rel does not match SHA256SUMS: the archive is damaged or was modified."
  say "  hash verified: $rel"
}

build_from_source() {
  local arch="$1" version out
  version="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    "$SCRIPT_DIR/extension/manifest.json" 2>/dev/null | head -n1)"
  out="$WORK/foxkey-bridge-$arch"
  say "  building the bridge from $SCRIPT_DIR/bridge (Go $(go env GOVERSION | sed 's/^go//'))" >&2
  (cd "$SCRIPT_DIR/bridge" &&
    CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -buildvcs=false \
      -ldflags "-s -w -buildid= ${version:+-X main.version=$version}" -o "$out" .) >&2 ||
    die "building the bridge failed."
  printf '%s\n' "$out"
}

locate_binary() {
  local arch="$1" rel="bin/foxkey-bridge-$1"
  if [[ -f "$SCRIPT_DIR/SHA256SUMS" && -f "$SCRIPT_DIR/$rel" ]]; then
    verify_binary "$rel" >&2
    printf '%s\n' "$SCRIPT_DIR/$rel"
  elif [[ -f "$SCRIPT_DIR/bridge/go.mod" ]]; then
    command -v go >/dev/null ||
      die "this is a repository checkout and Go is needed to build the bridge. Install Go >= 1.22 or use the release package."
    build_from_source "$arch"
  elif [[ -f "$SCRIPT_DIR/$rel" ]]; then
    warn "SHA256SUMS not found: installing $rel without checking its hash." >&2
    printf '%s\n' "$SCRIPT_DIR/$rel"
  else
    die "$rel is missing next to install.sh (and there is no source in bridge/)."
  fi
}

self_test() {
  local reply
  reply="$(printf '\x0c\x00\x00\x00{"t":"ping"}' | timeout 5 "$BIN" 2>/dev/null | tail -c +5 || true)"
  if [[ "$reply" == '{"t":"pong"'* ]]; then
    say "  self-test: ok"
  else
    die "the installed bridge does not answer ping (reply: '${reply:-none}')."
  fi
}

check_environment() {
  if command -v snap >/dev/null && snap list firefox >/dev/null 2>&1; then
    warn "Firefox is installed as a Snap: Snaps cannot start the bridge. Use Firefox from your distro, from Mozilla, or Zen."
  fi
  if command -v systemctl >/dev/null && [[ -d /run/systemd/system ]] &&
    ! systemctl is-active --quiet bluetooth 2>/dev/null; then
    warn "the bluetooth service (bluetoothd) is not running. Start it with: sudo systemctl enable --now bluetooth"
  fi
}

flatpak_installed_apps() {
  command -v flatpak >/dev/null || return 0
  local app
  for app in "${FLATPAK_APPS[@]}"; do
    if flatpak info --user "$app" >/dev/null 2>&1 || flatpak info --system "$app" >/dev/null 2>&1; then
      printf '%s\n' "$app"
    fi
  done
}

flatpak_warning() {
  say ""
  say "WARNING: to use the bridge from a Flatpak browser, the browser is granted the"
  say "--talk-name=org.freedesktop.Flatpak permission. With it the browser can run ANY"
  say "command on your system: the Flatpak sandbox is effectively gone."
  say ""
}

# Old behaviour (--flatpak-host): the browser starts the bridge outside the sandbox
# with flatpak-spawn --host. Needs org.freedesktop.Flatpak.
install_flatpak_app_host() {
  local app="$1" wrapper dir quoted
  say "Flatpak: $app (host mode)"
  wrapper="$HOME/.var/app/$app/data/foxkey/foxkey-bridge-flatpak"
  mkdir -p "$(dirname -- "$wrapper")"
  quoted="'$(printf '%s' "$BIN" | sed "s/'/'\\\\''/g")'"
  printf '#!/bin/sh\nexec flatpak-spawn --host %s "$@"\n' "$quoted" >"$wrapper"
  chmod 755 "$wrapper"
  say "  wrapper: $wrapper"
  while IFS= read -r dir; do write_manifest "$dir" "$wrapper"; done < <(flatpak_native_dirs "$app")

  if grep -q 'org\.freedesktop\.Flatpak=talk' < <(flatpak override --user --show "$app" 2>/dev/null); then
    say "  $app already has the org.freedesktop.Flatpak permission"
  else
    flatpak override --user --talk-name=org.freedesktop.Flatpak "$app"
    mkdir -p "$FLATPAK_MARK_DIR"
    : >"$FLATPAK_MARK_DIR/$app"
    say "  granted org.freedesktop.Flatpak to $app (--uninstall will revoke it)"
  fi
}

# Default behaviour (--flatpak): the bridge runs inside the sandbox. It only talks
# to BlueZ over the system D-Bus, so the browser just needs org.bluez access.
install_flatpak_app_sandboxed() {
  local app="$1" dir bin_dir fbin tmp perms reply
  say "Flatpak: $app (sandboxed)"
  bin_dir="$HOME/.var/app/$app/data/foxkey"
  fbin="$bin_dir/foxkey-bridge"
  mkdir -p "$bin_dir"
  tmp="$(mktemp "$bin_dir/.foxkey-bridge.XXXXXX")"
  cp -- "$BIN" "$tmp"
  chmod 755 "$tmp"
  mv -f -- "$tmp" "$fbin"
  rm -f -- "$bin_dir/foxkey-bridge-flatpak"   # old flatpak-spawn wrapper, if any
  say "  program: $fbin"
  while IFS= read -r dir; do write_manifest "$dir" "$fbin"; done < <(flatpak_native_dirs "$app")

  perms="$(flatpak override --user --show "$app" 2>/dev/null || true)"

  if grep -q 'org\.bluez=talk' <<<"$perms"; then
    say "  $app already has access to org.bluez"
  else
    flatpak override --user --system-talk-name=org.bluez "$app"
    mkdir -p "$FLATPAK_MARK_DIR"
    : >"$FLATPAK_MARK_DIR/$app.bluez"
    say "  granted org.bluez (system bus) to $app (--uninstall will revoke it)"
  fi

  if grep -q 'org\.freedesktop\.Flatpak=talk' <<<"$perms"; then
    if [[ -f "$FLATPAK_MARK_DIR/$app" ]]; then
      flatpak override --user --no-talk-name=org.freedesktop.Flatpak "$app"
      rm -f -- "$FLATPAK_MARK_DIR/$app"
      say "  revoked the old org.freedesktop.Flatpak permission from $app"
    else
      warn "$app still has org.freedesktop.Flatpak (not granted by this script). Revoke it with: flatpak override --user --no-talk-name=org.freedesktop.Flatpak $app"
    fi
  fi

  reply="$(printf '\x0c\x00\x00\x00{"t":"ping"}' |
    timeout 10 flatpak run --command="$fbin" "$app" 2>/dev/null | tail -c +5 || true)"
  if [[ "$reply" == '{"t":"pong"'* ]]; then
    say "  self-test inside the sandbox: ok"
  else
    warn "the bridge did not answer inside the $app sandbox."
  fi
}

install_flatpak_app() {
  if [[ "$FLATPAK_HOST" == 1 ]]; then
    install_flatpak_app_host "$1"
  else
    install_flatpak_app_sandboxed "$1"
  fi
}

do_install() {
  local flatpak_mode="$1"
  [[ "$(id -u)" -ne 0 ]] || die "don't run this as root: the bridge is installed for your user."

  local arch src
  arch="$(detect_arch)"
  say "Installing the FoxKey bridge ($arch)"
  check_environment
  WORK="$(mktemp -d)"
  src="$(locate_binary "$arch")"

  mkdir -p "$INSTALL_DIR"
  local tmp
  tmp="$(mktemp "$INSTALL_DIR/.foxkey-bridge.XXXXXX")"
  cp -- "$src" "$tmp"
  chmod 755 "$tmp"
  mv -f -- "$tmp" "$BIN"
  say "  program: $BIN ($("$BIN" --version))"
  self_test

  local dir
  while IFS= read -r dir; do write_manifest "$dir" "$BIN"; done < <(native_dirs)
  remove_old_bridge

  local -a apps chosen=()
  mapfile -t apps < <(flatpak_installed_apps)
  if [[ "$flatpak_mode" == no ]]; then
    apps=()
  elif [[ "$flatpak_mode" == yes && ${#apps[@]} -eq 0 ]]; then
    die "no Flatpak Firefox or Zen found (${FLATPAK_APPS[*]})."
  fi
  if [[ ${#apps[@]} -gt 0 ]]; then
    if [[ "$FLATPAK_HOST" == 1 ]]; then flatpak_warning; fi
    local app
    if [[ "$flatpak_mode" == yes ]]; then
      if [[ "$ASSUME_YES" == 1 ]] || { [[ -t 0 ]] && ask "Grant $PERM_TEXT to: ${apps[*]}?" n; }; then
        chosen=("${apps[@]}")
      else
        warn "Flatpak permission not confirmed: Flatpak browsers were left untouched (without a terminal, pass --yes)."
      fi
    else
      for app in "${apps[@]}"; do
        if ask "Set up $app (Flatpak) and grant $PERM_TEXT?" n; then
          chosen+=("$app")
        else
          say "  skipped $app (run again with --flatpak to set it up)"
        fi
      done
    fi
    for app in "${chosen[@]}"; do install_flatpak_app "$app"; done
  fi

  say ""
  say "Done. On the FoxKey page press \"Check again\" (no browser restart needed)."
}

do_uninstall() {
  say "Uninstalling the FoxKey bridge"
  local dir app
  while IFS= read -r dir; do
    if [[ -f "$dir/$HOST_NAME.json" ]]; then
      rm -f -- "$dir/$HOST_NAME.json"
      say "  removed $dir/$HOST_NAME.json"
    fi
  done < <(all_dirs)
  for app in "${FLATPAK_APPS[@]}"; do
    if [[ -d "$HOME/.var/app/$app/data/foxkey" ]]; then
      rm -rf -- "$HOME/.var/app/$app/data/foxkey"
      say "  removed the Flatpak files for $app"
    fi
    if [[ -f "$FLATPAK_MARK_DIR/$app" ]]; then
      if command -v flatpak >/dev/null &&
        flatpak override --user --no-talk-name=org.freedesktop.Flatpak "$app" 2>/dev/null; then
        say "  revoked org.freedesktop.Flatpak from $app"
      else
        warn "could not revoke the permission from $app: flatpak override --user --no-talk-name=org.freedesktop.Flatpak $app"
      fi
    fi
    if [[ -f "$FLATPAK_MARK_DIR/$app.bluez" ]]; then
      if command -v flatpak >/dev/null &&
        flatpak override --user --no-system-talk-name=org.bluez "$app" 2>/dev/null; then
        say "  revoked org.bluez from $app"
      else
        warn "could not revoke org.bluez from $app: flatpak override --user --no-system-talk-name=org.bluez $app"
      fi
    fi
  done
  remove_old_bridge
  if [[ -d "$INSTALL_DIR" ]]; then
    rm -rf -- "$INSTALL_DIR"
    say "  removed $INSTALL_DIR"
  fi
  say "Done."
}

main() {
  local mode=install flatpak=ask
  for arg in "$@"; do
    case "$arg" in
      --uninstall) mode=uninstall ;;
      --flatpak) flatpak=yes ;;
      --flatpak-host)
        flatpak=yes
        FLATPAK_HOST=1
        PERM_TEXT="org.freedesktop.Flatpak (FULL system access)"
        ;;
      --no-flatpak) flatpak=no ;;
      -y | --yes) ASSUME_YES=1 ;;
      -h | --help) usage; exit 0 ;;
      *) usage >&2; die "unknown option: $arg" ;;
    esac
  done
  if [[ "$mode" == uninstall ]]; then do_uninstall; else do_install "$flatpak"; fi
}

main "$@"