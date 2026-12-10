const RETENTION_MS = 2 * 60 * 1000;
const RETENTION_BYTES = 64 * 1024 * 1024;
const RETENTION_COUNT = 128;

export type ProofSource = { src: string; fromFile: boolean };
export type LoadedProof = ProofSource & { width: number; height: number };

type Retained = {
  picture: LoadedProof;
  bytes: number;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
  release: () => void;
};

/// Keeps decoded proof images warm while their transcripts are away.
export class ProofImages {
  private readonly idle = new Map<string, Retained>();
  private readonly reads = new Map<string, Promise<string | null>>();
  private bytes = 0;

  constructor(
    private readonly pin: (src: string) => () => void,
    private readonly budget = RETENTION_BYTES,
    private readonly lifetime = RETENTION_MS,
  ) {}

  /// Reads without taking ownership so an abandoned React render changes nothing.
  peek(key: string): LoadedProof | undefined {
    const entry = this.idle.get(key);
    if (entry && entry.expires > Date.now()) return entry.picture;
  }

  /// Releases the idle pin once the mounted image has taken over the URL.
  take(key: string, picture: LoadedProof): void {
    const entry = this.idle.get(key);
    if (entry?.picture === picture) this.drop(key, entry);
  }

  /// Retains a fully loaded image that was visible when its row unmounted.
  keep(key: string, picture: LoadedProof): void {
    const bytes = picture.width * picture.height * 4 + (picture.fromFile ? picture.src.length * 2 : 0);
    const previous = this.idle.get(key);
    if (previous) this.drop(key, previous);
    if (bytes > this.budget) return;

    this.idle.set(key, {
      picture,
      bytes,
      expires: Date.now() + this.lifetime,
      timer: setTimeout(() => {
        const entry = this.idle.get(key);
        if (entry) this.drop(key, entry);
      }, this.lifetime),
      release: this.pin(picture.src),
    });
    this.bytes += bytes;
    for (const [oldKey, entry] of this.idle) {
      if (this.bytes <= this.budget && this.idle.size <= RETENTION_COUNT) break;
      this.drop(oldKey, entry);
    }
  }

  /// Coalesces concurrent readers without retaining completed or failed requests.
  async read(key: string, load: () => Promise<string | null>): Promise<string | null> {
    const pending = this.reads.get(key);
    if (pending) return pending;
    const request = load();
    this.reads.set(key, request);
    try {
      return await request;
    } finally {
      this.reads.delete(key);
    }
  }

  private drop(key: string, entry: Retained) {
    this.idle.delete(key);
    this.bytes -= entry.bytes;
    clearTimeout(entry.timer);
    entry.release();
  }
}

/// Keep the webview's image resource alive without retaining a transcript DOM node.
export const proofImages = new ProofImages((src) => {
  const image = new Image();
  image.src = src;
  return () => image.removeAttribute("src");
});
