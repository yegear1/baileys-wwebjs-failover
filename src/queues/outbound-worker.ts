import type { OutboundMessage, StickerAudio } from "../contracts/messages.js";
import type { FailoverOrchestrator } from "../fsm/orchestrator.js";
import type { FailoverState } from "../fsm/types.js";
import { isNonRetryableRecipientError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import {
  DEFAULT_BLPOP_TIMEOUT_SECONDS,
  DEFAULT_DLQ_QUEUE,
  DEFAULT_LOW_PRIORITY_OUTBOUND_QUEUE,
  DEFAULT_MAX_SEND_RETRIES,
  DEFAULT_NOTIFICATIONS_QUEUE,
  DEFAULT_OUTBOUND_QUEUE,
  type IRedisClient,
  type NativeSendPayload,
  type NormalizedOutboundRequest,
  type OutboundDelayConfig,
  type OutboundPriority,
  type OutboundQueuePayload,
  OutboundQueuePayloadSchema,
  type OutboundWorkerMetrics,
} from "./types.js";

export interface RedisOutboundWorkerOptions {
  readonly client: IRedisClient;
  readonly orchestrator: FailoverOrchestrator;
  readonly outboundQueueKey?: string | undefined;
  readonly notificationsQueueKey?: string | undefined;
  readonly lowPriorityOutboundQueueKey?: string | undefined;
  readonly dlqQueueKey?: string | undefined;
  readonly maxSendRetries?: number | undefined;
  readonly blpopTimeoutSeconds?: number | undefined;
  readonly pauseCheckIntervalMs?: number | undefined;
  readonly delayConfig?: Partial<OutboundDelayConfig> | undefined;
  readonly enableTypingPresence?: boolean | undefined;
}

/**
 * States during which outbound dispatch must be paused and left in Redis buffer.
 */
const TRANSITION_STATES: ReadonlySet<FailoverState> = new Set([
  "FENCING",
  "COLD_START_STANDBY",
  "RECOVERY_SWAP",
]);

function isNativeSendPayload(payload: OutboundQueuePayload): payload is NativeSendPayload {
  return "type" in payload && typeof (payload as { type?: unknown }).type === "string";
}

/**
 * Infers outbound message media type and default MIME type from MIME, URL, and document flag.
 *
 * INVARIANT: Prevents forced type="image" for audio/video payloads, which causes
 * Baileys socket failures or misrouted media packets (k-014).
 */
export function inferMediaType(
  rawMime: string | null,
  url: string | null,
  sendAsDocument: boolean,
): {
  type: "document" | "video" | "audio" | "image";
  mimeType: string;
} {
  if (sendAsDocument) {
    return {
      type: "document",
      mimeType: rawMime ?? "application/octet-stream",
    };
  }

  const normalizedMime = rawMime?.toLowerCase().trim();
  if (normalizedMime) {
    if (normalizedMime.startsWith("video/")) {
      return { type: "video", mimeType: rawMime ?? "video/mp4" };
    }
    if (normalizedMime.startsWith("audio/")) {
      return { type: "audio", mimeType: rawMime ?? "audio/ogg" };
    }
    if (normalizedMime.startsWith("image/")) {
      return { type: "image", mimeType: rawMime ?? "image/jpeg" };
    }
  }

  if (url) {
    const cleanUrl = url.split("?")[0]?.toLowerCase() ?? "";
    if (/\.(mp4|m4v|mov|mkv|webm|avi)$/.test(cleanUrl)) {
      return { type: "video", mimeType: rawMime ?? "video/mp4" };
    }
    if (/\.(mp3|ogg|opus|wav|m4a|aac|flac)$/.test(cleanUrl)) {
      return { type: "audio", mimeType: rawMime ?? "audio/ogg" };
    }
    if (/\.(jpe?g|png|gif|webp|bmp|svg)$/.test(cleanUrl)) {
      return { type: "image", mimeType: rawMime ?? "image/jpeg" };
    }
    if (/\.(pdf|zip|tar|gz|docx?|xlsx?)$/.test(cleanUrl)) {
      return { type: "document", mimeType: rawMime ?? "application/octet-stream" };
    }
  }

  return {
    type: "image",
    mimeType: rawMime ?? "image/jpeg",
  };
}

function resolveStickerAudioFromFields(fields: {
  readonly audio_base64?: string | null | undefined;
  readonly audioBase64?: string | null | undefined;
  readonly audio_url?: string | null | undefined;
  readonly audioUrl?: string | null | undefined;
  readonly audio_mimetype?: string | null | undefined;
  readonly audioMimetype?: string | null | undefined;
  readonly audio_seconds?: number | null | undefined;
  readonly audioSeconds?: number | null | undefined;
}): StickerAudio | undefined {
  const audioBase64 = fields.audio_base64 ?? fields.audioBase64 ?? null;
  const audioUrl = fields.audio_url ?? fields.audioUrl ?? null;
  const hasData = typeof audioBase64 === "string" && audioBase64.trim().length > 0;
  const hasUrl = typeof audioUrl === "string" && audioUrl.trim().length > 0;
  if (!hasData && !hasUrl) {
    return undefined;
  }

  const rawMimetype = fields.audio_mimetype ?? fields.audioMimetype ?? null;
  const mimeType =
    typeof rawMimetype === "string" && rawMimetype.trim().length > 0
      ? rawMimetype.trim()
      : "audio/ogg; codecs=opus";
  const rawSeconds = fields.audio_seconds ?? fields.audioSeconds ?? null;
  const seconds =
    typeof rawSeconds === "number" && Number.isFinite(rawSeconds)
      ? Math.max(0, Math.round(rawSeconds))
      : undefined;

  return {
    mimeType,
    ...(hasData ? { data: audioBase64 } : {}),
    ...(hasUrl ? { url: audioUrl } : {}),
    ...(seconds !== undefined ? { seconds } : {}),
  };
}

const NATIVE_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  "text",
  "image",
  "video",
  "audio",
  "document",
  "sticker",
]);

