#!/bin/sh
# Renders extension icons and the Edge store logo from icon.svg.
# Needs rsvg-convert (librsvg) and ImageMagick (magick).
# Usage: sh store/images/src/make-icons.sh   (then run render.mjs for screenshots and the promo tile)
# Output: static/icons/icon{16,32,48}.png (full bleed), static/icons/icon128.png (96x96 art in 16 px
#         transparent padding, Chrome Web Store icon rule), store/images/edge-logo-300.png (full bleed).
set -eu
root=$(cd "$(dirname "$0")/../../.." && pwd)
svg="$root/store/images/src/icon.svg"
icons="$root/static/icons"
for s in 16 32 48; do
  rsvg-convert -w "$s" -h "$s" "$svg" -o "$icons/icon$s.png"
done
tmp=$(mktemp -d)
rsvg-convert -w 96 -h 96 "$svg" -o "$tmp/art96.png"
magick -size 128x128 xc:none "$tmp/art96.png" -gravity center -composite -strip "$icons/icon128.png"
rm -rf "$tmp"
rsvg-convert -w 300 -h 300 "$svg" -o "$root/store/images/edge-logo-300.png"
echo "wrote $icons and store/images/edge-logo-300.png"
