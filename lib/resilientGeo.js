/**
 * Resilience helpers for external/self-hosted Geo dependencies:
 * - Timeouts + exponential backoff retries
 * - Per-service Circuit Breaker (CLOSED -> OPEN -> HALF_OPEN)
 * - Redis-backed caching keyed by quantized (lat, lon, radiusKm)
 */

class CircuitBreaker {
  constructor({ name, failureThreshold = 4, resetTimeoutMs = 30000 } = {}) {
    this.name = name || 'geo';
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.state = 'CLOSED';
    this.failureCount = 0;
    this.openedAt = 0;
  }

  canRequest(now = Date.now()) {
    if (this.state === 'CLOSED') return true;
    if (this.state === 'OPEN' && now - this.openedAt >= this.resetTimeoutMs) {
      this.state = 'HALF_OPEN';
      return true;
    }
    return this.state === 'HALF_OPEN';
  }

  recordSuccess() {
    this.failureCount = 0;
    this.state = 'CLOSED';
  }

  recordFailure(now = Date.now()) {
    this.failureCount += 1;
    if (this.failureCount >= this.failureThreshold || this.state === 'HALF_OPEN') {
      this.state = 'OPEN';
      this.openedAt = now;
    }
  }

  async exec(fn) {
    if (!this.canRequest()) {
      const err = new Error(`Circuit breaker OPEN for ${this.name}`);
      err.code = 'CIRCUIT_OPEN';
      throw err;
    }
    try {
      const res = await fn();
      this.recordSuccess();
      return res;
    } catch (err) {
      this.recordFailure();
      throw err;
    }
  }
}

async function fetchWithRetry(url, options = {}, { timeoutMs = 4000, retries = 2, backoffMs = 200 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);
      if (res.ok || res.status < 500) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
    }
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, backoffMs * Math.pow(2, attempt)));
    }
  }
  throw lastErr || new Error('fetchWithRetry failed');
}

function buildUrbanCacheKey(lat, lon, radiusKm, options = {}) {
  const rLat = Number(lat).toFixed(3);
  const rLon = Number(lon).toFixed(3);
  const rKm = Number(radiusKm).toFixed(1);
  const age = Number.isFinite(Number(options.ageYears)) ? Number(options.ageYears).toFixed(0) : '7';
  const minutes = Number.isFinite(Number(options.minutesElapsed)) ? Number(options.minutesElapsed).toFixed(0) : '30';
  const mode = options.transportMode || 'foot';
  return `urban_cache:${rLat}:${rLon}:${rKm}:${age}:${minutes}:${mode}`;
}

async function getOrComputeUrbanCached(redis, { lat, lon, radiusKm, ageYears, minutesElapsed, transportMode, ttlSec = 600 }, computeFn) {
  const key = buildUrbanCacheKey(lat, lon, radiusKm, { ageYears, minutesElapsed, transportMode });
  if (redis) {
    try {
      const hit = await redis.get(key);
      if (hit) {
        return { data: JSON.parse(hit), cached: true };
      }
    } catch {
      // fall through
    }
  }
  const data = await computeFn();
  if (redis && data) {
    try {
      await redis.set(key, JSON.stringify(data), 'EX', ttlSec);
    } catch {
      // ignore cache write failure
    }
  }
  return { data, cached: false };
}

module.exports = {
  CircuitBreaker,
  fetchWithRetry,
  buildUrbanCacheKey,
  getOrComputeUrbanCached
};
