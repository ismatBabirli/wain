import { useEffect, useRef, useState } from "react";
import { Play } from "lucide-react";

import ImageLightbox, { type LightboxImage } from "@/components/chat/ImageLightbox";
import Spinner from "@/components/ui/spinner";
import { basename } from "@/lib/format";
import { allMedia, loadOlderMedia, olderCursor, type HeldLog, type OlderMedia } from "@/lib/olderMedia";
import { drawThumbnail, thumbPx } from "@/lib/thumbnail";
import { fileSrc, invoke, qualify, serverOfSession } from "@/lib/transport";
import { cn } from "@/lib/utils";
import type { SessionPage } from "@/types/events";

/// How many the grid opens on, and how many each Load more adds.
const LOAD_MORE = 10;

type MediaFilter = "all" | "you" | "ai";
const MEDIA_FILTERS: { id: MediaFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "you", label: "You" },
  { id: "ai", label: "AI" },
];

/// A contact sheet of every picture and recording in `logs`, each opening the
/// transcript's own viewer to step through the set. Opens on the newest ten
/// and Load more adds ten, whatever the chat has paged in meanwhile: from
/// what the transcript already holds where it can, from the log past that.
///
/// `logs` is newest first and is more than one only for a bot's chat, which
/// an agent switch splits into several sessions read as one conversation.
///
/// `shown` is whether the reader can see the grid. Thumbnails are drawn only
/// then, and dropped when it goes.
export default function AttachmentGrid({ logs, shown: open }: { logs: HeldLog[]; shown: boolean }) {
  // The open picture by its source, not its position: the list is newest first,
  // so a screenshot landing while the viewer is open would shift every index.
  const [openSrc, setOpenSrc] = useState<string | null>(null);
  const [filter, setFilter] = useState<MediaFilter>("all");
  // Per session, since the pane stays mounted across a session switch.
  const [older, setOlder] = useState<Record<string, OlderMedia>>({});
  const [shownBy, setShownBy] = useState<Record<string, number>>({});
  const key = logs[0]?.sessionId ?? "";
  const shown = shownBy[key] ?? LOAD_MORE;
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  // Outside `ChatSessionContext`, so the session's server is named here rather
  // than through `useSessionPath`.
  const server = serverOfSession(logs[0]?.sessionId ?? "");
  const media = allMedia(logs, older);
  const items = media
    .filter((m) => filter === "all" || m.byYou === (filter === "you"))
    .map((m) =>
      "video" in m
        ? { src: fileSrc(qualify(m.video, server)), name: basename(m.video), video: true }
        : {
            src: m.image.path ? fileSrc(qualify(m.image.path, server)) : m.image.url,
            name: m.image.path ? basename(m.image.path) : "image",
          },
    )
    .filter((item): item is LightboxImage => Boolean(item.src));
  const visible = items.slice(0, shown);
  const at = visible.findIndex((item) => item.src === openSrc);
  const hasMore = items.length > shown || logs.some((log) => olderCursor(log, older[log.sessionId]) != null);

  const loadMore = async () => {
    const showMore = () => setShownBy((prev) => ({ ...prev, [key]: shown + LOAD_MORE }));
    // Already in hand: nothing to read.
    if (items.length >= shown + LOAD_MORE) return showMore();
    setLoading(true);
    setFailed(false);
    try {
      // The media lines alone, read back from `before` until there are enough.
      // A server from before `list_attachments` sends whole turns instead.
      const page = (sessionId: string, before: number) =>
        invoke<SessionPage>("list_attachments", { sessionId, before, limit: LOAD_MORE }).catch(() =>
          invoke<SessionPage>("get_session_page", { sessionId, before, turns: 16 }),
        );
      setOlder(await loadOlderMedia(logs, older, page, shown + LOAD_MORE - items.length));
      showMore();
    } catch (e) {
      console.error("failed to load older attachments", e);
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };

  // Empty cells finish the last row, so the lines run the whole width rather
  // than stopping where the pictures do.
  const filler = (6 - ((visible.length + (hasMore ? 1 : 0)) % 6)) % 6;
  const cell = "aspect-square border-b-[0.5px] border-border [&:not(:nth-child(6n))]:border-r-[0.5px]";

  return (
    <div className="flex shrink-0 flex-col gap-2 pt-3 pb-3">
      {/* No filters over nothing at all: they would sort an empty set. */}
      {media.length > 0 && (
        <div role="group" aria-label="Show attachments from" className="flex gap-3 px-3">
          {MEDIA_FILTERS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={filter === id}
              onClick={() => {
                setFilter(id);
                setOpenSrc(null);
              }}
              className={cn(
                "text-ui transition-colors",
                filter === id ? "text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {visible.length === 0 && !hasMore ? (
        <p className="px-3 py-2 text-ui text-muted-foreground">
          {media.length > 0 ? "Nothing here." : "No attachments yet."}
        </p>
      ) : (
        // Edge to edge, with the panel's own sides as the outer frame.
        <div className="grid grid-cols-6 border-t-[0.5px] border-border">
          {visible.map((item) => (
            <button
              key={item.src}
              type="button"
              onClick={() => setOpenSrc(item.src)}
              aria-label={item.video ? `Play ${item.name}` : `Open ${item.name}`}
              // A wash laid over the picture rather than a fill behind it,
              // which the picture would cover.
              className={cn(
                cell,
                "relative cursor-default overflow-hidden after:absolute after:inset-0 after:transition-colors hover:after:bg-foreground/10",
              )}
            >
              <CellThumb src={item.src} video={!!item.video} drawn={open} />
            </button>
          ))}
          {/* A cell of the grid rather than a button under it, so it reads
              as where the next pictures will land. */}
          {hasMore && (
            <button
              type="button"
              onClick={() => void loadMore()}
              disabled={loading}
              aria-label={failed ? "Couldn't load more. Try again" : "Load more attachments"}
              className={cn(
                cell,
                "flex items-center justify-center bg-muted/25 px-1 text-center text-ui leading-tight text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground disabled:hover:bg-muted/25",
              )}
            >
              {loading ? <Spinner className="size-4" /> : failed ? "Try again" : "Load more"}
            </button>
          )}
          {Array.from({ length: filler }, (_, i) => (
            <div key={`filler-${i}`} className={cell} />
          ))}
        </div>
      )}
      <ImageLightbox
        images={visible}
        index={at === -1 ? null : at}
        onIndex={(i) => setOpenSrc(visible[i].src)}
        onClose={() => setOpenSrc(null)}
      />
    </div>
  );
}

/// A cell's thumbnail: the picture drawn small into a canvas ([drawThumbnail]),
/// never the file in an `<img>`, which holds a full-size decode per cell —
/// about 20MB for a 2880×1800 screenshot, to fill a cell some 50px across.
///
/// Nothing is drawn while `drawn` is false, and the canvas unmounts then,
/// which is what frees it. A recording's first frame sits under the same play
/// mark the transcript's thumbs carry.
function CellThumb({ src, video, drawn }: { src: string; video: boolean; drawn: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLSpanElement>(null);
  // The picture on the shown canvas, so a resize keeps it up until its
  // replacement lands and a new picture clears it at once.
  const onCanvas = useRef<string | null>(null);
  const [doneSrc, setDoneSrc] = useState<string | null>(null);
  // Sized from the cell it fills, so a wider panel draws a larger thumb
  // rather than stretching a narrower one's. Tracked on the box, whose CSS
  // size is the cell's: setting the canvas's backing size never moves it.
  // Debounced past the first measure, so a resize drag starts one draw per
  // cell rather than one per step of the drag.
  const [px, setPx] = useState<number | null>(null);
  const pxRef = useRef<number | null>(null);
  useEffect(() => {
    const box = boxRef.current;
    if (!drawn || !box) {
      onCanvas.current = null;
      setDoneSrc(null);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          const next = thumbPx(box.getBoundingClientRect().width, window.devicePixelRatio);
          pxRef.current = next;
          setPx((prev) => (prev === next ? prev : next));
        },
        pxRef.current == null ? 0 : 150,
      );
    });
    ro.observe(box);
    return () => {
      clearTimeout(timer);
      ro.disconnect();
    };
  }, [drawn]);
  useEffect(() => {
    const canvas = ref.current;
    if (!drawn || !canvas || px == null) return;
    // A different picture (or a fresh canvas) has nothing worth keeping up:
    // clear to the new size now. The same picture at a new size keeps its old
    // drawing, stretched by CSS, until the replacement is copied over —
    // setting `canvas.width` clears, so the copy and the resize land together.
    if (onCanvas.current !== src) {
      canvas.width = px;
      canvas.height = px;
      onCanvas.current = src;
    }
    const scratch = document.createElement("canvas");
    scratch.width = px;
    scratch.height = px;
    const cancel = new AbortController();
    // A failure stops the pulse too, or a broken file shimmers forever.
    void drawThumbnail(scratch, src, video, cancel.signal).then((ok) => {
      if (cancel.signal.aborted) return;
      if (ok) {
        canvas.width = px;
        canvas.height = px;
        canvas.getContext("2d")?.drawImage(scratch, 0, 0);
      }
      setDoneSrc(src);
    });
    return () => cancel.abort();
  }, [src, video, drawn, px]);
  return (
    <span ref={boxRef} className={cn("relative block size-full", doneSrc !== src && "animate-pulse bg-muted")}>
      {drawn && <canvas ref={ref} className="block size-full" />}
      {video && (
        <span className="absolute inset-0 flex items-center justify-center">
          <span className="flex size-6 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-sm">
            <Play className="size-3 translate-x-px fill-current" />
          </span>
        </span>
      )}
    </span>
  );
}
