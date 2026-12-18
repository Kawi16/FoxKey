#!/usr/bin/env bash
# build.sh — run the tests and build the FoxKey packages into dist/.
#
# Usage: ./build.sh [options]
#   --skip-tests   skip npm test and go test/vet
#   --install      after the build, install the freshly built bridge (for your user)
#   --flatpak      with --install: also set up Flatpak Firefox/Zen
#   -y, --yes      with --install: don't ask for confirmation
#   -h, --help     show this help
#
# Produces:
#   dist/foxkey-extension-<ver>.zip    upload to AMO
#   dist/foxkey-bridge-<ver>.tar.gz    attach to the GitHub release
#   dist/SHA256SUMS                    paste into the release notes
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

EXT_DIR="extension"
BRIDGE_DIR="bridge"
DIST="dist"
ARCHES=(amd64 arm64)
GO_MIN="1.22"
NODE_MIN="20"

say()  { printf '\n==> %s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die()  { printf 'Error: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,/^[^#]/s/^# \{0,1\}//p' "${BASH_SOURCE[0]}"; }

SKIP_TESTS=0
DO_INSTALL=0
INSTALL_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --skip-tests) SKIP_TESTS=1 ;;
    --install) DO_INSTALL=1 ;;
    --flatpak | -y | --yes) INSTALL_ARGS+=("$arg") ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $arg" ;;
  esac
done
if [[ ${#INSTALL_ARGS[@]} -gt 0 && "$DO_INSTALL" == 0 ]]; then
  die "${INSTALL_ARGS[*]} only makes sense together with --install"
fi

for tool in go zip unzip tar gzip sha256sum; do
  command -v "$tool" >/dev/null || die "$tool is missing."
done

GO_VER="$(go env GOVERSION 2>/dev/null | sed 's/^go//')"
if [[ "$(printf '%s\n%s\n' "$GO_MIN" "$GO_VER" | sort -V | head -n1)" != "$GO_MIN" ]]; then
  die "Go >= $GO_MIN is required (found ${GO_VER:-unknown})."
fi

VERSION="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$EXT_DIR/manifest.json" | head -n1)"
MANIFEST_ID="$(sed -n 's/^[[:space:]]*"id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$EXT_DIR/manifest.json" | head -n1)"
INSTALL_ID="$(sed -n 's/^EXT_ID="\([^"]*\)".*/\1/p' install.sh | head -n1)"
HOST_MIN="$(sed -n "s/^const HOST_MIN_VERSION = '\([^']*\)'.*/\1/p" "$EXT_DIR/background.js" | head -n1)"

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "invalid version in manifest.json: '$VERSION'"
[[ -n "$MANIFEST_ID" ]] || die "extension ID not found in manifest.json"
[[ "$MANIFEST_ID" == "$INSTALL_ID" ]] ||
  die "extension ID mismatch: manifest.json='$MANIFEST_ID', install.sh='$INSTALL_ID'"

if [[ -f package.json ]]; then
  PKG_VERSION="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' package.json | head -n1)"
  [[ "$PKG_VERSION" == "$VERSION" ]] ||
    die "version mismatch: manifest.json='$VERSION', package.json='$PKG_VERSION'"
fi

if [[ -z "$HOST_MIN" ]]; then
  warn "HOST_MIN_VERSION not found in $EXT_DIR/background.js."
elif [[ "$(printf '%s\n%s\n' "$HOST_MIN" "$VERSION" | sort -V | head -n1)" != "$HOST_MIN" ]]; then
  die "HOST_MIN_VERSION ($HOST_MIN) is higher than the version ($VERSION)"
fi

if grep -q "TUO-UTENTE" "$EXT_DIR/setup.js"; then
  warn "REPO_URL in $EXT_DIR/setup.js is still the placeholder: set it before publishing."
fi
if [[ ! -f LICENSE ]]; then
  warn "LICENSE is missing: pick a license before publishing (the bridge package ships without one)."
fi

say "FoxKey $VERSION (ID $MANIFEST_ID, Go $GO_VER)"

say "Go dependencies"
(cd "$BRIDGE_DIR" && go mod download && go mod verify) ||
  die "could not download or verify the Go modules (the first run needs network access)."

if [[ "$SKIP_TESTS" == 0 ]]; then
  if [[ -f package.json ]]; then
    command -v node >/dev/null || die "Node.js >= $NODE_MIN is required for the extension tests."
    NODE_VER="$(node --version | sed 's/^v//')"
    if [[ "${NODE_VER%%.*}" -lt "$NODE_MIN" ]]; then
      die "Node.js >= $NODE_MIN is required for the extension tests (found $NODE_VER)."
    fi
    command -v npm >/dev/null || die "npm is required for the extension tests."
    say "Extension tests"
    if [[ -f package-lock.json && ! -d node_modules ]]; then npm ci --no-audit --no-fund; fi
    npm test
  else
    warn "package.json not found: skipping the extension tests."
  fi

  say "Bridge tests"
  (cd "$BRIDGE_DIR" && go vet ./... && go test -count=1 ./...)
fi

rm -rf "$DIST"
mkdir -p "$DIST"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$ROOT" log -1 --format=%ct 2>/dev/null || echo 1767225600)}"
export SOURCE_DATE_EPOCH="$EPOCH"
TOUCH_DATE="@$EPOCH"

say "Bridge"
BUNDLE="foxkey-bridge-$VERSION"
mkdir -p "$STAGE/$BUNDLE/bin"
for arch in "${ARCHES[@]}"; do
  out="$STAGE/$BUNDLE/bin/foxkey-bridge-$arch"
  (cd "$BRIDGE_DIR" &&
    CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -buildvcs=false \
      -ldflags "-s -w -buildid= -X main.version=$VERSION" -o "$out" .)
  printf '  %-28s %s\n' "foxkey-bridge-$arch" "$(du -h "$out" | cut -f1)"
done

case "$(uname -m)" in
  x86_64 | amd64) native=amd64 ;;
  aarch64 | arm64) native=arm64 ;;
  *) native="" ;;
