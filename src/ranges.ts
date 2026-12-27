export type ByteRange = { start: number; end: number }; // end is exclusive

/**
 * Parses a Range header for a file of `size` bytes.
 * Returns null when the whole file should be sent, "invalid" when a 416 is due.
 */
export function parseRange(header: string | null, size: number): ByteRange | null | "invalid" {
  if (!header) return null;
  // Several ranges in one request are legal to ignore; the full file is sent instead.
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, first, last] = match;
  if (!first && !last) return null;
  if (!first) {
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size };
  }
  const start = Number(first);
  if (start >= size) return "invalid";
  const end = last ? Math.min(Number(last) + 1, size) : size;
  return end > start ? { start, end } : null;
}

/** Adds a range to a sorted, non-overlapping list. */
export function addRange(ranges: ByteRange[], added: ByteRange): ByteRange[] {
  if (added.end <= added.start) return ranges;
  const result: ByteRange[] = [];
  let { start, end } = added;
  for (const range of ranges) {
    if (range.end < start || range.start > end) result.push(range);
    else {
      start = Math.min(start, range.start);
      end = Math.max(end, range.end);
    }
  }
  result.push({ start, end });
  return result.sort((a, b) => a.start - b.start);
}

interface Progress {
  ranges: ByteRange[];
  touched: number;
}

/**
 * Decides when one person has really received a whole file. Browsers resume broken downloads and
 * download managers fetch pieces in parallel, so the pieces each client got are joined together.
 */
export class DownloadTracker {
  private readonly clients = new Map<string, Progress>();

  constructor(
    private readonly maxAgeMs = 24 * 3600_000,
    private readonly maxClients = 5000,
  ) {}

  /** Returns true once, at the moment this client has every byte. */
  add(key: string, range: ByteRange, size: number): boolean {
    const progress = this.clients.get(key) ?? { ranges: [], touched: 0 };
    progress.ranges = addRange(progress.ranges, range);
    progress.touched = Date.now();
    this.clients.delete(key); // re-insert so the map stays ordered by last use
    const [only] = progress.ranges;
    if (size === 0 || (progress.ranges.length === 1 && only!.start === 0 && only!.end >= size)) return true;
    this.clients.set(key, progress);
    this.prune();
    return false;
  }

  private prune(): void {
    const oldest = Date.now() - this.maxAgeMs;
    for (const [key, progress] of this.clients) {
      if (progress.touched >= oldest && this.clients.size <= this.maxClients) return;
      this.clients.delete(key);
    }
  }
}