const VALID_PRIORITIES: ReadonlySet<string> = new Set(["urgent", "normal", "low"]);
const VALID_STICKER_PROFILES: ReadonlySet<string> = new Set(["balanced", "quality", "smooth"]);

type PayloadFieldKind =
  | "string"
  | "nullable_string"
  | "boolean"
  | "priority"
  | "sticker_profile"
  | "string_array"
  | "nullable_string_array"
  | "nonneg_int"
  | "nullable_nonneg_number"
  | "media"
  | "sticker_audio";

const MEDIA_ATTACHMENT_KEYS: ReadonlySet<string> = new Set([
  "mimeType",
  "filename",
  "digest",
  "url",
  "data",
  "sizeBytes",
  "caption",
]);

const STICKER_AUDIO_KEYS: ReadonlySet<string> = new Set(["mimeType", "data", "url", "seconds"]);

const NATIVE_FIELD_KINDS: Readonly<Record<string, PayloadFieldKind>> = {
  id: "string",
  to: "string",
  type: "string",
  text: "string",
  media: "media",
  stickerAudio: "sticker_audio",
  quotedMessageId: "nullable_string",
  stickerName: "string",
  stickerAuthor: "string",
  mentions: "string_array",
  sendAsDocument: "boolean",
  audio_base64: "nullable_string",
  audioBase64: "nullable_string",
  audio_mimetype: "nullable_string",
  audioMimetype: "nullable_string",
  audio_seconds: "nullable_nonneg_number",
  audioSeconds: "nullable_nonneg_number",
  audio_url: "nullable_string",
  audioUrl: "nullable_string",
  priority: "priority",
  retryCount: "nonneg_int",
  lastError: "string",
  requeuedAt: "string",
};

