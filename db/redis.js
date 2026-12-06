/**
 * Redis manager for pub/sub, caching, rate limiting, and future job queues.
 * Uses ioredis when REDIS_URL is configured; provides an explicit in-memory fallback
 * only for local dev/test runs when REDIS_URL is omitted.
 */

const Redis = require('ioredis');

class InMemoryRedis {
  constructor(prefix = 'nidaa') {
    this.prefix = prefix;
    this.kv = new Map();
    this.counters = new Map();
    this.listeners = new Map();
    this.streams = new Map();
    this.mode = 'memory-fallback';
  }

  _k(key) {
    return `${this.prefix}:${key}`;
  }

  async ping() {
    return 'PONG';
  }

  async get(key) {
    const entry = this.kv.get(this._k(key));
    if (!entry) return null;
    if (entry.expiresAt && Date.now() > entry.expiresAt) {
      this.kv.delete(this._k(key));
      return null;
    }
    return entry.value;
  }

  async set(key, value, exMode, ttlSec) {
    const expiresAt = exMode === 'EX' && ttlSec ? Date.now() + ttlSec * 1000 : null;
    this.kv.set(this._k(key), { value: String(value), expiresAt });
    return 'OK';
  }

  async del(key) {
    this.kv.delete(this._k(key));
    this.counters.delete(this._k(key));
    return 1;
  }

  async incrementRateWindow(key, windowSec) {
    const full = this._k(key);
    const now = Date.now();
    const cur = this.counters.get(full);
    if (!cur || now > cur.resetAt) {
      const next = { count: 1, resetAt: now + windowSec * 1000 };
      this.counters.set(full, next);
      return { count: 1, ttlSec: windowSec };
    }
    cur.count += 1;
    return { count: cur.count, ttlSec: Math.max(1, Math.ceil((cur.resetAt - now) / 1000)) };
  }

  async publish(channel, payload) {
    const handlers = this.listeners.get(this._k(channel)) || [];
    const msg = typeof payload === 'string' ? payload : JSON.stringify(payload);
    for (const h of handlers) {
      try {
        h(msg);
      } catch {
        // ignore subscriber errors
      }
    }
    return handlers.length;
  }

  async subscribe(channel, handler) {
    const full = this._k(channel);
    const list = this.listeners.get(full) || [];
    list.push(handler);
    this.listeners.set(full, list);
  }

  async appendStreamEvent(streamKey, payload, maxLen = 500) {
    const full = this._k(streamKey);
    const list = this.streams.get(full) || [];
    const seq = list.length + 1;
    const id = `${Date.now()}-${seq}`;
    const entry = { id, payload: typeof payload === 'string' ? payload : JSON.stringify(payload) };
    list.push(entry);
    if (list.length > maxLen) list.shift();
    this.streams.set(full, list);
    return id;
  }

  async readStreamSince(streamKey, lastId) {
    const full = this._k(streamKey);
    const list = this.streams.get(full) || [];
    if (!lastId) return [];
    const idx = list.findIndex((e) => e.id === lastId);
    if (idx === -1) return list;
    return list.slice(idx + 1);
  }

  async close() {
    this.kv.clear();
    this.counters.clear();
    this.listeners.clear();
    this.streams.clear();
  }
}

class RealRedisClient {
  constructor(redisUrl, prefix = 'nidaa') {
    this.prefix = prefix;
    this.mode = 'redis';
    this.client = new Redis(redisUrl, { maxRetriesPerRequest: 3, lazyConnect: true });
    this.subClient = new Redis(redisUrl, { maxRetriesPerRequest: 3, lazyConnect: true });
    this.handlers = new Map();
    this.subClient.on('message', (chan, msg) => {
      const list = this.handlers.get(chan) || [];
      for (const fn of list) {
        try {
          fn(msg);
        } catch {
          // ignore subscriber errors
        }
      }
    });
  }

  _k(key) {
    return `${this.prefix}:${key}`;
  }

  async connect() {
    await Promise.all([this.client.connect(), this.subClient.connect()]);
  }

  async ping() {
    return this.client.ping();
  }

  async get(key) {
    return this.client.get(this._k(key));
  }

  async set(key, value, exMode, ttlSec) {
    if (exMode === 'EX' && ttlSec) {
      return this.client.set(this._k(key), String(value), 'EX', ttlSec);
    }
    return this.client.set(this._k(key), String(value));
  }

  async del(key) {
    return this.client.del(this._k(key));
  }

  async incrementRateWindow(key, windowSec) {
    const full = this._k(key);
    const count = await this.client.incr(full);
    if (count === 1) {
      await this.client.expire(full, windowSec);
    }
    const ttl = await this.client.ttl(full);
    return { count, ttlSec: ttl > 0 ? ttl : windowSec };
  }

  async publish(channel, payload) {
    const msg = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return this.client.publish(this._k(channel), msg);
  }

  async subscribe(channel, handler) {
    const full = this._k(channel);
    if (!this.handlers.has(full)) {
      this.handlers.set(full, []);
      await this.subClient.subscribe(full);
    }
    this.handlers.get(full).push(handler);
  }

  async appendStreamEvent(streamKey, payload, maxLen = 500) {
    const full = this._k(streamKey);
    const msg = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return this.client.xadd(full, 'MAXLEN', '~', maxLen, '*', 'data', msg);
  }

  async readStreamSince(streamKey, lastId) {
    if (!lastId) return [];
    const full = this._k(streamKey);
    // '(' prefix in Redis XRANGE means strictly exclusive after lastId
    const rows = await this.client.xrange(full, `(${lastId}`, '+');
    return rows.map(([id, fields]) => ({ id, payload: fields[1] }));
  }

  async close() {
    await Promise.all([this.client.quit(), this.subClient.quit()]);
  }
}

async function createRedisClient(redisUrl, prefix = 'nidaa') {
  if (!redisUrl) {
    return new InMemoryRedis(prefix);
  }
  const client = new RealRedisClient(redisUrl, prefix);
  await client.connect();
  return client;
}

module.exports = {
  createRedisClient,
  InMemoryRedis,
  RealRedisClient
};
