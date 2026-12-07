#!/bin/sh
# Signs and zips the macOS app that scripts/package-desktop.mjs left unpacked.
#
#   scripts/package-mac.sh <version> <arch>    # arch: arm64 | x64
#
# There is no Apple Developer ID, so the app is ad-hoc signed. That matters on
# Apple Silicon: electron-builder edits Info.plist and renames the binary,
# which voids the signature Electron ships with, and arm64 macOS kills an
# executable with no valid signature ("killed: 9") before it prints anything.
# An ad-hoc signature is enough for the kernel. Gatekeeper is not involved for
# installs from install.sh, because curl does not set the quarantine flag.
set -eu
VERSION="${1:?version}"
ARCH="${2:?arch}"
cd "$(dirname "$0")/.."

case "$ARCH" in
  arm64) DIR=release/mac-arm64 ;;
  x64)   DIR=release/mac ;;
  *) echo "bad arch: $ARCH" >&2; exit 64 ;;
esac
APP=$(ls -d "$DIR"/*.app 2>/dev/null | head -n 1)
[ -n "$APP" ] && [ -d "$APP" ] || { echo "no .app in $DIR" >&2; ls release "$DIR" >&2; exit 1; }

# electron-builder names the bundle after executableName (diskpush-desktop.app).
# install.sh unzips into ~/Applications and expects DiskPush.app; the binary
# inside stays Contents/MacOS/diskpush-desktop, which its CLI shim runs.
if [ "$(basename "$APP")" != DiskPush.app ]; then
  rm -rf "$DIR/DiskPush.app"
  mv "$APP" "$DIR/DiskPush.app"
  APP="$DIR/DiskPush.app"
fi

codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"

# The installer runs the embedded CLI on the app's own Node. Prove that works
# here, on the architecture being shipped, before anyone downloads it.
BIN=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist")
echo "CFBundleExecutable: $BIN"
ELECTRON_RUN_AS_NODE=1 "$APP/Contents/MacOS/$BIN" "$APP/Contents/Resources/cli/dist/bin.js" --version

ZIP="release/DiskPush-$VERSION-mac-$ARCH.zip"
rm -f "$ZIP"
ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP"
echo "$ZIP"
