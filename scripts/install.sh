#!/bin/sh
set -eu

# Standard POSIX installer for gemini-web-acp (macOS / Linux).
# Installs outside macOS TCC folders into ~/.local/share/gemini-web-acp and creates
# a Node-24-pinned launcher at ~/.local/bin/gemini-web-acp.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/<owner>/gemini-web-acp/main/scripts/install.sh | sh
#   sh scripts/install.sh --from-tarball ./dist/gemini-web-acp-v0.4.0.tar.gz

REPO="${GEMINI_WEB_ACP_REPO:-}"
VERSION="${GEMINI_WEB_ACP_VERSION:-latest}"
PREFIX="${GEMINI_WEB_ACP_INSTALL_DIR:-$HOME/.local/share/gemini-web-acp}"
BIN_DIR="${GEMINI_WEB_ACP_BIN_DIR:-$HOME/.local/bin}"
FROM_TARBALL=""
CHECKSUM_FILE=""
RUN_INIT=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo)
      REPO="$2"; shift 2 ;;
    --version)
      VERSION="$2"; shift 2 ;;
    --prefix)
      PREFIX="$2"; shift 2 ;;
    --bin-dir)
      BIN_DIR="$2"; shift 2 ;;
    --from-tarball)
      FROM_TARBALL="$2"; shift 2 ;;
    --checksums)
      CHECKSUM_FILE="$2"; shift 2 ;;
    --init)
      RUN_INIT=1; shift ;;
    -h|--help)
      cat <<'EOF'
Usage: install.sh [options]
  --from-tarball PATH   Install from a local gemini-web-acp-v*.tar.gz release archive
  --checksums PATH      Optional SHA256SUMS.txt file for local tarball verification
  --repo OWNER/REPO     GitHub repository for downloading release archives
  --version TAG         Release tag (e.g. v0.4.0) or "latest" (default: latest)
  --prefix DIR          Install directory (default: ~/.local/share/gemini-web-acp)
  --bin-dir DIR         Launcher bin directory (default: ~/.local/bin)
  --init                Run 'gemini-web-acp init' immediately after installation
EOF
      exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2 ;;
  esac
done

find_node24() {
  for cand in "${GEMINI_WEB_ACP_NODE_BIN:-}" "$(command -v node 2>/dev/null || true)" \
    /opt/homebrew/opt/node@24/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -n "$cand" ] && [ -x "$cand" ] || continue
    major="$("$cand" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
    if [ "$major" -ge 24 ]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  if [ -d "$HOME/.nvm/versions/node" ]; then
    for cand in "$HOME"/.nvm/versions/node/v24.*/bin/node "$HOME"/.nvm/versions/node/v2[5-9].*/bin/node; do
      [ -x "$cand" ] || continue
      printf '%s\n' "$cand"
      return 0
    done
  fi
  return 1
}

NODE_BIN="$(find_node24 || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js >= 24 is required (node:sqlite)." >&2
  echo "Install Node 24 first, e.g.:" >&2
  echo "  macOS (Homebrew): brew install node@24" >&2
  echo "  nvm:              nvm install 24 && nvm use 24" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/gwa-install.XXXXXX")"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT INT TERM

TARBALL_PATH="$FROM_TARBALL"
SUMS_PATH="$CHECKSUM_FILE"

if [ -z "$TARBALL_PATH" ]; then
  if [ -z "$REPO" ]; then
    echo "Error: provide --from-tarball PATH or --repo OWNER/REPO (or set GEMINI_WEB_ACP_REPO)." >&2
    exit 1
  fi
  if [ "$VERSION" = "latest" ]; then
    API_URL="https://api.github.com/repos/${REPO}/releases/latest"
    TAG="$(curl -fsSL "$API_URL" | "$NODE_BIN" -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(String(d.tag_name || ""));')"
    if [ -z "$TAG" ]; then
      echo "Error: failed to resolve latest release tag from ${API_URL}." >&2
      exit 1
    fi
  else
    TAG="$VERSION"
  fi
  ARCHIVE_NAME="gemini-web-acp-${TAG}.tar.gz"
  BASE_DL="https://github.com/${REPO}/releases/download/${TAG}"
  TARBALL_PATH="$TMP_DIR/$ARCHIVE_NAME"
  SUMS_PATH="$TMP_DIR/SHA256SUMS.txt"
  echo "Downloading ${ARCHIVE_NAME} from ${REPO} (${TAG})..."
  curl -fsSL "${BASE_DL}/${ARCHIVE_NAME}" -o "$TARBALL_PATH"
  curl -fsSL "${BASE_DL}/SHA256SUMS.txt" -o "$SUMS_PATH" || SUMS_PATH=""
