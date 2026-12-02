#!/bin/sh
# The downloaded ffmpeg on a bare system. ffmpeg.sh runs it inside each base
# image.
#
#   check.sh <ffmpeg> <work dir>
#
# A recording is JPEG frames in a QuickTime file, at whatever size the page
# was; `wain video add` also takes a WebM. Each is converted with
# recording.rs's own arguments (ffmpeg_convert), and the result must be an
# H.264 MP4 at the even size below.
set -eu
ff=$1 work=$2

fail() {
  echo "check.sh: $*" >&2
  exit 1
}

"$ff" -hide_banner -version | head -1
"$ff" -hide_banner -encoders 2>/dev/null | grep -q ' libx264 ' || fail "no libx264 encoder"

convert() {
  "$ff" -hide_banner -loglevel error -y -i "$1" \
    -vf 'scale=trunc(iw/2)*2:trunc(ih/2)*2' \
    -c:v libx264 -pix_fmt yuv420p -movflags +faststart "$2"
  info=$("$ff" -hide_banner -i "$2" 2>&1 || true)
  echo "$info" | grep -q 'Video: h264' || fail "$2 is not H.264: $info"
  # A JPEG recording is full range, which ffmpeg 9 keeps and names yuvj420p.
  echo "$info" | grep -Eq 'yuvj?420p' || fail "$2 is not 4:2:0: $info"
  echo "$info" | grep -q '640x360' || fail "$2 is not 640x360: $info"
  echo "$2: $(echo "$info" | grep 'Video:' | sed 's/^ *//')"
}

"$ff" -hide_banner -loglevel error -y -f lavfi -i testsrc2=size=641x361:rate=10 -t 2 \
  -c:v mjpeg -pix_fmt yuvj420p -q:v 4 "$work/recording.mov"
convert "$work/recording.mov" "$work/recording.mp4"

"$ff" -hide_banner -loglevel error -y -f lavfi -i testsrc2=size=641x361:rate=10 -t 1 \
  -c:v libvpx-vp9 -b:v 200k "$work/screen.webm"
convert "$work/screen.webm" "$work/screen.mp4"