esac
if [[ -n "$native" ]]; then
  got="$("$STAGE/$BUNDLE/bin/foxkey-bridge-$native" --version)"
  [[ "$got" == "foxkey-bridge $VERSION" ]] || die "the bridge reports '$got', expected 'foxkey-bridge $VERSION'"
  pong="$(printf '\x0c\x00\x00\x00{"t":"ping"}' | timeout 5 "$STAGE/$BUNDLE/bin/foxkey-bridge-$native" | tail -c +5)"
  [[ "$pong" == "{\"t\":\"pong\",\"version\":\"$VERSION\"}" ]] || die "the bridge does not answer ping (reply: '$pong')"
  printf '  ping/pong                    ok\n'
fi

cp install.sh README.md THIRD_PARTY_LICENSES "$STAGE/$BUNDLE/"
[[ -f LICENSE ]] && cp LICENSE "$STAGE/$BUNDLE/"
chmod 755 "$STAGE/$BUNDLE/install.sh" "$STAGE/$BUNDLE"/bin/*
chmod 644 "$STAGE/$BUNDLE/README.md" "$STAGE/$BUNDLE/THIRD_PARTY_LICENSES"
(cd "$STAGE/$BUNDLE" && sha256sum bin/* >SHA256SUMS && chmod 644 SHA256SUMS)
find "$STAGE/$BUNDLE" -exec touch -h -d "$TOUCH_DATE" {} +
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="$TOUCH_DATE" \
  -C "$STAGE" -cf - "$BUNDLE" | gzip -9 -n >"$DIST/$BUNDLE.tar.gz"

say "Extension"
EXT_ZIP="foxkey-extension-$VERSION.zip"
mkdir -p "$STAGE/ext"
(cd "$EXT_DIR" && find . -type f \
  ! -path '*/.*' ! -path './test/*' ! -path './tests/*' ! -name '*.test.js' ! -name '*.map' \
  -print0 | sort -z | xargs -0 -I{} cp --parents {} "$STAGE/ext/")
find "$STAGE/ext" -type d -exec chmod 755 {} +
find "$STAGE/ext" -type f -exec chmod 644 {} +
find "$STAGE/ext" -exec touch -h -d "$TOUCH_DATE" {} +
(cd "$STAGE/ext" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | TZ=UTC zip -q -X -9 "$ROOT/$DIST/$EXT_ZIP" -@)
grep -qx 'manifest.json' < <(unzip -Z1 "$DIST/$EXT_ZIP") || die "manifest.json is not at the root of the zip"
zip_ver="$(unzip -p "$DIST/$EXT_ZIP" manifest.json | sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n1)"
[[ "$zip_ver" == "$VERSION" ]] || die "the version in the zip ($zip_ver) is not $VERSION"

(cd "$DIST" && sha256sum "$EXT_ZIP" "$BUNDLE.tar.gz" >SHA256SUMS)

say "Done"
ls -l "$DIST"
printf '\nSHA256SUMS (paste into the release notes):\n'
cat "$DIST/SHA256SUMS"

if [[ "$DO_INSTALL" == 1 ]]; then
  say "Installing the freshly built bridge"
  tar -xzf "$DIST/$BUNDLE.tar.gz" -C "$STAGE"
  bash "$STAGE/$BUNDLE/install.sh" "${INSTALL_ARGS[@]}"
fi
