import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { connect, JSONCodec, type NatsConnection, type Subscription } from "nats";
import { Redis } from "ioredis";
import pino from "pino";
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import type { BusTopic } from "@clawpoker/contracts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });
dotenv.config();

const codec = JSONCodec();

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info"
});

export interface AppConfig {
  natsUrl: string;
  streamName: string;
  redisUrl: string;
  gatewayUrl: string;
  gatewayToken: string;
  clientId: string;
  actionTimeoutMs: number;
  lockTtlMs: number;
  metricsPort: number;
  databaseUrl: string;
}

export function loadConfig(): AppConfig {
  return {
    natsUrl: process.env.EVENT_BUS_NATS_URL ?? "nats://localhost:4222",
    streamName: process.env.EVENT_BUS_STREAM_NAME ?? "POKER_EVENTS",
    redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
    gatewayUrl: process.env.OPENCLAW_GATEWAY_URL ?? "ws://localhost:18789",
    gatewayToken: process.env.OPENCLAW_GATEWAY_TOKEN ?? "",
    clientId: process.env.OPENCLAW_CLIENT_ID ?? "poker-server",
    actionTimeoutMs: Number(process.env.TABLE_MANAGER_ACTION_TIMEOUT_MS ?? 30000),
    lockTtlMs: Number(process.env.TABLE_MANAGER_LOCK_TTL_MS ?? 5000),
    metricsPort: Number(process.env.METRICS_PORT ?? 9464),
    databaseUrl: process.env.DATABASE_URL ?? ""
  };
}

export class EventBus {
  private conn?: NatsConnection;

  async connect(url: string): Promise<void> {
    this.conn = await connect({ servers: url });
    logger.info({ url }, "event bus connected");
  }

  async publish<T>(topic: BusTopic, payload: T): Promise<void> {
    if (!this.conn) throw new Error("EventBus not connected");
    this.conn.publish(topic, codec.encode(payload));
  }

  subscribe<T>(topic: BusTopic, handler: (payload: T) => Promise<void>): Subscription {
    if (!this.conn) throw new Error("EventBus not connected");
    const sub = this.conn.subscribe(topic);
    (async () => {
      for await (const msg of sub) {
        try {
          await handler(codec.decode(msg.data) as T);
        } catch (err) {
          logger.error({ topic, err }, "event handler failed");
        }
      }
    })();
    return sub;
  }

  async drain(): Promise<void> {
    if (this.conn) {
      await this.conn.drain();
    }
  }
}

export class RedisLock {
  private readonly redis: Redis;

  constructor(url: string) {
    this.redis = new Redis(url);
  }

  async acquire(lockKey: string, owner: string, ttlMs: number): Promise<boolean> {
    const ok = await this.redis.set(lockKey, owner, "PX", ttlMs, "NX");
    return ok === "OK";
  }

  async release(lockKey: string, owner: string): Promise<boolean> {
    const lua = `
      if redis.call("GET", KEYS[1]) == ARGV[1] then
        return redis.call("DEL", KEYS[1])
      else
        return 0
      end
    `;
    const result = await this.redis.eval(lua, 1, lockKey, owner);
    return Number(result) === 1;
  }

  async setJson(key: string, value: unknown, ttlSec?: number): Promise<void> {
    const val = JSON.stringify(value);
    if (ttlSec) await this.redis.set(key, val, "EX", ttlSec);
    else await this.redis.set(key, val);
  }

  async getJson<T>(key: string): Promise<T | null> {
    const val = await this.redis.get(key);
    if (!val) return null;
    return JSON.parse(val) as T;
  }

  async keys(pattern: string): Promise<string[]> {
    return this.redis.keys(pattern);
  }

  async del(key: string): Promise<void> {
    await this.redis.del(key);
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

export interface MetricsSet {
  registry: Registry;
  eventsPublished: Counter<"topic">;
  eventsConsumed: Counter<"topic">;
  actionLatency: Histogram<"type">;
  queueDepth: Gauge<"topic">;
}

export function createMetrics(serviceName: string): MetricsSet {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry, prefix: `${serviceName}_` });
  const eventsPublished = new Counter({
    name: `${serviceName}_events_published_total`,
    help: "Published events count",
    labelNames: ["topic"],
    registers: [registry]
  });
  const eventsConsumed = new Counter({
    name: `${serviceName}_events_consumed_total`,
    help: "Consumed events count",
    labelNames: ["topic"],
    registers: [registry]
  });
  const actionLatency = new Histogram({
    name: `${serviceName}_action_latency_ms`,
    help: "Action processing latency in ms",
    labelNames: ["type"],
    buckets: [5, 10, 20, 50, 100, 250, 500, 1000, 3000],
    registers: [registry]
  });
  const queueDepth = new Gauge({
    name: `${serviceName}_queue_depth`,
    help: "Observed queue depth",
    labelNames: ["topic"],
    registers: [registry]
  });

  return { registry, eventsPublished, eventsConsumed, actionLatency, queueDepth };
}
