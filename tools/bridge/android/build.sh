#!/usr/bin/env bash
# Build the relay app without Gradle: javac, d8, aapt2 and apksigner from the
# Android SDK. Output: tools/bridge/android/build/jmk-bridge-relay.apk
#   ANDROID_HOME   the SDK (default ~/Android/Sdk), with platforms/android-36
#                  and build-tools/36.0.0
#   KEYSTORE       signing keystore (default ~/.android/debug.keystore, made if
#                  missing, password "android")
set -euo pipefail
cd "$(dirname "$0")"
SDK=${ANDROID_HOME:-$HOME/Android/Sdk}
TOOLS=$SDK/build-tools/36.0.0
JAR=$SDK/platforms/android-36/android.jar
KEYSTORE=${KEYSTORE:-$HOME/.android/debug.keystore}
OUT=build
rm -rf "$OUT"
mkdir -p "$OUT/classes" "$OUT/dex"

if [ ! -f "$KEYSTORE" ]; then
    mkdir -p "$(dirname "$KEYSTORE")"
    keytool -genkeypair -keystore "$KEYSTORE" -storepass android -keypass android -alias androiddebugkey \
        -dname "CN=Android Debug,O=Android,C=US" -keyalg RSA -keysize 2048 -validity 10000 >/dev/null
fi

"$TOOLS/aapt2" link -o "$OUT/base.apk" -I "$JAR" --manifest AndroidManifest.xml \
    --min-sdk-version 31 --target-sdk-version 34 --version-code 1 --version-name 0.1
javac -source 17 -target 17 -Xlint:-options -encoding UTF-8 -cp "$JAR" -d "$OUT/classes" \
    $(find src -name '*.java')
"$TOOLS/d8" --min-api 31 --lib "$JAR" --output "$OUT/dex" $(find "$OUT/classes" -name '*.class')
(cd "$OUT/dex" && zip -q -j ../base.apk classes.dex)
"$TOOLS/zipalign" -f 4 "$OUT/base.apk" "$OUT/aligned.apk"
"$TOOLS/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android \
    --out "$OUT/jmk-bridge-relay.apk" "$OUT/aligned.apk"
echo "$(pwd)/$OUT/jmk-bridge-relay.apk"
