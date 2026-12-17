#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FORCE=0
OUT_ARG=""

for arg in "$@"; do
  if [[ "$arg" == "--force" ]]; then
    FORCE=1
  elif [[ -z "$OUT_ARG" ]]; then
    OUT_ARG="$arg"
  fi
done

OUT="${OUT_ARG:-${GEMINI_WEB_ACP_AX_APP:-$HOME/Applications/GeminiMacAppAX.app}}"
BIN="$OUT/Contents/MacOS/GeminiMacAppAX"
RES="$OUT/Contents/Resources"
STAMP="$RES/source.sha256"
BUNDLE_ID="com.local.gemini-web-acp.mac-ax"

CURRENT_HASH="$(shasum -a 256 "$ROOT/GeminiMacAppAX.swift" "$ROOT/Info.plist" | shasum -a 256 | awk '{print $1}')"

if [[ "$FORCE" -eq 0 && -x "$BIN" && -f "$STAMP" ]]; then
  EXISTING_HASH="$(cat "$STAMP" 2>/dev/null || true)"
  if [[ "$EXISTING_HASH" == "$CURRENT_HASH" ]]; then
    echo "Up-to-date (signature preserved): $OUT"
    exit 0
  fi
fi

# Build and sign atomically inside a staging bundle first so macOS LaunchServices
# never indexes a half-constructed .app without its executable (avoids kLSNoExecutableErr -10827).
STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/gwa-mac-ax-build.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT
STAGE_APP="$STAGE_DIR/GeminiMacAppAX.app"

mkdir -p "$STAGE_APP/Contents/MacOS" "$STAGE_APP/Contents/Resources"
cp "$ROOT/Info.plist" "$STAGE_APP/Contents/Info.plist"
swiftc -O \
  -framework AppKit \
  -framework ApplicationServices \
  -framework CoreGraphics \
  "$ROOT/GeminiMacAppAX.swift" \
  -o "$STAGE_APP/Contents/MacOS/GeminiMacAppAX"
chmod 755 "$STAGE_APP/Contents/MacOS/GeminiMacAppAX"
printf '%s\n' "$CURRENT_HASH" > "$STAGE_APP/Contents/Resources/source.sha256"

SIGN_IDENTITY="${GEMINI_WEB_ACP_CODESIGN_IDENTITY:-}"
if [[ -z "$SIGN_IDENTITY" ]] && command -v security >/dev/null 2>&1; then
  if security find-identity -v -p codesigning 2>/dev/null | grep -Fq '"GeminiMacAppAX Local Signing"'; then
    SIGN_IDENTITY="GeminiMacAppAX Local Signing"
  fi
fi

USED_ADHOC=0
if [[ -n "$SIGN_IDENTITY" ]]; then
  codesign --force --sign "$SIGN_IDENTITY" --identifier "$BUNDLE_ID" "$STAGE_APP" >/dev/null 2>&1 \
    || {
      USED_ADHOC=1
      codesign --force --sign - --identifier "$BUNDLE_ID" "$STAGE_APP" >/dev/null 2>&1 \
        || codesign --force --sign - "$STAGE_APP"
    }
else
  USED_ADHOC=1
  codesign --force --sign - --identifier "$BUNDLE_ID" "$STAGE_APP" >/dev/null 2>&1 \
    || codesign --force --sign - "$STAGE_APP"
fi

mkdir -p "$(dirname "$OUT")"
rm -rf "$OUT"
mv "$STAGE_APP" "$OUT"
touch "$OUT"

if [[ "$USED_ADHOC" -eq 1 && "$OUT" == "$HOME/Applications/GeminiMacAppAX.app" && -x /usr/bin/tccutil ]]; then
  /usr/bin/tccutil reset Accessibility "$BUNDLE_ID" >/dev/null 2>&1 || true
fi

echo "Built and signed: $OUT"
