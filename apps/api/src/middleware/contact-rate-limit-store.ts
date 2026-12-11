import type { FastifyRateLimitStore } from '@fastify/rate-limit';
import type { RouteOptions } from 'fastify';

type Bucket = { count: number; expiresAt: number };
type IncrementCallback = (
  error: Error | null,
  result?: Readonly<{ current: number; ttl: number }>,
) => void;

/** Shared backing store for short-lived Fastify route-group instances. */
export class ContactRateLimitStore implements FastifyRateLimitStore {
  private static readonly buckets = new Map<string, Bucket>();
  private static incrementsSinceSweep = 0;

  public incr(key: string, callback: IncrementCallback, timeWindow: number, max: number): void {
    const now = Date.now();
    if (++ContactRateLimitStore.incrementsSinceSweep >= 256) {
      ContactRateLimitStore.incrementsSinceSweep = 0;
      for (const [bucketKey, bucket] of ContactRateLimitStore.buckets) {
        if (now >= bucket.expiresAt) ContactRateLimitStore.buckets.delete(bucketKey);
      }
    }

    let bucket = ContactRateLimitStore.buckets.get(key);
    if (!bucket) {
      if (ContactRateLimitStore.buckets.size >= 10_000) {
        callback(null, { current: max + 1, ttl: timeWindow });
        return;
      }
      bucket = { count: 0, expiresAt: now + timeWindow };
      ContactRateLimitStore.buckets.set(key, bucket);
    }

    if (now >= bucket.expiresAt) {
      bucket.count = 0;
      bucket.expiresAt = now + timeWindow;
    }
    bucket.count++;
    callback(null, { current: bucket.count, ttl: Math.max(1, bucket.expiresAt - now) });
  }

  public child(
    routeOptions: RouteOptions & { path: string; prefix: string },
  ): FastifyRateLimitStore;
  public child(): FastifyRateLimitStore {
    return new ContactRateLimitStore();
  }
}
