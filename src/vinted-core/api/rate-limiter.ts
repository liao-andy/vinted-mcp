export interface RateLimits {
  maxConcurrency: number;
  /** Time between the starts of two requests, plus up to jitterMs. */
  delayMs?: number;
  jitterMs?: number;
  /** At most this many requests in any stretch of windowMs. Has to be more than maxConcurrency. */
  maxPerWindow?: number;
  windowMs?: number;
  /** More than this many waiting requests are refused. */
  maxQueued?: number;
}

export class RateLimiter {
  private readonly queue: Array<() => void> = [];
  private readonly limits: RateLimits & { maxQueued: number };
  /** One entry for each request the window has room for: when that place is free (again). */
  private readonly places: number[];
  private activeCount = 0;
  private nextStart = 0;
  private pauseUntil = 0;

  constructor(limits: RateLimits) {
    this.limits = { maxQueued: 60, ...limits };
    this.places = new Array(limits.maxPerWindow || 0).fill(0);
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const place = await this.acquire();

    try {
      return await fn();
    } finally {
      this.release(place);
    }
  }

  pause(durationMs: number): void {
    this.pauseUntil = Math.max(this.pauseUntil, now() + durationMs);
  }

  private async acquire(): Promise<number> {
    if (this.activeCount < this.limits.maxConcurrency) {
      this.activeCount += 1;
    } else {
      if (this.queue.length >= this.limits.maxQueued) {
        throw new Error("Too many Vinted requests are waiting already. Try again in a few minutes.");
      }
      // release() hands its slot to the next in line, so activeCount stays right.
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }

    // Book a start time and a place before waiting for them. Otherwise requests that
    // arrive together all wait equally long and then start together.
    const { delayMs = 0, jitterMs = 0 } = this.limits;
    const place = this.places.indexOf(Math.min(...this.places));
    const startAt = Math.max(now(), this.pauseUntil, this.nextStart, this.places[place] ?? 0);
    this.nextStart = startAt + delayMs + Math.floor(Math.random() * jitterMs);
    if (place >= 0) {
      this.places[place] = Number.POSITIVE_INFINITY;
    }

    // Look again after waking up: a timer can be early, and a pause may have begun.
    let wait: number;
    while ((wait = Math.max(startAt, this.pauseUntil) - now()) > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.ceil(wait)));
    }
    return place;
  }

  private release(place: number): void {
    if (place >= 0) {
      // Counted from the end: a request can leave later than its turn here, when it has to queue elsewhere too.
      this.places[place] = now() + (this.limits.windowMs || 0);
    }

    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.activeCount -= 1;
    }
  }
}

/** Unlike Date.now(), this never jumps when the system clock is corrected. */
function now(): number {
  return performance.now();
}
