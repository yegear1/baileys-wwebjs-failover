import { randomUUID } from "node:crypto";
import makeWASocket, {
  type AuthenticationState,
  type CacheStore,
  type ConnectionState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  jidDecode,
  proto,
  type UserFacingSocketConfig,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
  type WAVersion,
} from "@whiskeysockets/baileys";
import type { Logger } from "pino";
import type { EngineStatus, IWhatsAppDriver, PresenceState } from "../contracts/driver.js";
import type { InboundMessage, MessageReceipt, OutboundMessage } from "../contracts/messages.js";
import { logger as defaultLogger } from "../index.js";
import { ensureSecureAuthDirectory, purgeAuthDirectory } from "./auth-utils.js";
import {
  ensureAudioStickerProtoSupport,
  sendAudioStickerViaSocket,
  wrapAudioStickerForSending,
} from "./baileys-audio-sticker.js";
import {
  mapBaileysMessageToInbound,
  mapOutboundToBaileysContent,
  unwrapBaileysMessageContent,
} from "./baileys-mapper.js";

const STICKER_DIAGNOSTIC_KEY_PATTERN = /sticker|futureproof|associatedchild/i;
const OMITTED_DIAGNOSTIC_BINARY_KEYS = new Set(["jpegThumbnail", "pngThumbnail"]);
const MAX_DIAGNOSTIC_LOG_DEPTH = 5;

function sanitizeProtoForLog(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (value instanceof Uint8Array) {
    return `<Uint8Array(${value.byteLength})>`;
  }
  if (typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_DIAGNOSTIC_LOG_DEPTH) {
    return "[MaxDepth]";
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeProtoForLog(item, depth + 1));
  }

  const maybeLong = value as { toNumber?: unknown };
  if (typeof maybeLong.toNumber === "function") {
    return (maybeLong as { toNumber: () => number }).toNumber();
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
    if (OMITTED_DIAGNOSTIC_BINARY_KEYS.has(key)) {
      continue;
    }
    if (entryValue !== undefined && entryValue !== null) {
      sanitized[key] = sanitizeProtoForLog(entryValue, depth + 1);
    }
  }
  return sanitized;
}

function extractStickerDiagnosticPayload(
  webMsg: proto.IWebMessageInfo,
): Record<string, unknown> | null {
  if (!webMsg.message || typeof webMsg.message !== "object") {
    return null;
  }

  const msgRecord = webMsg.message as Record<string, unknown>;
  const msgKeys = Object.keys(msgRecord);
  if (!msgKeys.some((key) => STICKER_DIAGNOSTIC_KEY_PATTERN.test(key))) {
    return null;
  }

  const payload: Record<string, unknown> = {
    id: webMsg.key?.id ?? null,
    remoteJid: webMsg.key?.remoteJid ?? null,
    msgKeys,
  };

  for (const field of [
    "stickerMessage",
    "audioStickerMessage",
    "futureProofMessage",
    "associatedChildMessage",
    "lottieStickerMessage",
  ] as const) {
    if (msgRecord[field] !== undefined && msgRecord[field] !== null) {
      payload[field] = sanitizeProtoForLog(msgRecord[field]);
    }
  }

  return payload;
}

/**
 * Bounded retry counter cache for Baileys.
 *
 * INVARIANT: Baileys default cache deletes the key when retry limit is reached,
 * which resets the retry counter to zero on WhatsApp's next attempt and causes an
 * infinite retry loop. This cache locks the counter at maxRetries for the duration
 * of TTL to permanently silence repeat retry requests for un-decryptable messages.
 */
export class BoundedRetryCounterCache implements CacheStore {
  private readonly store = new Map<string, { count: number; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxRetries: number;

  constructor(options?: { ttlMs?: number; maxEntries?: number; maxRetries?: number }) {
    this.ttlMs = options?.ttlMs ?? 3600 * 1000; // 1 hour default
    this.maxEntries = options?.maxEntries ?? 2000;
    this.maxRetries = options?.maxRetries ?? 3;
  }

  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return entry.count as unknown as T;
  }

  set<T>(key: string, value: T): void {
    if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey) this.store.delete(oldestKey);
    }
    const count = typeof value === "number" ? value : 1;
    this.store.set(key, { count, expiresAt: Date.now() + this.ttlMs });
  }

  del(key: string): void {
    const entry = this.store.get(key);
    // INVARIANT: Do not delete counter if the message has already hit maxRetries,
    // preventing infinite retry receipt loops on broken sessions.
    if (entry && entry.count < this.maxRetries) {
      this.store.delete(key);
    }
  }

  /**
   * Forcefully delete retry counter even if maxRetries was reached.
   * Used by self-healing mechanisms after session repair.
   */
  forceDel(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  flushAll(): void {
    this.clear();
  }
}

