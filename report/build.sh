#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD="$DIR/build"
mkdir -p "$BUILD/images"

SCRIPTS_DIR="$DIR/scripts"
if [ ! -f "$SCRIPTS_DIR/polish_docx.ps1" ]; then
  ALT_SCRIPTS="$(cd "$DIR/../.." && pwd)/scripts"
  if [ -f "$ALT_SCRIPTS/polish_docx.ps1" ]; then
    SCRIPTS_DIR="$ALT_SCRIPTS"
  fi
fi

shopt -s nullglob
CHAPTERS=("$DIR"/[0-9][0-9]-*.md)
shopt -u nullglob
if [ ${#CHAPTERS[@]} -eq 0 ]; then
  echo "No numbered chapter Markdown files ([0-9][0-9]-*.md) found in $DIR" >&2
  exit 1
fi

: > "$BUILD/bao-cao.raw.md"
for ch in "${CHAPTERS[@]}"; do
  cat "$ch" >> "$BUILD/bao-cao.raw.md"
  printf '\n\n' >> "$BUILD/bao-cao.raw.md"
done

awk -v dir="$DIR" '/^[[:space:]]*<!-- *include: *([^ ]+) *-->[[:space:]]*$/ {
  match($0, /<!-- *include: *([^ ]+) *-->/, m);
  f = dir "/" m[1];
  while ((getline line < f) > 0) print line;
  close(f);
  next
} { print }' "$BUILD/bao-cao.raw.md" > "$BUILD/bao-cao.md"
rm -f "$BUILD/bao-cao.raw.md"

rm -f "$BUILD/images/"*.png
shopt -s nullglob
PNGS=("$DIR/images/"*.png)
shopt -u nullglob
if [ ${#PNGS[@]} -gt 0 ]; then
  cp "${PNGS[@]}" "$BUILD/images/"
fi
cp "$DIR/fit-images.lua" "$DIR/ptit-layout.lua" "$DIR/reference.docx" "$BUILD/"

MSYS_NO_PATHCONV=1 docker run --rm \
  -v "$BUILD:/work" \
  -w /work \
  pandoc/core:3.8 \
  bao-cao.md \
  --from=markdown+pipe_tables+table_captions+raw_html+fenced_code_blocks+backtick_code_blocks \
  --to=docx \
  --lua-filter=fit-images.lua \
  --lua-filter=ptit-layout.lua \
  --reference-doc=reference.docx \
  -o bao-cao.docx

if command -v powershell.exe >/dev/null 2>&1; then
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$SCRIPTS_DIR/polish_docx.ps1" -DocxPath "$BUILD/bao-cao.docx" -AssetsDir "$DIR/assets" -CoverConfigPath "$DIR/cover.json"
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$SCRIPTS_DIR/update_toc_word.ps1" -DocxPath "$BUILD/bao-cao.docx"
fi

echo "Done -> $BUILD/bao-cao.docx"