const CANONICAL_FIELD_KINDS: Readonly<Record<string, PayloadFieldKind>> = {
  id: "string",
  media: "media",
  phone_number: "string",
  number: "string",
  to: "string",
  content: "string",
  message: "string",
  text: "string",
  quote_id: "nullable_string",
  quotedMessageId: "nullable_string",
  reply_to_id: "nullable_string",
  is_sticker: "boolean",
  isSticker: "boolean",
  asSticker: "boolean",
  media_base64: "nullable_string",
  mediaBase64: "nullable_string",
  mediaData: "nullable_string",
  media_mimetype: "nullable_string",
  mediaMimetype: "nullable_string",
  mimetype: "nullable_string",
  media_url: "nullable_string",
  mediaUrl: "nullable_string",
  audio_base64: "nullable_string",
  audioBase64: "nullable_string",
  audio_mimetype: "nullable_string",
  audioMimetype: "nullable_string",
  audio_seconds: "nullable_nonneg_number",
  audioSeconds: "nullable_nonneg_number",
  audio_url: "nullable_string",
  audioUrl: "nullable_string",
  send_as_document: "boolean",
  sendAsDocument: "boolean",
  sticker_name: "nullable_string",
  stickerName: "nullable_string",
  pack_name: "nullable_string",
  packName: "nullable_string",
  sticker_author: "nullable_string",
  stickerAuthor: "nullable_string",
  author: "nullable_string",
  sticker_fast: "boolean",
  stickerFast: "boolean",
  fast: "boolean",
  sticker_profile: "sticker_profile",
  stickerProfile: "sticker_profile",
  profile: "sticker_profile",
  sticker_square: "boolean",
  stickerSquare: "boolean",
  sticker_pad: "boolean",
  stickerPad: "boolean",
  sticker_text: "nullable_string",
  stickerText: "nullable_string",
  mentions: "nullable_string_array",
  mentioned_ids: "nullable_string_array",
  mentionedIds: "nullable_string_array",
  uuid: "nullable_string",
  source: "string",
  priority: "priority",
  retryCount: "nonneg_int",
  lastError: "string",
  requeuedAt: "string",
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== "string") return false;
  }
  return true;
}

function isValidMediaAttachment(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (typeof value.mimeType !== "string" || value.mimeType.length === 0) return false;
  for (const key of Object.keys(value)) {
    if (!MEDIA_ATTACHMENT_KEYS.has(key)) return false;
    const entry = value[key];
    if (entry === undefined || key === "mimeType") continue;
    if (key === "sizeBytes") {
      if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 0) return false;
    } else if (key === "data") {
      if (typeof entry !== "string" && !(entry instanceof Uint8Array)) return false;
    } else if (typeof entry !== "string") {
      return false;
    }
  }
  return true;
}

function isValidStickerAudio(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (typeof value.mimeType !== "string" || value.mimeType.length === 0) return false;
  for (const key of Object.keys(value)) {
    if (!STICKER_AUDIO_KEYS.has(key)) return false;
    const entry = value[key];
    if (entry === undefined || key === "mimeType") continue;
    if (key === "seconds") {
      if (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0) return false;
    } else if (key === "data") {
      if (typeof entry !== "string" && !(entry instanceof Uint8Array)) return false;
    } else if (typeof entry !== "string") {
      return false;
    }
  }
  return true;
}

function isValidFieldValue(kind: PayloadFieldKind, value: unknown): boolean {
  switch (kind) {
    case "string":
      return typeof value === "string";
    case "nullable_string":
      return value === null || typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "priority":
      return typeof value === "string" && VALID_PRIORITIES.has(value);
    case "sticker_profile":
      return typeof value === "string" && VALID_STICKER_PROFILES.has(value);
    case "string_array":
      return isStringArray(value);
    case "nullable_string_array":
      return value === null || isStringArray(value);
    case "nonneg_int":
      return typeof value === "number" && Number.isInteger(value) && value >= 0;
    case "nullable_nonneg_number":
      return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
    case "media":
      return isValidMediaAttachment(value);
    case "sticker_audio":
      return isValidStickerAudio(value);
  }
}

function validateRecordFields(
  record: Record<string, unknown>,
  fieldKinds: Readonly<Record<string, PayloadFieldKind>>,
): boolean {
  for (const key of Object.keys(record)) {
    if (!Object.hasOwn(fieldKinds, key)) return false;
    const value = record[key];
    if (value === undefined) continue;
    const kind = fieldKinds[key];
    if (kind === undefined || !isValidFieldValue(kind, value)) {
      return false;
    }
  }
  return true;
}

/**
 * Validates outbound queue payloads without z.union backtracking on the hot path.
 *
 * INVARIANT: Avoids allocating and discarding a ZodError for every canonical whatsapp-api
 * payload. Any non-plain object, invalid value, nested unknown key, or string-coercible
 * numeric field falls back to OutboundQueuePayloadSchema.parse() for exact schema parity.
 */
