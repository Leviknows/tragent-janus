import { JanusServiceError, type Venue } from '@tragent-janus/protocol';

export interface RateLimitConfig {
  capacity?: number;
  /** Tokens per second. A zero refill rate disables replenishment. */
  refillRate?: number;
}

export type RateLimits = Partial<Record<Venue, RateLimitConfig>>;

function createBucket({ capacity = 15, refillRate = 8 }: RateLimitConfig = {}) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || !Number.isFinite(refillRate) || refillRate < 0) {
    throw new JanusServiceError('INVALID_PARAMS', 'Invalid token bucket configuration', 400);
  }
  return { capacity, refillRate, tokens: capacity, updatedAt: 0, cooldownUntil: 0 };
}

function rateLimited(venue: Venue, retryAfterMs: number): JanusServiceError {
  const details = Number.isFinite(retryAfterMs) ? { retryAfterMs } : undefined;
  return new JanusServiceError('RATE_LIMITED', `${venue} rate limit exceeded`, 429, details);
}

export class VenueRateLimiter {
  private readonly buckets: Record<Venue, ReturnType<typeof createBucket>>;

  constructor(limits: RateLimits = {}, private readonly now: () => number = Date.now) {
    this.buckets = { binance: createBucket(limits.binance), okx: createBucket(limits.okx) };
  }

  acquire(venue: Venue, background = false): void {
    const bucket = this.buckets[venue];
    const now = Math.max(this.now(), bucket.updatedAt);
    if (now < bucket.cooldownUntil) throw rateLimited(venue, bucket.cooldownUntil - now);
    const refill = (now - bucket.updatedAt) * bucket.refillRate / 1000;
    bucket.tokens = Math.min(bucket.capacity, bucket.tokens + refill);
    bucket.updatedAt = now;
    const reserve = background && bucket.capacity >= 6 ? 4 : 0;
    const needed = 1 + reserve;
    if (bucket.tokens < needed) {
      throw rateLimited(venue, Math.ceil((needed - bucket.tokens) * 1000 / bucket.refillRate));
    }
    bucket.tokens--;
  }

  onRateLimit(venue: Venue, retryAfter: string | null): never {
    const bucket = this.buckets[venue];
    const now = this.now();
    const header = retryAfter?.trim() ?? '';
    const until = /^\d+(\.\d+)?$/.test(header)
      ? now + Math.ceil(Number(header) * 1000)
      : Date.parse(header);
    // Apply a short backoff even when the server omitted a usable Retry-After.
    bucket.cooldownUntil = Math.max(bucket.cooldownUntil, Number.isFinite(until) ? until : now + 1000);
    throw rateLimited(venue, Math.max(0, bucket.cooldownUntil - now));
  }
}
