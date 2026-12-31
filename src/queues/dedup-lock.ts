import type { InboundMessage } from "../contracts/messages.js";
import { getInboundDedupCandidates } from "../utils/dedup.js";
import { DEFAULT_DEDUP_PREFIX, DEFAULT_DEDUP_TTL_SECONDS, type IRedisClient } from "./types.js";

export interface RedisDeduplicatorOptions {
  readonly client: IRedisClient;
  readonly prefix?: string;
  readonly ttlSeconds?: number;
  readonly clockSkewSeconds?: number;
}

/**
 * The first candidate owns the marker, while the rest are read-only skew checks.
 */
export const ATOMIC_DEDUP_LUA_SCRIPT = `
for _, key in ipairs(KEYS) do
  if redis.call('EXISTS', key) == 1 then
    return 0
  end
end
redis.call('SET', KEYS[1], '1', 'EX', ARGV[1])
return 1
`.trim();

export const ATOMIC_INBOUND_PUBLISH_LUA_SCRIPT = `
for index = 2, #KEYS do
  if redis.call('EXISTS', KEYS[index]) == 1 then
    return 0
  end
end
local marker = KEYS[2]
if not redis.acl_check_cmd('DEL', marker) then
  return redis.error_reply('Inbound publication requires permission to remove the deduplication marker')
end
redis.call('SET', marker, '1', 'EX', ARGV[1])
local pushed = redis.pcall('LPUSH', KEYS[1], ARGV[2])
if type(pushed) == 'table' and pushed.err then
  redis.call('DEL', marker)
  return pushed
end
return 1
`.trim();

/**
 * Distributed deduplication filter using atomic Redis Lua scripts with fallback to SET NX EX.
 *
 * INVARIANT: Publication uses Lua so a rejected queue write cannot leave a marker behind.
 */
export class RedisDeduplicator {
  private readonly client: IRedisClient;
  private readonly prefix: string;
  private readonly ttlSeconds: number;
  private readonly clockSkewSeconds: number;

  constructor(options: RedisDeduplicatorOptions) {
    this.client = options.client;
    this.prefix = options.prefix ?? DEFAULT_DEDUP_PREFIX;
    this.ttlSeconds = options.ttlSeconds ?? DEFAULT_DEDUP_TTL_SECONDS;
    this.clockSkewSeconds = options.clockSkewSeconds ?? 5;
  }

  /**
   * Attempts to acquire an atomic deduplication lock for an inbound message.
   *
   * @returns true if the message is novel and the lock was acquired;
   *          false if the message is a duplicate within the clock-skew / TTL window.
   */
  async acquireLock(msg: InboundMessage): Promise<boolean> {
    const { primary, candidates } = getInboundDedupCandidates(msg, this.clockSkewSeconds);
    const candidateKeys = candidates.map((candidate) => `${this.prefix}${candidate}`);

    if (typeof this.client.eval === "function") {
      const result = await this.client.eval(ATOMIC_DEDUP_LUA_SCRIPT, {
        keys: candidateKeys,
        arguments: [String(this.ttlSeconds)],
      });
      return Number(result) === 1;
    }

    // Fallback if Redis client does not support EVAL (e.g. basic mock)
    if (typeof this.client.mGet === "function") {
      const values = await this.client.mGet(candidateKeys);
      if (values.some((val) => val !== null)) {
        return false;
      }
    } else {
      const results = await Promise.all(candidateKeys.map((key) => this.client.get(key)));
      if (results.some((val) => val !== null)) {
        return false;
      }
    }

    const acquired = await this.client.set(`${this.prefix}${primary}`, "1", {
      NX: true,
      EX: this.ttlSeconds,
    });
    return acquired === "OK";
  }

  async publishToInbox(msg: InboundMessage, inboxQueueKey: string): Promise<boolean> {
    if (typeof this.client.eval !== "function") {
      throw new Error("Inbound publication requires Redis EVAL");
    }

    const { candidates } = getInboundDedupCandidates(msg, this.clockSkewSeconds);
    const result = await this.client.eval(ATOMIC_INBOUND_PUBLISH_LUA_SCRIPT, {
      keys: [inboxQueueKey, ...candidates.map((candidate) => `${this.prefix}${candidate}`)],
      arguments: [String(this.ttlSeconds), JSON.stringify(msg)],
    });
    if (result !== 0 && result !== 1) {
      throw new Error("Unexpected Redis inbound publication result");
    }
    return result === 1;
  }

  /**
   * Releases the marker for the original event or deletes an explicitly supplied key suffix.
   */
  async releaseLock(hashOrMsg: string | InboundMessage): Promise<void> {
    const key =
      typeof hashOrMsg === "string"
        ? hashOrMsg
        : getInboundDedupCandidates(hashOrMsg, this.clockSkewSeconds).primary;
    await this.client.del(`${this.prefix}${key}`);
  }
}