function parseOutboundPayloadFast(raw: unknown): OutboundQueuePayload {
  if (!isPlainRecord(raw)) {
    return OutboundQueuePayloadSchema.parse(raw);
  }

  const isNativeCandidate =
    typeof raw.to === "string" &&
    raw.to.length > 0 &&
    typeof raw.type === "string" &&
    NATIVE_MESSAGE_TYPES.has(raw.type);

  if (isNativeCandidate) {
    if (validateRecordFields(raw, NATIVE_FIELD_KINDS)) {
      return raw as unknown as NativeSendPayload;
    }
    return OutboundQueuePayloadSchema.parse(raw);
  }

  if (validateRecordFields(raw, CANONICAL_FIELD_KINDS)) {
    return raw as unknown as OutboundQueuePayload;
  }
  return OutboundQueuePayloadSchema.parse(raw);
}

/**
 * Normalizes outbound queue payloads accepting both canonical whatsapp-api schemas
 * and native gateway message objects.
 */
export function normalizeOutboundPayload(raw: unknown): NormalizedOutboundRequest {
  const parsed: OutboundQueuePayload = parseOutboundPayloadFast(raw);

  if (isNativeSendPayload(parsed)) {
    const to = parsed.to.trim();
    const stickerAudio =
      parsed.type === "sticker"
        ? (parsed.stickerAudio ?? resolveStickerAudioFromFields(parsed))
        : undefined;
    const content: OutboundMessage = {
      to,
      type: parsed.type,
      text: parsed.text,
      media: parsed.media,
      ...(stickerAudio ? { stickerAudio } : {}),
      quotedMessageId: parsed.quotedMessageId ?? undefined,
      stickerName: parsed.stickerName ?? undefined,
      stickerAuthor: parsed.stickerAuthor ?? undefined,
      mentions: parsed.mentions ?? undefined,
      sendAsDocument: parsed.sendAsDocument ?? undefined,
    };
    return {
      id: parsed.id ?? undefined,
      to,
      content,
      priority: parsed.priority,
      retryCount: parsed.retryCount,
    };
  }

  const rawTarget = parsed.phone_number ?? parsed.number ?? parsed.to ?? "";
  const to = rawTarget.trim();
  if (!to) {
    throw new Error("Recipient target is missing in outbound payload");
  }

  const body = parsed.content ?? parsed.message ?? parsed.text ?? "";
  const quote = parsed.quotedMessageId ?? parsed.quote_id ?? parsed.reply_to_id ?? null;
  const isSticker = Boolean(parsed.is_sticker ?? parsed.isSticker ?? parsed.asSticker ?? false);
  const mediaBase64 = parsed.media_base64 ?? parsed.mediaBase64 ?? parsed.mediaData ?? null;
  const rawMimetype =
    parsed.media_mimetype ??
    parsed.mediaMimetype ??
    parsed.mimetype ??
    parsed.media?.mimeType ??
    null;
  const mediaUrl = parsed.media_url ?? parsed.mediaUrl ?? parsed.media?.url ?? null;
  const sendAsDocument = Boolean(parsed.send_as_document ?? parsed.sendAsDocument ?? false);
  const stickerName =
    parsed.sticker_name ?? parsed.stickerName ?? parsed.pack_name ?? parsed.packName ?? undefined;
  const stickerAuthor = parsed.sticker_author ?? parsed.stickerAuthor ?? parsed.author ?? undefined;
  const rawMentions = parsed.mentions ?? parsed.mentioned_ids ?? parsed.mentionedIds ?? undefined;
  const mentions = Array.isArray(rawMentions) ? rawMentions : undefined;

  let type: OutboundMessage["type"] = "text";
  let media = parsed.media;
  let stickerAudio: StickerAudio | undefined;

  if (isSticker) {
    type = "sticker";
    media = {
      mimeType: rawMimetype ?? "image/webp",
      data: mediaBase64 ?? undefined,
      url: mediaUrl ?? undefined,
    };
    stickerAudio = resolveStickerAudioFromFields(parsed);
  } else if (mediaBase64 || mediaUrl || media) {
    const resolved = inferMediaType(rawMimetype, mediaUrl, sendAsDocument);
    type = resolved.type;
    media = {
      mimeType: resolved.mimeType,
      data: mediaBase64 ?? undefined,
      url: mediaUrl ?? undefined,
      caption: body.length > 0 ? body : undefined,
      ...(media ?? {}),
    };
  }

  const content: OutboundMessage = {
    to,
    type,
    text: body,
    media,
    ...(stickerAudio ? { stickerAudio } : {}),
    quotedMessageId: quote ?? undefined,
    ...(stickerName ? { stickerName } : {}),
    ...(stickerAuthor ? { stickerAuthor } : {}),
    ...(mentions ? { mentions } : {}),
    ...(sendAsDocument ? { sendAsDocument: true } : {}),
  };
  return {
    id: parsed.id ?? parsed.uuid ?? undefined,
    to,
    content,
    priority: parsed.priority,
    retryCount: parsed.retryCount,
  };
}

