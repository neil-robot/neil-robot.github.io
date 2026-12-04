#!/usr/bin/env bash
# Turn a raw video or image into the web-ready file the landing page expects, in site/media/.
#
#   scripts/encode_media.sh hero   raw/hero.mov                      -> hero.mp4 + hero.jpg
#   scripts/encode_media.sh clip   raw/cup.mov    vla-cup-lifting    -> vla-cup-lifting.mp4 + .jpg
#   scripts/encode_media.sh clip   raw/build.mov  assembly           -> assembly.mp4 + .jpg
#   scripts/encode_media.sh photo  raw/neil.jpg                      -> neil-photo.jpg (4:5)
#   scripts/encode_media.sh render raw/neil.png                      -> neil-render.png (4:3, keeps transparency)
#   scripts/encode_media.sh og     raw/neil.jpg                      -> og-image.jpg (1200x630 social card)
#
# Videos come out 1280x720 (cropped to 16:9 from the center), H.264, muted, with no metadata, ready to stream.
# POSTER_AT=seconds picks the poster frame (default 1). KEEP_AUDIO=1 keeps the sound
# (for the hero, if the dance has music; then set data-sound="on" on its .media in index.html).
# CRF=n trades size for quality (default 28; higher is smaller).
# ROTATE=cw or ROTATE=ccw turns the picture a quarter turn before cropping: the overhead
# camera's footage comes out portrait, and a view from above reads as well on its side.
# SPEED=n plays the video n times faster (e.g. SPEED=3.5 turns 70 s into 20 s), without sound.
# CROP=w:h:x:y keeps only that rectangle of the source, before ROTATE, to trim a stray edge:
# CROP=1912:1080:8:0 drops the 8 left pixels of a 1920x1080 frame (ffmpeg's crop filter; keep x even).
#
#   ROTATE=ccw SPEED=3.5 scripts/encode_media.sh clip raw/agent-cup.mp4 mcp-cup-lifting
set -euo pipefail

kind=${1:?kind: hero, clip, photo, render or og}
src=${2:?input file}
name=${3:-}
out_dir="$(cd "$(dirname "$0")/.." && pwd)/site/media"
mkdir -p "$out_dir"
crf=${CRF:-28}
poster_at=${POSTER_AT:-1}

# Budgets keep the page light and GitHub Pages under its soft bandwidth limit.
budget_kb() {
  case "$1" in
    hero.mp4) echo 3072 ;;
    *.mp4) echo 3072 ;;
    *.png) echo 500 ;;
    *) echo 400 ;;
  esac
}

report() {
  local file=$1 size_kb limit
  size_kb=$(( $(wc -c < "$file") / 1024 ))
  limit=$(budget_kb "$(basename "$file")")
  if (( size_kb > limit )); then
    echo "TOO BIG  $(basename "$file"): ${size_kb} KB, budget ${limit} KB. Shorten it, or raise CRF."
  else
    echo "ok       $(basename "$file"): ${size_kb} KB (budget ${limit} KB)"
  fi
}

video() {
  local base=$1 audio=(-an) cut="" turn="" speed=${SPEED:-1}
  case ${ROTATE:-} in
    "") ;;
    cw) turn="transpose=clock," ;;
    ccw) turn="transpose=cclock," ;;
    *) echo "ROTATE must be cw or ccw, not '$ROTATE'" >&2; exit 2 ;;
  esac
  if [[ -n ${CROP:-} ]]; then cut="crop=${CROP},"; fi
  if ! [[ $speed =~ ^[0-9]+([.][0-9]+)?$ ]] || [[ $speed =~ ^0+([.]0+)?$ ]]; then
    echo "SPEED must be a number above 0, not '$speed'" >&2; exit 2
  fi
  if [[ ${KEEP_AUDIO:-0} == 1 ]]; then
    if [[ $speed == 1 ]]; then audio=(-map "0:a:0?" -c:a aac -b:a 96k)
    else echo "note: SPEED drops the sound, so KEEP_AUDIO is ignored"; fi
  fi
  # -map keeps only the picture (and the sound, if kept): no timecode or other data tracks.
  # -map_metadata -1 drops the source's tags, which a phone fills with the place and time of the shot.
  ffmpeg -loglevel error -y -i "$src" -map 0:v:0 -map_metadata -1 \
    -vf "${cut}${turn}scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,setpts=PTS/${speed},fps=30" \
    -c:v libx264 -profile:v high -pix_fmt yuv420p -preset slow -crf "$crf" \
    "${audio[@]}" -movflags +faststart "$out_dir/$base.mp4"
  ffmpeg -loglevel error -y -ss "$poster_at" -i "$out_dir/$base.mp4" -frames:v 1 -q:v 4 "$out_dir/$base.jpg"
  report "$out_dir/$base.mp4"
  report "$out_dir/$base.jpg"
  local seconds
  seconds=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$out_dir/$base.mp4")
  echo "         $(basename "$base").mp4 runs ${seconds%.*} s"
}

case "$kind" in
  hero)   video hero ;;
  clip)   video "${name:?clip needs a name, e.g. vla-cup-lifting}" ;;
  photo)
    ffmpeg -loglevel error -y -i "$src" \
      -vf "scale=1280:1600:force_original_aspect_ratio=increase,crop=1280:1600" -q:v 4 "$out_dir/neil-photo.jpg"
    report "$out_dir/neil-photo.jpg" ;;
  render)
    ffmpeg -loglevel error -y -i "$src" \
      -vf "scale=1600:1200:force_original_aspect_ratio=decrease,pad=1600:1200:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba" \
      -compression_level 9 "$out_dir/neil-render.png"
    report "$out_dir/neil-render.png" ;;
  og)
    ffmpeg -loglevel error -y -i "$src" \
      -vf "scale=1200:630:force_original_aspect_ratio=increase,crop=1200:630" -q:v 3 "$out_dir/og-image.jpg"
    report "$out_dir/og-image.jpg" ;;
  *) echo "unknown kind: $kind (hero, clip, photo, render or og)" >&2; exit 2 ;;
esac

echo "Check the result in the page: python3 -m http.server -d site 8000"
echo "Before publishing, look through the result for faces, screens and anything private."