export interface BaileysDriverOptions {
  readonly authDir?: string;
  readonly printQR?: boolean;
  readonly logger?: Logger;
  readonly socketFactory?: (config: UserFacingSocketConfig) => WASocket;
  readonly authStateLoader?: (
    authDir: string,
  ) => Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }>;
  readonly sendMessageTimeoutMs?: number;
  /**
   * Whether to automatically reconnect with exponential backoff on transient socket drops.
   * Default: true.
   */
  readonly autoReconnect?: boolean;
  /**
   * Whether to automatically purge invalidated auth credentials and re-initialize a fresh
   * pairing QR session when the companion device is explicitly logged out (401).
   * Default: true.
   */
  readonly autoPurgeOnLogout?: boolean;
  /**
   * Maximum consecutive reconnect attempts before transitioning to ERROR.
   * Default: 5.
   */
  readonly reconnectMaxAttempts?: number;
  /**
   * Initial delay in milliseconds for exponential backoff.
   * Default: 1,000 ms.
   */
  readonly reconnectInitialDelayMs?: number;
  /**
   * Maximum delay cap in milliseconds for exponential backoff.
   * Default: 30,000 ms.
   */
  readonly reconnectMaxDelayMs?: number;
  /**
   * Cooldown interval in milliseconds before attempting recovery reconnect after
   * auto-reconnect attempts are exhausted (ERROR state). Set to 0 to disable.
   * Default: 60,000 ms.
   */
  readonly reconnectCooldownMs?: number;
  /**
   * Optional custom media downloader for testing or custom media fetch pipelines.
   */
  readonly mediaDownloader?: (msg: proto.IWebMessageInfo) => Promise<Buffer | null>;
  /**
   * Maximum media download size in bytes. Default: 16 MiB.
   */
  readonly maxMediaDownloadSizeBytes?: number;
  /**
   * Maximum automatic message retry count before permanently suppressing retries. Default: 3.
   */
  readonly maxMsgRetryCount?: number;
  /**
   * Maximum number of messages kept in memory for retry resolution and reaction targeting. Default: 1000.
   */
  readonly maxStoredMessages?: number;
  /**
   * Optional custom retry counter cache.
   */
  readonly retryCounterCache?: CacheStore;
  /**
   * Whether to automatically heal corrupted Signal sessions and pre-keys upon decryption failure.
   * Default: true.
   */
  readonly autoHealSignalSessions?: boolean;
  /**
   * Cooldown in milliseconds between successive healing attempts for the same session ID.
   * Default: 5,000 ms.
   */
  readonly sessionHealCooldownMs?: number;
  /**
   * Group participants cache TTL in milliseconds. Default: 300,000 ms (5 minutes).
   */
  readonly groupMetadataCacheTtlMs?: number;
  /**
   * Group metadata socket query timeout in milliseconds. Default: 5,000 ms (5 seconds).
   */
  readonly groupMetadataTimeoutMs?: number;
  /**
   * Explicit WhatsApp Web protocol version tuple [major, minor, patch] to pass to Baileys.
   * When omitted, BaileysDriver dynamically fetches the latest WA Web version to prevent HTTP 405 rejections.
   */
  readonly version?: WAVersion;
  /**
   * Custom async resolver for the WhatsApp Web protocol version.
   */
  readonly versionFetcher?: () => Promise<WAVersion | undefined>;
  /**
   * Cache TTL in milliseconds for the dynamically fetched WA Web version. Default: 3,600,000 ms (1 hour).
   */
  readonly versionCacheTtlMs?: number;
  /**
   * Interval/grace window in milliseconds for flushing a stalled Baileys event buffer.
   * Set to 0 to disable. Default: 2,000 ms.
   */
  readonly eventBufferFlushIntervalMs?: number;
}

function parseWaWebVersion(raw?: string): WAVersion | undefined {
  if (!raw) return undefined;
  const parts = raw
    .trim()
    .split(/[.,]/)
    .map((part) => Number.parseInt(part.trim(), 10));
  if (parts.length !== 3 || parts.some((num) => !Number.isInteger(num) || num <= 0)) {
    return undefined;
  }
  return [parts[0] as number, parts[1] as number, parts[2] as number];
}