/**
 * Outbound worker consuming from whatsapp:send:priority and whatsapp:send:low via Redis BLPOP.
 *
 * INVARIANT: Graceful backpressure halts BLPOP consumption while the orchestrator
 * is in failover transition states (FENCING, COLD_START_STANDBY, RECOVERY_SWAP).
 * This keeps outbound messages safely in Redis rather than vulnerable in process memory.
 */
export class RedisOutboundWorker {
  private readonly client: IRedisClient;
  private readonly orchestrator: FailoverOrchestrator;
  private readonly outboundQueueKey: string;
  private readonly notificationsQueueKey: string;
  private readonly lowPriorityOutboundQueueKey: string;
  private readonly dlqQueueKey: string;
  private readonly maxSendRetries: number;
  private readonly blpopTimeoutSeconds: number;
  private readonly pauseCheckIntervalMs: number;
  private readonly delayConfig: OutboundDelayConfig;
  private readonly enableTypingPresence: boolean;

  private isRunning = false;
  private isPaused = false;
  private loopPromise?: Promise<void> | undefined = undefined;
  private unsubscribeOrchestrator?: (() => void) | undefined = undefined;
  private pauseWakeupResolve?: (() => void) | undefined = undefined;
  private pauseTimer?: NodeJS.Timeout | undefined = undefined;
  private delayResolve?: (() => void) | undefined = undefined;
  private delayTimer?: NodeJS.Timeout | undefined = undefined;

  private processedCount = 0;
  private errorCount = 0;
  private requeuedCount = 0;
  private dlqCount = 0;
  private lastProcessedAt?: Date | undefined = undefined;
  private lastError?: string | undefined = undefined;

  constructor(options: RedisOutboundWorkerOptions) {
    this.client = options.client;
    this.orchestrator = options.orchestrator;
    this.outboundQueueKey = options.outboundQueueKey ?? DEFAULT_OUTBOUND_QUEUE;
    this.notificationsQueueKey = options.notificationsQueueKey ?? DEFAULT_NOTIFICATIONS_QUEUE;
    this.lowPriorityOutboundQueueKey =
      options.lowPriorityOutboundQueueKey ?? DEFAULT_LOW_PRIORITY_OUTBOUND_QUEUE;
    this.dlqQueueKey = options.dlqQueueKey ?? DEFAULT_DLQ_QUEUE;
    this.maxSendRetries = options.maxSendRetries ?? DEFAULT_MAX_SEND_RETRIES;
    this.blpopTimeoutSeconds = options.blpopTimeoutSeconds ?? DEFAULT_BLPOP_TIMEOUT_SECONDS;
    this.pauseCheckIntervalMs = options.pauseCheckIntervalMs ?? 500;
    this.enableTypingPresence = options.enableTypingPresence ?? false;
    this.delayConfig = {
      urgent: options.delayConfig?.urgent ?? {
        minMs: 0,
        maxMs: 0,
      },
      normal: options.delayConfig?.normal ?? {
        minMs: 0,
        maxMs: 0,
      },
      low: options.delayConfig?.low ?? {
        minMs: 0,
        maxMs: 0,
      },
    };
  }

  start(): void {
    if (this.isRunning) {
      return;
    }
    this.isRunning = true;

    // React immediately to orchestrator state transitions
    this.unsubscribeOrchestrator = this.orchestrator.onStateChange((_from, to, _event, _reason) => {
      const shouldPause = TRANSITION_STATES.has(to);
      if (shouldPause) {
        this.isPaused = true;
        logger.warn(
          { state: to },
          "Orchestrator entering transition state; pausing outbound queue worker",
        );
      } else if (this.isPaused) {
        this.isPaused = false;
        logger.info({ state: to }, "Failover completed; resuming outbound queue worker");
        this.triggerWakeup();
      }
    });

    this.loopPromise = this.runLoop();
    logger.info(
      {
        priorityQueue: this.outboundQueueKey,
        lowPriorityQueue: this.lowPriorityOutboundQueueKey,
      },
      "Redis outbound worker started",
    );
  }

