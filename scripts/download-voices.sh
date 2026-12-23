#!/usr/bin/env bash
# Download the Piper voices listed in voice-service/tts/voices.txt.
# Files already present with the right SHA-256 are skipped.
#
# Usage: ./scripts/download-voices.sh [--force]
#   --force   replace a local file whose hash does not match voices.txt
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="$REPO_ROOT/voice-service/tts/voices.txt"
MODEL_DIR="$REPO_ROOT/voice-service/tts/models"
BASE_URL="https://huggingface.co/rhasspy/piper-voices/resolve"

FORCE=0
case "${1:-}" in
  "")        ;;
  --force)   FORCE=1 ;;
  -h|--help) sed -n '2,6p' "${BASH_SOURCE[0]}"; exit 0 ;;
  *)         echo "unknown option: $1" >&2; exit 2 ;;
esac

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum < "$1" | cut -d' ' -f1
  else
    shasum -a 256 < "$1" | cut -d' ' -f1
  fi
}

mkdir -p "$MODEL_DIR"
revision=""
failed=0

# tr: a Windows checkout may have CRLF line endings.
while read -r key value; do
  [[ -z "$key" || "$key" == \#* ]] && continue
  if [[ "$key" == "revision" ]]; then
    revision="$value"
    continue
  fi

  name="$(basename "$value")"
  target="$MODEL_DIR/$name"
  if [[ -f "$target" ]]; then
    if [[ "$(sha256_of "$target")" == "$key" ]]; then
      echo "[voices] $name is already here"
      continue
    fi
    if (( ! FORCE )); then
      echo "[voices] $name does not match voices.txt. Run again with --force to replace it." >&2
      failed=1
      continue
    fi
  fi

  echo "[voices] downloading $name"
  curl -fsSL --retry 3 -o "$target.part" "$BASE_URL/$revision/$value"
  if [[ "$(sha256_of "$target.part")" != "$key" ]]; then
    rm -f "$target.part"
    echo "[voices] $name failed its SHA-256 check, so it was not installed" >&2
    failed=1
    continue
  fi
  mv -f "$target.part" "$target"
done < <(tr -d '\r' < "$MANIFEST")

exit "$failed"
