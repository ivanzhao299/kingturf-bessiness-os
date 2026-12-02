type Bucket = { windowStartedAt: number; requests: number };

export type RateLimitDecision =
  | Readonly<{ limited: false }>
  | Readonly<{ limited: true; retryAfterSeconds: number }>;

/**
 * Bounded per-process quota for authenticated contact routes. The caller builds
 * the key exclusively from the already-authenticated tenant and employee IDs.
 */
export class ContactRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private requestsSinceSweep = 0;

  public constructor(
    private readonly limit = 120,
    private readonly windowMs = 60_000,
    private readonly maxBuckets = 10_000,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid rate limit');
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) throw new Error('Invalid rate window');
    if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1)
      throw new Error('Invalid rate limit capacity');
  }

  public consume(key: string): RateLimitDecision {
    const now = this.now();
    if (++this.requestsSinceSweep >= 256) {
      this.requestsSinceSweep = 0;
      for (const [bucketKey, bucket] of this.buckets) {
        if (now >= bucket.windowStartedAt + this.windowMs) this.buckets.delete(bucketKey);
      }
    }

    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxBuckets)
        return { limited: true, retryAfterSeconds: Math.ceil(this.windowMs / 1000) };
      bucket = { windowStartedAt: now, requests: 0 };
      this.buckets.set(key, bucket);
    }

    if (now >= bucket.windowStartedAt + this.windowMs) {
      bucket.windowStartedAt = now;
      bucket.requests = 0;
    }
    if (bucket.requests >= this.limit) {
      return {
        limited: true,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((bucket.windowStartedAt + this.windowMs - now) / 1000),
        ),
      };
    }
    bucket.requests++;
    return { limited: false };
  }
}