  async stop(): Promise<void> {
    if (!this.isRunning) {
      return;
    }
    this.isRunning = false;

    if (this.unsubscribeOrchestrator) {
      this.unsubscribeOrchestrator();
      this.unsubscribeOrchestrator = undefined;
    }

    if (this.pauseTimer) {
      clearTimeout(this.pauseTimer);
      this.pauseTimer = undefined;
    }

    this.cancelDelaySleep();
    this.triggerWakeup();

    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = undefined;
    }

    logger.info("Redis outbound worker stopped");
  }

  getMetrics(): OutboundWorkerMetrics {
    return {
      isRunning: this.isRunning,
      isPaused: this.isPaused,
      processedCount: this.processedCount,
      errorCount: this.errorCount,
      requeuedCount: this.requeuedCount,
      dlqCount: this.dlqCount,
      lastProcessedAt: this.lastProcessedAt,
      lastError: this.lastError,
    };
  }

  private cancelDelaySleep(): void {
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = undefined;
    }
    if (this.delayResolve) {
      const resolve = this.delayResolve;
      this.delayResolve = undefined;
      resolve();
    }
  }

  private async sleepInterruptible(ms: number): Promise<boolean> {
    if (ms <= 0 || !this.isRunning) {
      return this.isRunning;
    }
    await new Promise<void>((resolve) => {
      this.delayResolve = resolve;
      this.delayTimer = setTimeout(() => {
        this.delayTimer = undefined;
        if (this.delayResolve === resolve) {
          this.delayResolve = undefined;
          resolve();
        }
      }, ms);
      this.delayTimer.unref?.();
    });
    return this.isRunning;
  }

  private resolveEffectivePriority(
    request: NormalizedOutboundRequest,
    sourceQueueKey: string,
  ): OutboundPriority {
    if (request.priority) {
      return request.priority;
    }
    if (sourceQueueKey === this.lowPriorityOutboundQueueKey) {
      return "low";
    }
    return "normal";
  }

  private computeJitterDelayMs(priority: OutboundPriority): number {
    const bounds = this.delayConfig[priority];
    if (!bounds || bounds.maxMs <= 0) {
      return 0;
    }
    const min = Math.max(0, Math.min(bounds.minMs, bounds.maxMs));
    const max = Math.max(min, bounds.maxMs);
    if (min === max) {
      return min;
    }
    return Math.floor(min + Math.random() * (max - min + 1));
  }

  private triggerWakeup(): void {
    if (this.pauseTimer) {
      clearTimeout(this.pauseTimer);
      this.pauseTimer = undefined;
    }
    if (this.pauseWakeupResolve) {
      const resolve = this.pauseWakeupResolve;
      this.pauseWakeupResolve = undefined;
      resolve();
    }
  }

  private async waitForResumeOrShutdown(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.pauseWakeupResolve = resolve;
      this.pauseTimer = setTimeout(() => {
        this.pauseTimer = undefined;
        if (this.pauseWakeupResolve === resolve) {
          this.pauseWakeupResolve = undefined;
          resolve();
        }
      }, this.pauseCheckIntervalMs);
      this.pauseTimer.unref?.();
    });
  }

  private getTargetQueueKeys(): string[] {
    const keys = [this.outboundQueueKey];
    if (this.notificationsQueueKey && !keys.includes(this.notificationsQueueKey)) {
      keys.push(this.notificationsQueueKey);
    }
    if (this.lowPriorityOutboundQueueKey && !keys.includes(this.lowPriorityOutboundQueueKey)) {
      // INVARIANT: Priority queues must precede low-priority queue in BLPOP array
      // so Redis strictly drains priority items before low-priority items.
      keys.push(this.lowPriorityOutboundQueueKey);
    }
    return keys;
  }

  private async runLoop(): Promise<void> {
    const targetKeys = this.getTargetQueueKeys();
    let consecutiveErrors = 0;

    while (this.isRunning) {
      const currentState = this.orchestrator.getState();

      // INVARIANT: Hold message queueing inside Redis during active failover/recovery transitions
      if (TRANSITION_STATES.has(currentState)) {
        this.isPaused = true;
        await this.waitForResumeOrShutdown();
        continue;
      }

      this.isPaused = false;

      try {
        const item = await this.client.blPop(targetKeys, this.blpopTimeoutSeconds);
        consecutiveErrors = 0;

        if (!item?.element) {
          // Timeout reached with no element available; continue loop
          continue;
        }

        await this.processItem(item.element, item.key || this.outboundQueueKey);
      } catch (err) {
        if (!this.isRunning) {
          break;
        }

        this.errorCount += 1;
        consecutiveErrors += 1;
        // INVARIANT: Exponential backoff (1s -> 2s -> 4s -> 8s -> 16s cap at 15s) prevents
        // high-frequency error log storms and CPU churn during sustained Redis persistence degradation.
        const backoffMs = Math.min(1000 * 2 ** (consecutiveErrors - 1), 15000);
        this.lastError = err instanceof Error ? err.message : String(err);
        logger.error(
          { err, queues: targetKeys, consecutiveErrors, backoffMs },
          "Error in outbound worker loop; applying transient backoff",
        );

        // Sleep with exponential backoff; interruptible on worker stop
        await this.sleepInterruptible(backoffMs);
      }
    }
  }

  private async processItem(rawString: string, sourceQueueKey: string): Promise<void> {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawString);
    } catch (parseErr) {
      this.errorCount += 1;
      this.lastError = `JSON parse failure: ${String(parseErr)}`;
      await this.pushToDlq(rawString, `JSON parse failure: ${String(parseErr)}`);
      logger.error(
        { rawString, err: parseErr, dlqQueueKey: this.dlqQueueKey },
        "Moved malformed non-JSON payload from outbound queue to DLQ",
      );
      return;
    }

    let request: NormalizedOutboundRequest;
    try {
      request = normalizeOutboundPayload(rawJson);
    } catch (schemaErr) {
      this.errorCount += 1;
      this.lastError = `Schema validation failure: ${String(schemaErr)}`;
      await this.pushToDlq(rawJson, `Schema validation failure: ${String(schemaErr)}`);
      logger.error(
        { rawJson, err: schemaErr, dlqQueueKey: this.dlqQueueKey },
        "Moved payload failing OutboundQueuePayloadSchema validation to DLQ",
      );
      return;
    }

    const effectivePriority = this.resolveEffectivePriority(request, sourceQueueKey);
    const delayMs = this.computeJitterDelayMs(effectivePriority);

    try {
      if (delayMs > 0) {
        const shouldSendTyping = this.enableTypingPresence && request.content.type === "text";

        if (shouldSendTyping) {
          // For low-priority long delays (e.g. 10-20s), wait before starting typing indicator
          // so the typing presence lasts a realistic 1.5-4s window right before dispatch.
          const maxTypingWindowMs = 4000;
          if (delayMs > maxTypingWindowMs) {
            const preWaitMs = delayMs - maxTypingWindowMs;
            const stillRunning = await this.sleepInterruptible(preWaitMs);
            if (!stillRunning) {
              throw new Error("RedisOutboundWorker is shutting down during pre-dispatch delay");
            }
            await this.orchestrator.sendPresence(request.to, "composing");
            const stillRunningAfterTyping = await this.sleepInterruptible(maxTypingWindowMs);
            if (!stillRunningAfterTyping) {
              throw new Error("RedisOutboundWorker is shutting down during typing delay");
            }
          } else {
            await this.orchestrator.sendPresence(request.to, "composing");
            const stillRunning = await this.sleepInterruptible(delayMs);
            if (!stillRunning) {
              throw new Error("RedisOutboundWorker is shutting down during typing delay");
            }
          }
        } else {
          const stillRunning = await this.sleepInterruptible(delayMs);
          if (!stillRunning) {
            throw new Error("RedisOutboundWorker is shutting down during pre-dispatch delay");
          }
        }
      } else if (this.enableTypingPresence && request.content.type === "text") {
        await this.orchestrator.sendPresence(request.to, "composing");
      }

      logger.info(
        {
          id: request.id,
          to: request.to,
          type: request.content.type,
          priority: effectivePriority,
          delayMs,
          queue: sourceQueueKey,
        },
        "Dispatching outbound message via orchestrator",
      );

      const receipt = await this.orchestrator.sendMessage(request.to, request.content);

      this.processedCount += 1;
      this.lastProcessedAt = new Date();

      logger.info(
        {
          id: request.id,
          receiptId: receipt.id,
          status: receipt.status,
          to: request.to,
          priority: effectivePriority,
        },
        "Outbound message successfully dispatched",
      );
    } catch (dispatchErr) {
      await this.handleDispatchFailure(request, rawJson, dispatchErr, sourceQueueKey);
    }
  }

  private async pushToDlq(payload: unknown, reason: string): Promise<void> {
    this.dlqCount += 1;
    const dlqPayload = {
      ...(typeof payload === "object" && payload !== null ? payload : { raw: payload }),
      dlqReason: reason,
      dlqTimestamp: new Date().toISOString(),
    };
    try {
      await this.client.lPush(this.dlqQueueKey, JSON.stringify(dlqPayload));
    } catch (err) {
      logger.error({ err, dlqQueueKey: this.dlqQueueKey }, "Failed pushing payload to DLQ");
    }
  }

  private async handleDispatchFailure(
    request: NormalizedOutboundRequest,
    rawJson: unknown,
    dispatchErr: unknown,
    sourceQueueKey: string,
  ): Promise<void> {
    this.errorCount += 1;
    const errorMessage = dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr);
    this.lastError = errorMessage;

    const currentRetries = request.retryCount ?? 0;

    // INVARIANT: Do not penalize retry count or route to DLQ on graceful shutdown cancellation;
    // preserve payload in its originating queue so next gateway startup resumes processing safely.
    const isShutdownError =
      !this.isRunning ||
      errorMessage.includes("shutting down") ||
      errorMessage.includes("buffer cancelled");

    if (isShutdownError) {
      const requeuePayload = {
        ...(typeof rawJson === "object" && rawJson !== null ? rawJson : {}),
        retryCount: currentRetries,
        lastError: errorMessage,
        requeuedAt: new Date().toISOString(),
      };
      try {
        await this.client.lPush(sourceQueueKey, JSON.stringify(requeuePayload));
        this.requeuedCount += 1;
        logger.info(
          { id: request.id, to: request.to, queue: sourceQueueKey },
          "Preserved in-flight message to outbound queue due to shutdown cancellation",
        );
      } catch (err) {
        logger.error({ err }, "Failed re-queueing outbound message to Redis on shutdown");
      }
      return;
    }

    // INVARIANT: Recipient-scoped 4xx errors (e.g. XMPP 400 bad-request, 403 forbidden,
    // 404 item-not-found) are permanent; fail fast directly to DLQ without wasting retry slots
    // or anti-ban jitter windows.
    if (isNonRetryableRecipientError(dispatchErr)) {
      await this.pushToDlq(
        {
          ...(typeof rawJson === "object" && rawJson !== null ? rawJson : {}),
          retryCount: currentRetries,
        },
        `Non-retryable recipient error: ${errorMessage}`,
      );
      logger.error(
        {
          id: request.id,
          to: request.to,
          dlqQueueKey: this.dlqQueueKey,
          retryCount: currentRetries,
          err: dispatchErr,
        },
        "Outbound message failed with non-retryable recipient error; moved directly to DLQ",
      );
      return;
    }

    const nextRetries = currentRetries + 1;

    if (nextRetries < this.maxSendRetries) {
      const requeuePayload = {
        ...(typeof rawJson === "object" && rawJson !== null ? rawJson : {}),
        retryCount: nextRetries,
        lastError: errorMessage,
        requeuedAt: new Date().toISOString(),
      };
      try {
        await this.client.lPush(sourceQueueKey, JSON.stringify(requeuePayload));
        this.requeuedCount += 1;
        logger.warn(
          {
            id: request.id,
            to: request.to,
            queue: sourceQueueKey,
            retryCount: nextRetries,
            maxSendRetries: this.maxSendRetries,
            err: dispatchErr,
          },
          "Outbound message dispatch failed; re-queued to outbound queue",
        );
      } catch (err) {
        logger.error({ err }, "Failed re-queueing outbound message to Redis");
      }
    } else {
      await this.pushToDlq(
        {
          ...(typeof rawJson === "object" && rawJson !== null ? rawJson : {}),
          retryCount: nextRetries,
        },
        `Max send retries (${this.maxSendRetries}) exceeded: ${errorMessage}`,
      );
      logger.error(
        {
          id: request.id,
          to: request.to,
          dlqQueueKey: this.dlqQueueKey,
          retryCount: nextRetries,
          err: dispatchErr,
        },
        "Outbound message exceeded max send retries; moved to DLQ",
      );
    }
  }
}
