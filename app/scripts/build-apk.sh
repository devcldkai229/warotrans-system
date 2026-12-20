#!/usr/bin/env bash
# Builds the installable APK: dist/WaroTrans-<version>.apk. The Android project is generated again from app.json every
# time: an old android/ folder once shipped an APK without the camera permission.
#   bash scripts/build-apk.sh [API URL]
set -euo pipefail
cd "$(dirname "$0")/.."
export EXPO_PUBLIC_API_URL="${1:-https://synctis.in}" NODE_ENV=production CI=1
VERSION="$(node -p "require('./app.json').expo.version")"
SDK="${ANDROID_HOME:-$LOCALAPPDATA/Android/Sdk}"

# The same signing key as before, so a new version installs over the old one.
KEY="$(mktemp)"; [[ -f android/app/debug.keystore ]] && cp android/app/debug.keystore "$KEY" || KEY=""
PKG="$(mktemp)"; cp package.json "$PKG"
npx expo prebuild --platform android --clean --no-install
cp "$PKG" package.json   # prebuild rewrites the npm scripts
[[ -n "$KEY" ]] && cp "$KEY" android/app/debug.keystore
echo "sdk.dir=$(cygpath -m "$SDK" 2>/dev/null || echo "$SDK")" > android/local.properties

(cd android && ./gradlew :app:assembleRelease -PreactNativeArchitectures=arm64-v8a,armeabi-v7a,x86_64 --console=plain)

APK=android/app/build/outputs/apk/release/app-release.apk
AAPT="$(ls -d "$SDK"/build-tools/* | tail -1)/aapt2"
PERMS="$("$AAPT" dump permissions "$APK")"
for p in CAMERA INTERNET; do
  grep -q "android.permission.$p'" <<<"$PERMS" || { echo "FAIL: the APK does not ask for $p" >&2; exit 1; }
done
unzip -p "$APK" assets/index.android.bundle | grep -acF "$EXPO_PUBLIC_API_URL" >/dev/null || { echo "FAIL: the APK does not use $EXPO_PUBLIC_API_URL" >&2; exit 1; }
mkdir -p dist && cp "$APK" "dist/WaroTrans-$VERSION.apk"
echo "OK dist/WaroTrans-$VERSION.apk -> $EXPO_PUBLIC_API_URL"
