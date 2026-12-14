/// How long one picture or recording may take before its thumbnail is given up.
const GIVE_UP_MS = 8000;

/// Past a recording's start, where its first frame is: an iOS simulator
/// recording's lands at ~0.095s, and a seek to just past zero draws nothing there.
const FIRST_FRAME = 0.1;

/// The largest side a thumbnail is drawn at, in px, and the step it is
/// downscaled through. No larger: measured in WebKitGTK, drawing a picture
/// into a 2D canvas over 128px a side keeps about 10MB per picture after the
/// canvas is gone, which a 128px one does not. A grid cell is about 50px, so
/// 128px still covers a retina display at the panel's usual widths.
export const THUMB_MAX_PX = 128;

/// Canvas pixels for a box `cssPx` across at `dpr`, capped at [`THUMB_MAX_PX`]:
/// past that the extra pixels are detail a 128px step cannot carry anyway, and
/// they are memory kept per cell for the panel's whole time on screen.
export function thumbPx(cssPx: number, dpr: number): number {
  if (!Number.isFinite(cssPx) || cssPx <= 0) return 1;
  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  return Math.min(THUMB_MAX_PX, Math.max(1, Math.round(cssPx * scale)));
}

/// The middle square of a `w`×`h` source, as `object-cover` would crop it.
export function squareCrop(w: number, h: number): { x: number; y: number; side: number } {
  const side = Math.min(w, h);
  return { x: (w - side) / 2, y: (h - side) / 2, side };
}

/// The sizes halving from `from` down toward `to`: each step is half the one
/// before, and none lands under `to`, so the last step is under twice it.
export function halvingSteps(from: number, to: number): number[] {
  const steps: number[] = [];
  for (let at = from; at / 2 >= to; at /= 2) steps.push(at / 2);
  return steps;
}

/// The thumbnail being drawn, so the one after it waits: each holds its
/// picture's full-size decode until it is drawn, and one at a time keeps that
/// to a single picture's worth however long the list.
let chain: Promise<unknown> = Promise.resolve();

/// Draws `src`, or a recording's first frame, cropped square into `canvas` at
/// the canvas's own size, then lets the full-size copy go. The canvas is what
/// stays: 4 bytes a pixel of a box a list row's height, not of the picture.
/// The caller sizes the canvas (see [`thumbPx`]); sizing it clears it, which
/// the draw relies on for a transparent picture.
///
/// An element off the page rather than `fetch` and `createImageBitmap`: a
/// picture's server answers without CORS headers, which would refuse the read,
/// while a cross-origin draw only taints a canvas nothing reads back.
///
/// Resolves false where it could not draw, or was cancelled through `signal`.
export function drawThumbnail(
  canvas: HTMLCanvasElement,
  src: string,
  video: boolean,
  signal: AbortSignal,
): Promise<boolean> {
  const run = chain.then(() => (signal.aborted ? false : (video ? drawFrame : drawPicture)(canvas, src, signal)));
  chain = run.catch(() => {});
  return run.catch(() => false);
}

async function drawPicture(canvas: HTMLCanvasElement, src: string, signal: AbortSignal): Promise<boolean> {
  const img = new Image();
  img.decoding = "async";
  img.src = src;
  try {
    await within(img.decode(), signal);
    return cover(canvas, img, img.naturalWidth, img.naturalHeight);
  } finally {
    // The decode belongs to this element; dropping its source is what frees it.
    img.src = "";
  }
}

async function drawFrame(canvas: HTMLCanvasElement, src: string, signal: AbortSignal): Promise<boolean> {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = src;
  try {
    await within(once(video, "loadeddata"), signal);
    const start = video.seekable.length > 0 ? video.seekable.start(0) : 0;
    const end = Number.isFinite(video.duration) ? video.duration : Infinity;
    video.currentTime = Math.min(start + FIRST_FRAME, (start + end) / 2);
    await within(once(video, "seeked"), signal);
    return cover(canvas, video, video.videoWidth, video.videoHeight);
  } finally {
    // A media element keeps its decoder until its source is taken and it loads again.
    video.removeAttribute("src");
    video.load();
  }
}

/// Fills the canvas with the middle square of a `w`×`h` source, as `object-cover` would.
///
/// Through a `THUMB_MAX_PX` square, halved down from there: one draw straight
/// to a cell's size samples a few source pixels per target pixel, which turns
/// a page of text into speckle. A source already at that size, or a canvas
/// already at it, has nothing to halve through.
function cover(canvas: HTMLCanvasElement, source: CanvasImageSource, w: number, h: number): boolean {
  const ctx = canvas.getContext("2d");
  if (!ctx || !w || !h) return false;
  const { x, y, side } = squareCrop(w, h);
  if (side <= THUMB_MAX_PX || canvas.width >= THUMB_MAX_PX) {
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, x, y, side, side, 0, 0, canvas.width, canvas.height);
    return true;
  }
  const scratch = document.createElement("canvas");
  const sctx = scratch.getContext("2d");
  if (!sctx) return false;
  scratch.width = scratch.height = THUMB_MAX_PX;
  sctx.imageSmoothingQuality = "high";
  sctx.drawImage(source, x, y, side, side, 0, 0, THUMB_MAX_PX, THUMB_MAX_PX);
  // Each pass replaces what it lands on, or a transparent picture shows the
  // larger pass under it.
  sctx.globalCompositeOperation = "copy";
  let at = THUMB_MAX_PX;
  for (const step of halvingSteps(at, canvas.width)) {
    sctx.drawImage(scratch, 0, 0, at, at, 0, 0, step, step);
    at = step;
  }
  ctx.drawImage(scratch, 0, 0, at, at, 0, 0, canvas.width, canvas.height);
  scratch.width = scratch.height = 0;
  return true;
}

function once(el: HTMLMediaElement, event: string): Promise<void> {
  return new Promise((resolve, reject) => {
    el.addEventListener(event, () => resolve(), { once: true });
    el.addEventListener("error", () => reject(new Error(`could not load ${el.src}`)), { once: true });
  });
}

/// `work`, or a rejection on cancel or on taking too long.
function within<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("thumbnail timed out")), GIVE_UP_MS);
    const abort = () => reject(new Error("thumbnail cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    });
  });
}