export class BaileysSendTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Baileys sendMessage timed out after ${timeoutMs}ms`);
    this.name = "BaileysSendTimeoutError";
  }
}

interface BoomLikeError {
  readonly output?: {
    readonly statusCode?: number;
  };
  readonly message?: string;
}

/**
 * Driver adapter for WhatsApp Web socket protocol via @whiskeysockets/baileys.
 *
 * INVARIANT: Baileys is the primary socket engine. It must maintain strict state isolation,
 * adhere to IWhatsAppDriver, and enforce secure multi-device auth directory permissions.
 */
export class BaileysDriver implements IWhatsAppDriver {
  public readonly name = "baileys" as const;

  private readonly authDir: string;
  private readonly logger: Logger;
  private readonly socketFactory: (config: UserFacingSocketConfig) => WASocket;
  private readonly authStateLoader: (
    authDir: string,
  ) => Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }>;
  private readonly sendMessageTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly autoPurgeOnLogout: boolean;
  private readonly reconnectMaxAttempts: number;
  private readonly reconnectInitialDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly reconnectCooldownMs: number;
  private readonly mediaDownloader:
    | ((msg: proto.IWebMessageInfo) => Promise<Buffer | null>)
    | undefined;
  private readonly maxMediaDownloadSizeBytes: number;
  private readonly maxMsgRetryCount: number;
  private readonly maxStoredMessages: number;
  private readonly retryCounterCache: CacheStore;
  private readonly autoHealSignalSessions: boolean;
  private readonly sessionHealCooldownMs: number;
  private readonly recentSessionHeals = new Map<string, number>();
  private readonly messageStore = new Map<string, { message: proto.IMessage; remoteJid: string }>();
  private readonly groupMetadataCacheTtlMs: number;
  private readonly groupMetadataTimeoutMs: number;
  private readonly explicitVersion: WAVersion | undefined;
  private readonly versionFetcher: (() => Promise<WAVersion | undefined>) | undefined;
  private readonly versionCacheTtlMs: number;
  private cachedVersion: { version: WAVersion; expiresAt: number } | null = null;
  private readonly groupMetadataCache = new Map<
    string,
    { participants: string[]; expiresAt: number }
  >();
  private readonly pendingGroupMetadataFetches = new Map<string, Promise<string[] | undefined>>();

  private socket: WASocket | null = null;
  private authState: AuthenticationState | null = null;
  private qrCode: string | undefined = undefined;
  private status: EngineStatus = {
    engine: "baileys",
    state: "DISCONNECTED",
    connected: false,
  };

  private readonly messageHandlers: Set<(msg: InboundMessage) => Promise<void>> = new Set();
  private readonly statusHandlers: Set<(status: EngineStatus) => void> = new Set();

  private isIntentionalDisconnect = false;
  private reconnectTimer: NodeJS.Timeout | undefined = undefined;
  private reconnectAttempt = 0;
  private readonly eventBufferFlushIntervalMs: number;
  private bufferFlushTimer: NodeJS.Timeout | undefined = undefined;
  private bufferingObservedSince: number | undefined = undefined;

  constructor(options: BaileysDriverOptions = {}) {
    ensureAudioStickerProtoSupport();
    this.authDir = options.authDir ?? process.env.AUTH_DIR_BAILEYS ?? "/data/auth/baileys";
    this.logger = options.logger ?? defaultLogger;
    this.socketFactory = options.socketFactory ?? makeWASocket;
    this.authStateLoader = options.authStateLoader ?? useMultiFileAuthState;
    this.sendMessageTimeoutMs =
      options.sendMessageTimeoutMs ??
      (process.env.SEND_MESSAGE_TIMEOUT_MS
        ? Number.parseInt(process.env.SEND_MESSAGE_TIMEOUT_MS, 10)
        : 15000);
    this.autoReconnect = options.autoReconnect ?? true;
    this.autoPurgeOnLogout = options.autoPurgeOnLogout ?? true;
    this.reconnectMaxAttempts = options.reconnectMaxAttempts ?? 5;
    this.reconnectInitialDelayMs = options.reconnectInitialDelayMs ?? 1000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30000;
    this.reconnectCooldownMs = options.reconnectCooldownMs ?? 60000;
    this.mediaDownloader = options.mediaDownloader;
    this.maxMediaDownloadSizeBytes = options.maxMediaDownloadSizeBytes ?? 16 * 1024 * 1024;
    this.maxMsgRetryCount = options.maxMsgRetryCount ?? 3;
    this.maxStoredMessages = options.maxStoredMessages ?? 1000;
    this.autoHealSignalSessions = options.autoHealSignalSessions ?? true;
    this.sessionHealCooldownMs = options.sessionHealCooldownMs ?? 5000;
    this.retryCounterCache =
      options.retryCounterCache ??
      new BoundedRetryCounterCache({ maxRetries: this.maxMsgRetryCount });
    this.groupMetadataCacheTtlMs = options.groupMetadataCacheTtlMs ?? 5 * 60 * 1000;
    this.groupMetadataTimeoutMs =
      options.groupMetadataTimeoutMs ??
      (process.env.GROUP_METADATA_TIMEOUT_MS
        ? Number.parseInt(process.env.GROUP_METADATA_TIMEOUT_MS, 10)
        : 5000);
    this.explicitVersion = options.version ?? parseWaWebVersion(process.env.WA_WEB_VERSION);
    this.versionCacheTtlMs = options.versionCacheTtlMs ?? 3600 * 1000;
    this.eventBufferFlushIntervalMs = options.eventBufferFlushIntervalMs ?? 2000;
    // INVARIANT: Skip live network version fetches when a mock socketFactory is injected
    // unless a custom versionFetcher is explicitly supplied, keeping unit tests hermetic.
    this.versionFetcher =
      options.versionFetcher ??
      (options.socketFactory ? undefined : () => this.fetchLatestWaWebVersionWithFallback());
  }

  public storeMessage(id: string, remoteJid: string, message: proto.IMessage): void {
    if (this.messageStore.size >= this.maxStoredMessages) {
      const oldestKey = this.messageStore.keys().next().value;
      if (oldestKey) {
        this.messageStore.delete(oldestKey);
      }
    }
    this.messageStore.set(id, { message, remoteJid });
  }

  public async getMessage(key: proto.IMessageKey): Promise<proto.IMessage | undefined> {
    if (!key.id) return undefined;
    return this.messageStore.get(key.id)?.message;
  }

  public getStatus(): EngineStatus {
    return this.status;
  }

  public getQrCode(): string | undefined {
    return this.qrCode;
  }

  public getSelfJid(): string | undefined {
    const rawId = this.socket?.user?.id;
    if (!rawId) return undefined;
    return rawId.replace(/:.*@/, "@");
  }

  public async sendPresence(to: string, state: PresenceState): Promise<void> {
    if (!this.socket || !this.status.connected) {
      throw new Error("Cannot send presence: Baileys driver is not connected");
    }

    const targetJid = this.normalizeJid(to);
    try {
      await this.socket.sendPresenceUpdate(state, targetJid);
    } catch (err) {
      this.logger.warn({ err, to, state }, "Failed to send presence update in Baileys");
    }
  }

  public onMessage(handler: (msg: InboundMessage) => Promise<void>): void {
    this.messageHandlers.add(handler);
  }

  public onStatusChange(handler: (status: EngineStatus) => void): void {
    this.statusHandlers.add(handler);
  }

  public async connect(): Promise<void> {
    this.isIntentionalDisconnect = false;
    this.clearReconnectTimer();
    this.stopEventBufferWatchdog();

    // INVARIANT: Clean up any prior socket reference before creating a new connection to prevent leaks
    if (this.socket) {
      try {
        this.socket.end(undefined);
      } catch {
        // Socket may already be closed
      }
      this.socket = null;
    }

    ensureSecureAuthDirectory(this.authDir);

    const { state, saveCreds } = await this.authStateLoader(this.authDir);
    this.authState = state;

    this.updateStatus({
      engine: "baileys",
      state: "CONNECTING",
      connected: false,
    });

    const resolvedVersion = await this.resolveWaWebVersion();

    const sock = this.socketFactory({
      auth: state,
      printQRInTerminal: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      patchMessageBeforeSending: (message) => wrapAudioStickerForSending(message),
      ...(resolvedVersion ? { version: resolvedVersion } : {}),
      logger: this.logger.child({ engine: "baileys" }) as unknown as NonNullable<
        UserFacingSocketConfig["logger"]
      >,
      getMessage: async (key) => this.getMessage(key),
      msgRetryCounterCache: this.retryCounterCache,
      maxMsgRetryCount: this.maxMsgRetryCount,
    });

    this.socket = sock;

    sock.ev.on("creds.update", async () => {
      await saveCreds();
    });

    sock.ev.on("connection.update", (update) => {
      this.handleConnectionUpdate(update);
    });

    sock.ev.on("messages.upsert", async (upsert) => {
      await this.handleMessagesUpsert(upsert);
    });
  }

  public async disconnect(): Promise<void> {
    this.isIntentionalDisconnect = true;
    this.clearReconnectTimer();
    this.stopEventBufferWatchdog();
    this.reconnectAttempt = 0;
    this.authState = null;
    this.recentSessionHeals.clear();
    this.clearGroupMetadataCache();

    if (this.socket) {
      try {
        this.socket.end(undefined);
      } catch {
        // Socket may already be closed
      }
      this.socket = null;
    }

    this.qrCode = undefined;
    this.updateStatus({
      engine: "baileys",
      state: "DISCONNECTED",
      connected: false,
    });
  }

  public async sendMessage(to: string, content: OutboundMessage): Promise<MessageReceipt> {
    if (!this.socket || !this.status.connected) {
      throw new Error("Cannot send message: Baileys driver is not connected");
    }

    const targetJid = this.normalizeJid(to);

    let timer: NodeJS.Timeout | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new BaileysSendTimeoutError(this.sendMessageTimeoutMs));
        }, this.sendMessageTimeoutMs);
        timer.unref?.();
      });

      if (content.type === "sticker" && content.stickerAudio) {
        const sendAudioStickerPromise = sendAudioStickerViaSocket(this.socket, targetJid, content, {
          logger: this.logger,
          mediaUploadTimeoutMs: this.sendMessageTimeoutMs,
        });
        const result = await Promise.race([sendAudioStickerPromise, timeoutPromise]);
        this.storeMessage(result.messageId, targetJid, result.storedMessage);
        return {
          id: result.messageId,
          to,
          timestamp: Date.now(),
          status: "SENT",
        };
      }

      const baileysContent = mapOutboundToBaileysContent(content);
      const sendPromise = this.socket.sendMessage(targetJid, baileysContent);
      const sent = await Promise.race([sendPromise, timeoutPromise]);
      const messageId = sent?.key?.id ?? randomUUID();

      if (sent?.message) {
        this.storeMessage(messageId, targetJid, sent.message);
      }

      return {
        id: messageId,
        to,
        timestamp: Date.now(),
        status: "SENT",
      };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  public async sendReaction(
    messageId: string,
    reaction: string,
    remoteJid?: string,
  ): Promise<void> {
    if (!this.socket || !this.status.connected) {
      throw new Error("Cannot send reaction: Baileys driver is not connected");
    }

    let targetJid = remoteJid;
    let fromMe = false;
    let cleanMessageId = messageId;

    if (messageId.includes("_")) {
      const parts = messageId.split("_");
      if (parts.length >= 3) {
        fromMe = parts[0] === "true";
        if (!targetJid && parts[1]) {
          targetJid = parts[1];
        }
        if (parts[2]) {
          cleanMessageId = parts[2];
        }
      }
    }

    // INVARIANT: If targetJid was not provided or parsed from compound ID,
    // look it up in the bounded message store before throwing.
    if (!targetJid) {
      const stored = this.messageStore.get(cleanMessageId);
      if (stored) {
        targetJid = stored.remoteJid;
      }
    }

    if (!targetJid) {
      throw new Error(
        `Cannot send reaction: target JID could not be determined for message ${messageId}`,
      );
    }

    const normalizedJid = this.normalizeJid(targetJid);
    await this.socket.sendMessage(normalizedJid, {
      react: {
        text: reaction,
        key: {
          remoteJid: normalizedJid,
          fromMe,
          id: cleanMessageId,
        },
      },
    });
  }

  private handleConnectionUpdate(update: Partial<ConnectionState>): void {
    if (update.qr) {
      this.qrCode = update.qr;
      this.updateStatus({
        engine: "baileys",
        state: "PAIRING_QR_READY",
        connected: false,
      });
      return;
    }

    if (update.connection === "open") {
      this.reconnectAttempt = 0;
      this.clearReconnectTimer();
      this.qrCode = undefined;
      this.startEventBufferWatchdog();
      this.updateStatus({
        engine: "baileys",
        state: "CONNECTED",
        connected: true,
        lastSeen: new Date(),
      });
      return;
    }

    if (update.connection === "connecting") {
      this.updateStatus({
        engine: "baileys",
        state: "CONNECTING",
        connected: false,
      });
      return;
    }

    if (update.connection === "close") {
      this.handleDisconnect(update.lastDisconnect?.error);
    }
  }

  private handleDisconnect(error?: unknown): void {
    this.stopEventBufferWatchdog();
    this.connectedStateClean();
    const boomError = error as BoomLikeError | undefined;
    const statusCode = boomError?.output?.statusCode;
    const isLoggedOut = statusCode === DisconnectReason.loggedOut;
    const errorMessage = error instanceof Error ? error.message : undefined;

    // INVARIANT: HTTP 405 indicates WhatsApp rejected the client revision during handshake;
    // invalidate cached WA Web version so the next reconnect fetches the latest revision.
    if (statusCode === 405 && this.cachedVersion) {
      this.cachedVersion = null;
      this.logger.warn(
        { statusCode },
        "Baileys handshake rejected with HTTP 405; invalidated cached WA Web version",
      );
    }

    if (isLoggedOut && this.autoPurgeOnLogout) {
      this.authState = null;
      this.recentSessionHeals.clear();
      this.logger.warn(
        { authDir: this.authDir, statusCode },
        "Baileys companion device logged out (401); purging invalidated auth state",
      );
      try {
        purgeAuthDirectory(this.authDir);
      } catch (purgeErr) {
        this.logger.error({ purgeErr, authDir: this.authDir }, "Failed to purge Baileys authDir");
      }
    }

    this.updateStatus({
      engine: "baileys",
      state: isLoggedOut ? "UNPAIRED" : "DISCONNECTED",
      connected: false,
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
    });

    if (this.isIntentionalDisconnect || !this.autoReconnect) {
      return;
    }

    if (isLoggedOut) {
      if (this.autoPurgeOnLogout) {
        this.scheduleLogoutQrRegeneration();
      }
      return;
    }

    this.scheduleReconnect(statusCode, errorMessage);
  }

  private scheduleLogoutQrRegeneration(): void {
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;

    // INVARIANT: Defer QR session re-initialization so synchronous status listeners
    // (including FailoverOrchestrator) observe the UNPAIRED transition first, and explicit
    // disconnect() calls can cancel the pending re-initialization cleanly.
    this.reconnectTimer = setTimeout(async () => {
      if (this.isIntentionalDisconnect) return;
      try {
        this.logger.info(
          { authDir: this.authDir },
          "Re-initializing Baileys socket after companion logout to generate fresh pairing QR",
        );
        await this.connect();
      } catch (err) {
        this.logger.warn({ err }, "Failed to re-initialize Baileys QR session after logout");
      }
    }, this.reconnectInitialDelayMs);
    this.reconnectTimer.unref?.();
  }

  private scheduleReconnect(statusCode?: number, errorMessage?: string): void {
    this.clearReconnectTimer();

    if (this.reconnectAttempt >= this.reconnectMaxAttempts) {
      this.logger.warn(
        { attempts: this.reconnectAttempt, maxAttempts: this.reconnectMaxAttempts },
        "Baileys auto-reconnect attempts exhausted; transitioning to ERROR",
      );
      this.updateStatus({
        engine: "baileys",
        state: "ERROR",
        connected: false,
        error: `Auto-reconnect failed after ${this.reconnectAttempt} attempts`,
      });
      this.scheduleCooldownReconnect();
      return;
    }

    const delay = Math.min(
      this.reconnectInitialDelayMs * 2 ** this.reconnectAttempt,
      this.reconnectMaxDelayMs,
    );
    this.reconnectAttempt += 1;

    this.logger.info(
      {
        attempt: this.reconnectAttempt,
        maxAttempts: this.reconnectMaxAttempts,
        delayMs: delay,
        statusCode,
        reason: errorMessage,
      },
      "Scheduling transient Baileys reconnect with exponential backoff",
    );

    this.scheduleReconnectAttempt(delay, "Baileys auto-reconnect attempt failed");
  }

  private scheduleCooldownReconnect(): void {
    if (this.reconnectCooldownMs <= 0 || this.isIntentionalDisconnect || !this.autoReconnect) {
      return;
    }

    // INVARIANT: Retain reconnectAttempt >= reconnectMaxAttempts until connection === "open"
    // so persistent outages probe once per cooldown interval rather than bursting rapid retries.
    this.logger.info(
      { cooldownMs: this.reconnectCooldownMs },
      "Scheduling Baileys cooldown recovery reconnect from ERROR state",
    );

    this.scheduleReconnectAttempt(
      this.reconnectCooldownMs,
      "Baileys cooldown recovery reconnect attempt failed",
    );
  }

  private scheduleReconnectAttempt(delayMs: number, failureLogMessage: string): void {
    this.reconnectTimer = setTimeout(async () => {
      if (this.isIntentionalDisconnect || !this.autoReconnect || this.status.connected) {
        return;
      }
      try {
        await this.connect();
      } catch (err) {
        this.logger.warn({ err }, failureLogMessage);
        if (!this.status.connected && !this.isIntentionalDisconnect) {
          this.scheduleReconnect(undefined, err instanceof Error ? err.message : String(err));
        }
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  /**
   * Periodically checks if Baileys' internal event buffer is stuck in buffering state
   * (e.g. when `upsertMessage` calls `ev.buffer()` without a matching `ev.flush()`, or when
   * `CB:ib,,offline` is delayed/omitted) and flushes buffered `messages.upsert` events so
   * inbound messages and Signal session self-healing are never silently starved.
   */
  private startEventBufferWatchdog(): void {
    this.stopEventBufferWatchdog();
    if (this.eventBufferFlushIntervalMs <= 0) {
      return;
    }

    this.bufferFlushTimer = setInterval(() => {
      if (!this.socket || !this.status.connected) {
        return;
      }

      const ev = this.socket.ev as unknown as {
        isBuffering?: () => boolean;
        flush?: () => boolean;
      };
      if (typeof ev.isBuffering !== "function" || typeof ev.flush !== "function") {
        return;
      }

      if (ev.isBuffering()) {
        const now = Date.now();
        if (this.bufferingObservedSince === undefined) {
          this.bufferingObservedSince = now;
        } else if (now - this.bufferingObservedSince >= this.eventBufferFlushIntervalMs) {
          this.bufferingObservedSince = undefined;
          const flushed = ev.flush();
          if (flushed) {
            this.logger.info("Flushed stalled Baileys event buffer");
          }
        }
      } else {
        this.bufferingObservedSince = undefined;
      }
    }, this.eventBufferFlushIntervalMs);
    this.bufferFlushTimer.unref?.();
  }

  private stopEventBufferWatchdog(): void {
    if (this.bufferFlushTimer) {
      clearInterval(this.bufferFlushTimer);
      this.bufferFlushTimer = undefined;
    }
    this.bufferingObservedSince = undefined;
  }

  private connectedStateClean(): void {
    this.qrCode = undefined;
  }

  public async downloadInboundMedia(rawMessage: proto.IWebMessageInfo): Promise<Buffer | null> {
    try {
      const rawContent = rawMessage.message;
      if (!rawContent) return null;

      const messageContent = unwrapBaileysMessageContent(rawContent);

      const hasDirect = Boolean(
        messageContent.imageMessage ||
          messageContent.videoMessage ||
          messageContent.stickerMessage ||
          messageContent.documentMessage ||
          messageContent.audioMessage,
      );

      const quotedMsg = messageContent.extendedTextMessage?.contextInfo?.quotedMessage;
      const unwrappedQuoted = quotedMsg ? unwrapBaileysMessageContent(quotedMsg) : undefined;

      const hasQuoted = Boolean(
        unwrappedQuoted?.imageMessage ||
          unwrappedQuoted?.videoMessage ||
          unwrappedQuoted?.stickerMessage ||
          unwrappedQuoted?.documentMessage ||
          unwrappedQuoted?.audioMessage,
      );

      if (!hasDirect && !hasQuoted) return null;

      const targetMsg = hasDirect
        ? {
            ...rawMessage,
            message: messageContent,
          }
        : {
            key: {
              remoteJid: rawMessage.key.remoteJid ?? null,
              id:
                messageContent.extendedTextMessage?.contextInfo?.stanzaId ??
                rawMessage.key.id ??
                null,
              participant:
                messageContent.extendedTextMessage?.contextInfo?.participant ??
                rawMessage.key.participant ??
                null,
              fromMe: false,
            },
            message: unwrappedQuoted,
          };

      const mediaSize =
        messageContent.imageMessage?.fileLength ??
        messageContent.videoMessage?.fileLength ??
        messageContent.stickerMessage?.fileLength ??
        messageContent.documentMessage?.fileLength ??
        unwrappedQuoted?.imageMessage?.fileLength ??
        unwrappedQuoted?.videoMessage?.fileLength ??
        unwrappedQuoted?.stickerMessage?.fileLength ??
        unwrappedQuoted?.documentMessage?.fileLength;

      const sizeNum =
        typeof mediaSize === "object" && mediaSize !== null && "toNumber" in mediaSize
          ? (mediaSize as { toNumber: () => number }).toNumber()
          : Number(mediaSize || 0);

      if (sizeNum > this.maxMediaDownloadSizeBytes) {
        this.logger.warn(
          { msgId: rawMessage.key.id, sizeNum, max: this.maxMediaDownloadSizeBytes },
          "Inbound media exceeds maximum download size; skipping buffer download",
        );
        return null;
      }

      if (this.mediaDownloader) {
        return await this.mediaDownloader(targetMsg as proto.IWebMessageInfo);
      }

      const reuploadRequest =
        this.socket?.updateMediaMessage ??
        (async (_msg: WAMessage): Promise<WAMessage> => {
          throw new Error("Socket disconnected; cannot reupload media");
        });

      const buffer = await downloadMediaMessage(
        targetMsg as WAMessage,
        "buffer",
        {},
        {
          logger: this.logger.child({ component: "media-download" }) as unknown as NonNullable<
            UserFacingSocketConfig["logger"]
          >,
          reuploadRequest,
        },
      );

      return buffer as Buffer;
    } catch (err) {
      this.logger.warn(
        { err, msgId: rawMessage.key.id },
        "Failed to download media buffer for inbound message",
      );
      return null;
    }
  }

  public clearGroupMetadataCache(): void {
    this.groupMetadataCache.clear();
    this.pendingGroupMetadataFetches.clear();
  }

  public async getGroupParticipants(remoteJid: string): Promise<string[] | undefined> {
    if (!remoteJid.endsWith("@g.us")) {
      return undefined;
    }

    const cached = this.groupMetadataCache.get(remoteJid);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.participants;
    }

    if (!this.socket || typeof this.socket.groupMetadata !== "function") {
      return cached?.participants;
    }

    const inFlight = this.pendingGroupMetadataFetches.get(remoteJid);
    if (inFlight) {
      return await inFlight;
    }

    const fetchPromise = this.fetchGroupParticipantsWithTimeout(remoteJid, cached?.participants);
    this.pendingGroupMetadataFetches.set(remoteJid, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      this.pendingGroupMetadataFetches.delete(remoteJid);
    }
  }

  private async fetchGroupParticipantsWithTimeout(
    remoteJid: string,
    staleFallback?: string[],
  ): Promise<string[] | undefined> {
    if (!this.socket || typeof this.socket.groupMetadata !== "function") {
      return staleFallback;
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`groupMetadata query timed out after ${this.groupMetadataTimeoutMs}ms`));
        }, this.groupMetadataTimeoutMs);
        timer.unref?.();
      });

      const metadataPromise = this.socket.groupMetadata(remoteJid);
      const metadata = await Promise.race([metadataPromise, timeoutPromise]);

      if (metadata && Array.isArray(metadata.participants)) {
        const participants = metadata.participants
          .map((p: { id: string } | string) => (typeof p === "string" ? p : p.id))
          .filter((id): id is string => Boolean(id));

        this.groupMetadataCache.set(remoteJid, {
          participants,
          expiresAt: Date.now() + this.groupMetadataCacheTtlMs,
        });

        return participants;
      }
    } catch (err) {
      this.logger.warn(
        { err, remoteJid },
        "Failed to fetch groupMetadata in Baileys driver; gracefully degrading",
      );
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }

    return staleFallback;
  }

  private async handleMessagesUpsert(upsert: { messages: unknown[]; type: string }): Promise<void> {
    const selfJid = this.socket?.user?.id;

    for (const rawMessage of upsert.messages) {
      if (!rawMessage || typeof rawMessage !== "object") continue;

      const webMsg = rawMessage as proto.IWebMessageInfo;
      if (webMsg.key?.id && webMsg.message) {
        this.storeMessage(webMsg.key.id, webMsg.key.remoteJid ?? "", webMsg.message);
      }

      // INVARIANT: Proactively heal corrupted Signal sessions and pre-keys upon decryption failure stubs
      // (CIPHERTEXT stub type) to prevent infinite silent message drop loops.
      if (
        this.autoHealSignalSessions &&
        webMsg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT
      ) {
        await this.handleDecryptionFailure(webMsg);
        continue;
      }

      if (this.messageHandlers.size === 0) continue;

      const remoteJid = webMsg.key?.remoteJid;
      let groupParticipants: string[] | undefined;
      if (remoteJid?.endsWith("@g.us")) {
        groupParticipants = await this.getGroupParticipants(remoteJid);
      }

      const stickerDiagnostic = extractStickerDiagnosticPayload(webMsg);
      if (stickerDiagnostic) {
        this.logger.info(stickerDiagnostic, "Inbound sticker/futureProof protobuf diagnostic");
      }

      const inbound = mapBaileysMessageToInbound(webMsg, selfJid, groupParticipants);

      if (inbound) {
        // INVARIANT: Automatically ingest media buffers (including quoted stickers/photos)
        // and populate base64 data so downstream workers can process media without roundtrips.
        if (inbound.media && !inbound.media.data) {
          const mediaBuf = await this.downloadInboundMedia(webMsg);
          if (mediaBuf) {
            inbound.media = {
              ...inbound.media,
              data: mediaBuf.toString("base64"),
            };
          }
        }

        for (const handler of this.messageHandlers) {
          try {
            await handler(inbound);
          } catch (err) {
            this.logger.error({ err, msgId: inbound.id }, "Error in messageHandler");
          }
        }
      }
    }
  }

  /**
   * Proactively heals a desynchronized Signal session ratchet and pre-key bundle for a participant.
   * Invalidates stale session and sender-key state in authState.keys without requiring full companion re-login.
   */
  public async healSignalSession(
    targetJid: string,
    remoteJid?: string,
    reason = "Decryption failure",
    msgId?: string,
  ): Promise<boolean> {
    if (!this.authState) {
      this.logger.debug({ targetJid }, "Cannot heal Signal session: authState not loaded");
      return false;
    }

    const decoded = jidDecode(targetJid);
    if (!decoded?.user) {
      this.logger.debug({ targetJid }, "Cannot heal Signal session: failed to decode JID");
      return false;
    }

    const sessionId = `${decoded.user}.${decoded.device || 0}`;
    const now = Date.now();
    const lastHeal = this.recentSessionHeals.get(sessionId) ?? 0;
    if (now - lastHeal < this.sessionHealCooldownMs) {
      this.logger.debug(
        { sessionId, targetJid, reason },
        "Skipping duplicate Signal session heal within cooldown window",
      );
      return false;
    }

    this.recentSessionHeals.set(sessionId, now);
    if (this.recentSessionHeals.size > 1000) {
      for (const [key, ts] of this.recentSessionHeals.entries()) {
        if (now - ts > this.sessionHealCooldownMs) {
          this.recentSessionHeals.delete(key);
        }
      }
    }

    // Invalidate stale Signal direct session ratchet keys
    try {
      await this.authState.keys.set({ session: { [sessionId]: null } });
    } catch (err) {
      this.logger.error({ err, sessionId }, "Failed to evict stale Signal session key");
    }

    // Invalidate sender key if group message
    const isGroup = remoteJid?.endsWith("@g.us") || (remoteJid && remoteJid !== targetJid);
    if (isGroup && remoteJid) {
      const senderKeyId = `${remoteJid}::${decoded.user}::${decoded.device || 0}`;
      try {
        await this.authState.keys.set({ "sender-key": { [senderKeyId]: null } });
      } catch (err) {
        this.logger.error({ err, senderKeyId }, "Failed to evict stale Signal sender key");
      }
    }

    // Unlock retry cache for this message to prevent permanent silence
    if (msgId) {
      if (
        "forceDel" in this.retryCounterCache &&
        typeof (this.retryCounterCache as { forceDel: (k: string) => void }).forceDel === "function"
      ) {
        (this.retryCounterCache as { forceDel: (k: string) => void }).forceDel(msgId);
      } else {
        this.retryCounterCache.del(msgId);
      }
    }

    // Pre-Key replenishment if pre-key error detected
    if (/pre[-]?key|missing_keys|bundle not found/i.test(reason)) {
      try {
        const sock = this.socket as
          | (WASocket & {
              uploadPreKeysToServerIfRequired?: () => Promise<void>;
              uploadPreKeys?: (count?: number) => Promise<void>;
            })
          | null;
        if (sock && typeof sock.uploadPreKeysToServerIfRequired === "function") {
          await sock.uploadPreKeysToServerIfRequired();
        } else if (sock && typeof sock.uploadPreKeys === "function") {
          await sock.uploadPreKeys(50);
        }
      } catch (err) {
        this.logger.warn({ err }, "Failed to replenish pre-keys during Signal self-healing");
      }
    }

    this.logger.warn(
      {
        remoteJid: remoteJid ?? targetJid,
        targetJid,
        sessionId,
        reason,
        msgId,
      },
      "Signal session desynchronization detected; self-healed session keys",
    );

    return true;
  }

  private async handleDecryptionFailure(webMsg: proto.IWebMessageInfo): Promise<void> {
    const stubError = webMsg.messageStubParameters?.[0] ?? "Decryption failure";
    const remoteJid = webMsg.key.remoteJid ?? "";
    const participant = webMsg.key.participant ?? undefined;
    const targetJid = participant ?? remoteJid;

    if (!targetJid) {
      return;
    }

    await this.healSignalSession(targetJid, remoteJid, stubError, webMsg.key.id ?? undefined);
  }

  private async resolveWaWebVersion(): Promise<WAVersion | undefined> {
    if (this.explicitVersion) {
      return this.explicitVersion;
    }

    if (!this.versionFetcher) {
      return undefined;
    }

    const now = Date.now();
    if (this.cachedVersion && this.cachedVersion.expiresAt > now) {
      return this.cachedVersion.version;
    }

    try {
      const fetched = await this.versionFetcher();
      if (fetched) {
        this.cachedVersion = {
          version: fetched,
          expiresAt: now + this.versionCacheTtlMs,
        };
        this.logger.info({ version: fetched }, "Resolved WA Web protocol version for Baileys");
        return fetched;
      }
    } catch (err) {
      this.logger.warn(
        { err },
        "Failed to resolve WA Web protocol version; falling back to Baileys default",
      );
    }

    return undefined;
  }

  private async fetchLatestWaWebVersionWithFallback(): Promise<WAVersion | undefined> {
    try {
      const waWeb = await fetchLatestWaWebVersion({ timeout: 5000 });
      if (waWeb.isLatest && Array.isArray(waWeb.version) && waWeb.version.length === 3) {
        return waWeb.version;
      }
      this.logger.warn(
        { err: waWeb.error },
        "fetchLatestWaWebVersion did not return latest revision; trying fetchLatestBaileysVersion",
      );
    } catch (err) {
      this.logger.warn(
        { err },
        "fetchLatestWaWebVersion threw; trying fetchLatestBaileysVersion fallback",
      );
    }

    try {
      const baileysLatest = await fetchLatestBaileysVersion({ timeout: 5000 });
      if (
        baileysLatest.isLatest &&
        Array.isArray(baileysLatest.version) &&
        baileysLatest.version.length === 3
      ) {
        return baileysLatest.version;
      }
    } catch (err) {
      this.logger.warn({ err }, "fetchLatestBaileysVersion fallback failed");
    }

    return undefined;
  }

  private normalizeJid(recipient: string): string {
    if (recipient.includes("@")) {
      return recipient;
    }
    const cleanNumber = recipient.replace(/\D/g, "");
    return `${cleanNumber}@s.whatsapp.net`;
  }

  private updateStatus(newStatus: EngineStatus): void {
    this.status = newStatus;
    for (const handler of this.statusHandlers) {
      try {
        handler(this.status);
      } catch (err) {
        this.logger.error({ err }, "Error in statusHandler callback");
      }
    }
  }
}
