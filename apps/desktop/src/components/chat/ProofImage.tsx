import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { GalleryPicture, useInImageRow, useMessageMedia } from "@/components/chat/ImageGallery";
import ImageLightbox from "@/components/chat/ImageLightbox";
import { useChatSession } from "@/hooks/useChatSession";
import { basename } from "@/lib/format";
import { proofImages, type LoadedProof, type ProofSource } from "@/lib/proofImages";
import { fileSrc, invoke } from "@/lib/transport";
import type { FileBody } from "@/types/events";

type Props = { path: string; alt?: string; fallback?: ReactNode };
type Source = (ProofSource & { width?: never; height?: never }) | LoadedProof;

const visibility = new WeakMap<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

function observeImage(image: HTMLImageElement, report: (visible: boolean) => void) {
  observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries) visibility.get(entry.target)?.(entry.isIntersecting);
  });
  visibility.set(image, report);
  observer.observe(image);
  return () => {
    observer?.unobserve(image);
    visibility.delete(image);
  };
}

/// An image file the agent named in its reply — a screenshot path or a markdown
/// image — drawn where it is named and opened full size on click. Phrasing
/// content, since it sits inside the paragraph that names it.
///
/// `path` is qualified for the session's server. It loads through `fileSrc`
/// first, which serves attachments and recordings alone, then through
/// `read_file`'s `data:` URL, the Files view's own route to any other file.
///
/// Inside a `MessageMedia` it opens the message's viewer, and inside an
/// `ImageGallery` it is one tile of the row.
export default function ProofImage(props: Props) {
  const { sessionId } = useChatSession();
  const key = JSON.stringify([sessionId, props.path]);
  return <ProofPicture key={key} cacheKey={key} {...props} />;
}

function ProofPicture({
  path,
  alt = "",
  fallback = null,
  cacheKey,
}: Props & { cacheKey: string }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<Source | "loading" | null>(() => {
    return proofImages.peek(cacheKey) ?? { src: fileSrc(path), fromFile: false };
  });
  const picture = source === "loading" ? null : source;
  const ready = picture?.width !== undefined ? picture : undefined;
  const loaded = useRef<LoadedProof | undefined>(ready);
  const replacement = useRef<HTMLImageElement | null>(null);
  const visible = useRef<boolean | undefined>(undefined);
  const mounted = useRef(false);
  const src = picture?.src;

  const slot = useMessageMedia(src ? { src, name: basename(path) } : null);
  const inRow = useInImageRow();
  const imageRef = useCallback((image: HTMLImageElement | null) => {
    if (image) return observeImage(image, (seen) => {
      visible.current = seen;
    });
  }, []);

  useLayoutEffect(() => {
    mounted.current = true;
    if (loaded.current) proofImages.take(cacheKey, loaded.current);
    return () => {
      mounted.current = false;
      if (loaded.current && visible.current !== false) proofImages.keep(cacheKey, loaded.current);
    };
  }, [cacheKey]);

  useLayoutEffect(() => {
    if (!ready) return;
    loaded.current = ready;
    const pending = replacement.current;
    if (pending?.src === ready.src) {
      pending.removeAttribute("src");
      replacement.current = null;
    }
  }, [ready]);

  const readFile = useCallback(() => proofImages.read(cacheKey, async () => {
    const body = await invoke<FileBody>("read_file", { path });
    return body.kind === "image" ? body.dataUrl : null;
  }), [cacheKey, path]);

  useEffect(() => {
    const previous = loaded.current;
    if (!previous?.fromFile) return;
    let active = true;
    // Screenshots can be rewritten at the same path. Swap only after decoding the new one.
    void readFile().then(async (url) => {
      if (!active || !url || url === previous.src) return;
      const image = new Image();
      replacement.current = image;
      image.src = url;
      try {
        await image.decode();
      } catch {
        image.removeAttribute("src");
        if (replacement.current === image) replacement.current = null;
        return;
      }
      if (!active) return;
      const next = { src: url, fromFile: true, width: image.naturalWidth, height: image.naturalHeight };
      setSource((current) => current && current !== "loading" && current.src === previous.src ? next : current);
    }).catch(() => {});
    return () => {
      active = false;
      replacement.current?.removeAttribute("src");
      replacement.current = null;
    };
  }, [readFile]);

  if (source === null) return <>{fallback}</>;
  if (!picture) return null;

  const { src: imageSrc, fromFile } = picture;
  const onLoad = (image: HTMLImageElement) => {
    loaded.current = { src: imageSrc, fromFile, width: image.naturalWidth, height: image.naturalHeight };
  };
  const onError = () => {
    loaded.current = undefined;
    if (fromFile) {
      setSource(null);
      return;
    }
    setSource("loading");
    void readFile().then(
      (url) => { if (mounted.current) setSource(url ? { src: url, fromFile: true } : null); },
      () => { if (mounted.current) setSource(null); },
    );
  };

  if (slot && inRow) {
    return (
      <GalleryPicture
        src={imageSrc}
        alt={alt}
        slot={slot}
        warm={!!ready}
        imageRef={imageRef}
        onLoad={onLoad}
        onError={onError}
      />
    );
  }

  return (
    <>
      {/* A button so focus has somewhere to come back to when the viewer closes. */}
      <button
        ref={slot?.ref}
        type="button"
        onClick={(e) => (slot ? slot.open(e.currentTarget) : setOpen(true))}
        className="mt-1.5 block w-fit max-w-full cursor-zoom-in overflow-hidden rounded-xl border border-border"
      >
        <img
          ref={imageRef}
          src={imageSrc}
          alt={alt}
          loading={ready ? "eager" : "lazy"}
          decoding={ready ? "sync" : "async"}
          onLoad={(event) => onLoad(event.currentTarget)}
          onError={onError}
          className="block max-h-72 max-w-full"
        />
      </button>
      {/* Outside the button, since a click in the portal bubbles to it. */}
      {!slot && (
        <ImageLightbox
          images={[{ src: imageSrc, name: basename(path) }]}
          index={open ? 0 : null}
          onIndex={() => {}}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
