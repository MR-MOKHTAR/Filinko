/** Shares one speed between everything sent under the same key. 0 = no limit. */
export class SpeedLimit {
  /** key → when the bytes granted so far will have been used up */
  private readonly busyUntil = new Map<number, number>();

  constructor(private readonly bytesPerSec: number) {}

  /** Waits until `bytes` more may be sent. Callers under one key get their turns in order. */
  async take(key: number, bytes: number): Promise<void> {
    if (!this.bytesPerSec) return;
    const time = performance.now();
    const turn = Math.max(time, this.busyUntil.get(key) ?? 0);
    this.busyUntil.set(key, turn + (bytes / this.bytesPerSec) * 1000);
    if (this.busyUntil.size > 1000) {
      for (const [other, until] of this.busyUntil) if (until < time) this.busyUntil.delete(other);
    }
    if (turn - time >= 1) await Bun.sleep(turn - time);
  }
}

/** Counts open connections per key. 0 = no limit. */
export class ConnectionLimit {
  private readonly open = new Map<string, number>();

  constructor(private readonly max: number) {}

  enter(key: string): boolean {
    const count = this.open.get(key) ?? 0;
    if (this.max && count >= this.max) return false;
    this.open.set(key, count + 1);
    return true;
  }

  leave(key: string): void {
    const count = (this.open.get(key) ?? 1) - 1;
    if (count > 0) this.open.set(key, count);
    else this.open.delete(key);
  }
}

/** Blocks a key for a while after too many wrong guesses. */
export class GuessLimit {
  private readonly wrong = new Map<string, { count: number; until: number }>();

  constructor(
    private readonly max = 10,
    private readonly windowMs = 10 * 60_000,
  ) {}

  blocked(key: string): boolean {
    const entry = this.wrong.get(key);
    return entry !== undefined && entry.until > Date.now() && entry.count >= this.max;
  }

  miss(key: string): void {
    const time = Date.now();
    const entry = this.wrong.get(key);
    if (entry && entry.until > time) entry.count++;
    else this.wrong.set(key, { count: 1, until: time + this.windowMs });
    if (this.wrong.size > 5000) {
      for (const [other, { until }] of this.wrong) if (until <= time) this.wrong.delete(other);
    }
  }
}
