#!/bin/sh
# Builds build/Agents.app on a Mac: the page (with Bun), the core (with Cargo), the Swift around them, and
# the icon. Needs Bun, Rust (https://rustup.rs) and Xcode's command line tools (`xcode-select --install`).
#
#   mac/build.sh              for this Mac's own kind of processor
#   UNIVERSAL=1 mac/build.sh  one app for both kinds, Apple silicon and Intel
set -eu
cd "$(dirname "$0")/.."

(cd web && bun install && bun run build)

app=build/Agents.app
rm -rf "$app" build/Agents.iconset
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" build/Agents.iconset

if [ "${UNIVERSAL:-}" = 1 ]; then
  rustup target add aarch64-apple-darwin x86_64-apple-darwin
  cargo build --release --locked --target aarch64-apple-darwin
  cargo build --release --locked --target x86_64-apple-darwin
  lipo -create target/aarch64-apple-darwin/release/ahp-core target/x86_64-apple-darwin/release/ahp-core -output "$app/Contents/MacOS/ahp-core"
  swiftc -O -target arm64-apple-macos13.0 mac/Sources/*.swift -o build/Agents-arm64
  swiftc -O -target x86_64-apple-macos13.0 mac/Sources/*.swift -o build/Agents-x86_64
  lipo -create build/Agents-arm64 build/Agents-x86_64 -output "$app/Contents/MacOS/Agents"
  rm build/Agents-arm64 build/Agents-x86_64
else
  cargo build --release --locked
  cp target/release/ahp-core "$app/Contents/MacOS/ahp-core"
  swiftc -O mac/Sources/*.swift -o "$app/Contents/MacOS/Agents"
fi

cp mac/Info.plist "$app/Contents/Info.plist"
cp -R web/dist "$app/Contents/Resources/web"

for size in 16 32 128 256 512; do
  sips -z "$size" "$size" mac/icon.png --out "build/Agents.iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" mac/icon.png --out "build/Agents.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns build/Agents.iconset -o "$app/Contents/Resources/Agents.icns"
rm -rf build/Agents.iconset

# Signed for this Mac only, which is enough to run it here: the core first, then the app around it.
codesign --force --sign - "$app/Contents/MacOS/ahp-core"
codesign --force --sign - "$app"

echo "Built $app. Run it with: open $app"