fi

if [ ! -f "$TARBALL_PATH" ]; then
  echo "Error: archive not found at ${TARBALL_PATH}" >&2
  exit 1
fi

if [ -n "$SUMS_PATH" ] && [ -f "$SUMS_PATH" ]; then
  ARCHIVE_BASE="$(basename "$TARBALL_PATH")"
  EXPECTED_SUM="$(awk -v f="$ARCHIVE_BASE" '$2 == f { print $1; exit }' "$SUMS_PATH")"
  if [ -n "$EXPECTED_SUM" ]; then
    if command -v shasum >/dev/null 2>&1; then
      ACTUAL_SUM="$(shasum -a 256 "$TARBALL_PATH" | awk '{print $1}')"
    elif command -v sha256sum >/dev/null 2>&1; then
      ACTUAL_SUM="$(sha256sum "$TARBALL_PATH" | awk '{print $1}')"
    else
      ACTUAL_SUM="$("$NODE_BIN" -e 'const fs=require("fs"),c=require("crypto"); process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$TARBALL_PATH")"
    fi
    if [ "$ACTUAL_SUM" != "$EXPECTED_SUM" ]; then
      echo "Error: SHA-256 checksum mismatch for ${ARCHIVE_BASE}." >&2
      exit 1
    fi
    echo "Verified SHA-256 checksum for ${ARCHIVE_BASE}."
  fi
fi

STAGE_DIR="$TMP_DIR/extracted"
mkdir -p "$STAGE_DIR"
tar -xzf "$TARBALL_PATH" -C "$STAGE_DIR" --strip-components=1

if [ ! -f "$STAGE_DIR/src/cli.mjs" ]; then
  echo "Error: archive is missing src/cli.mjs." >&2
  exit 1
fi

mkdir -p "$(dirname "$PREFIX")" "$BIN_DIR"
BACKUP_DIR=""
if [ -d "$PREFIX" ]; then
  # Preserve runtime-data if upgrading an in-place install
  if [ -d "$PREFIX/runtime-data" ] && [ ! -d "$STAGE_DIR/runtime-data" ]; then
    cp -Rp "$PREFIX/runtime-data" "$STAGE_DIR/runtime-data"
  fi
  BACKUP_DIR="${PREFIX}.prev.$$"
  mv "$PREFIX" "$BACKUP_DIR"
fi

if ! mv "$STAGE_DIR" "$PREFIX"; then
  [ -n "$BACKUP_DIR" ] && mv "$BACKUP_DIR" "$PREFIX" || true
  echo "Error: failed to move installation into ${PREFIX}." >&2
  exit 1
fi
[ -n "$BACKUP_DIR" ] && rm -rf "$BACKUP_DIR" || true

chmod 755 "$PREFIX/src/cli.mjs"

LAUNCHER="$BIN_DIR/gemini-web-acp"
cat > "$LAUNCHER" <<EOF
#!/bin/sh
NODE_BIN="\${GEMINI_WEB_ACP_NODE_BIN:-$NODE_BIN}"
if [ ! -x "\$NODE_BIN" ]; then
  NODE_BIN="node"
fi
exec "\$NODE_BIN" --no-warnings "$PREFIX/src/cli.mjs" "\$@"
EOF
chmod 755 "$LAUNCHER"

echo "Installed gemini-web-acp into: $PREFIX"
echo "Launcher created at:          $LAUNCHER (Node: $NODE_BIN)"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo ""
    echo "Note: add $BIN_DIR to your PATH, e.g.:"
    echo "  export PATH=\"$BIN_DIR:\$PATH\""
    ;;
esac

if [ "$RUN_INIT" -eq 1 ]; then
  exec "$LAUNCHER" init
else
  echo ""
  echo "Next step: run interactive onboarding:"
  echo "  $LAUNCHER init"
fi
