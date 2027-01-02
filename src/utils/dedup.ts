import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { InboundMessage } from "../contracts/messages.js";

/**
 * Normalizes a WhatsApp JID to its bare user form matching Baileys' jidNormalizedUser().
 *
 * INVARIANT: Implemented without importing @whiskeysockets/baileys so dedup helpers
 * avoid loading ~286 ms / ~38 MB RSS of socket/protocol code into cold-start paths.
 */
function normalizeJidUser(jid: string): string {
  const sepIdx = jid.indexOf("@");
  if (sepIdx < 0) return "";
  const server = jid.slice(sepIdx + 1);
  const userCombined = jid.slice(0, sepIdx);
  const colonIdx = userCombined.indexOf(":");
  const userAgent = colonIdx >= 0 ? userCombined.slice(0, colonIdx) : userCombined;
  const underscoreIdx = userAgent.indexOf("_");
  const user = underscoreIdx >= 0 ? userAgent.slice(0, underscoreIdx) : userAgent;
  const normalizedServer = server === "c.us" ? "s.whatsapp.net" : server;
  return `${user}@${normalizedServer}`;
}

export interface DedupHashInput {
  readonly remoteJid: string;
  readonly senderJid: string;
  readonly timestamp: number;
  readonly textBody?: string | null | undefined;
  readonly mediaDigest?: string | null | undefined;
}

/**
 * Normalizes raw media hash/digest from either engine to a canonical lowercase hex string.
 * Supports:
 * - Uint8Array (32-byte SHA-256 buffer, e.g. Baileys fileSha256)
 * - 64-character Hex string (e.g. Baileys / already normalized digests)
 * - 44-character Base64 string (32 bytes Base64-encoded, e.g. WWebJS msg.filehash / msg._data.filehash)
 */
export function normalizeMediaDigest(raw?: Uint8Array | string | null): string | undefined {
  if (!raw) return undefined;

  if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
    return Buffer.from(raw).toString("hex").toLowerCase();
  }

  const str = raw.trim();
  if (str.length === 0) return undefined;

  // 64-character hex string
  if (/^[0-9a-fA-F]{64}$/.test(str)) {
    return str.toLowerCase();
  }

  // 44-character base64 string (32 bytes with = padding or unpadded)
  if (/^[A-Za-z0-9+/]{43}=?$/.test(str) || /^[A-Za-z0-9+/]{44}$/.test(str)) {
    try {
      const buf = Buffer.from(str, "base64");
      if (buf.length === 32) {
        return buf.toString("hex").toLowerCase();
      }
    } catch {
      // ignore
    }
  }

  return str;
}

/**
 * Normalizes a Unix timestamp to seconds.
 * If the input is in milliseconds (> 1e11, approximately year 1973+ in ms),
 * it converts it to integer seconds.
 */
export function normalizeTimestampToSeconds(timestamp: number): number {
  if (timestamp > 100_000_000_000) {
    return Math.floor(timestamp / 1000);
  }
  return Math.floor(timestamp);
}

/**
 * Calculates the 10-second bucket for a given timestamp in seconds.
 */
export function calculateDedupBucket(timestampInSeconds: number): number {
  return Math.floor(timestampInSeconds / 10);
}

/**
 * Generates an SHA-256 deduplication hash for an inbound message.
 *
 * INVARIANT: Deduplication hash uses 10-second integer division bucket to absorb
 * cross-engine clock skew and network jitter between primary and standby companion sockets.
 * Formula: SHA256(remoteJid + senderJid + (textBody || mediaDigest) + floor(timestamp / 10))
 */
export function calculateDedupHash(input: DedupHashInput): string {
  const tsSeconds = normalizeTimestampToSeconds(input.timestamp);
  const bucket = calculateDedupBucket(tsSeconds);
  const content = (input.textBody ?? "").trim() || (input.mediaDigest ?? "").trim();
  const rawPayload = `${input.remoteJid}${input.senderJid}${content}${bucket}`;

  return createHash("sha256").update(rawPayload).digest("hex");
}

/**
 * Generates deduplication candidate hashes across a window of adjacent buckets.
 *
 * INVARIANT: Cross-device socket events arriving right on a 10s boundary (e.g. 9.9s vs 10.1s)
 * fall into adjacent buckets. Checking adjacent candidate hashes prevents split-brain duplicate
 * delivery during failover transitions.
 */
export function calculateDedupCandidateHashes(
  input: DedupHashInput,
  windowSkewSeconds = 5,
): string[] {
  const tsSeconds = normalizeTimestampToSeconds(input.timestamp);
  const buckets = new Set<number>([
    calculateDedupBucket(tsSeconds),
    calculateDedupBucket(tsSeconds - windowSkewSeconds),
    calculateDedupBucket(tsSeconds + windowSkewSeconds),
  ]);

  const content = (input.textBody ?? "").trim() || (input.mediaDigest ?? "").trim();
  const candidateHashes: string[] = [];

  for (const bucket of buckets) {
    const rawPayload = `${input.remoteJid}${input.senderJid}${content}${bucket}`;
    candidateHashes.push(createHash("sha256").update(rawPayload).digest("hex"));
  }

  return candidateHashes;
}

export interface InboundDedupCandidates {
  readonly primary: string;
  readonly candidates: string[];
}

function getComparableMessageId(message: InboundMessage, conversation: string): string | undefined {
  const id = message.id.trim();
  const envelope = /^(true|false)_([^@]+@[^_]+)_(.+?)(?:_[^_]+@[^_]+)?$/.exec(id);
  if (!envelope) return id || undefined;

  const [, fromMe, remoteJid, stanzaId] = envelope;
  if (
    !remoteJid ||
    fromMe !== String(message.fromMe) ||
    normalizeJidUser(remoteJid) !== conversation
  ) {
    return undefined;
  }
  return stanzaId;
}

export function getInboundDedupCandidates(
  message: InboundMessage,
  clockSkewSeconds: number,
): InboundDedupCandidates {
  const conversation = normalizeJidUser(message.remoteJid) || message.remoteJid;
  const id = getComparableMessageId(message, conversation);

  // INVARIANT: A known message ID takes precedence over content so repeated commands stay distinct.
  if (id) {
    const hash = createHash("sha256").update(JSON.stringify([conversation, message.fromMe, id]));
    const primary = `v2:id:${hash.digest("hex")}`;
    return { primary, candidates: [primary] };
  }

  const text = (message.textBody ?? "").trim();
  const mediaDigest = normalizeMediaDigest(message.media?.digest) ?? "";
  const sender = normalizeJidUser(message.senderJid) || message.senderJid;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([conversation, sender, message.fromMe, message.type, text, mediaDigest]))
    .digest("hex");
  const timestamp = normalizeTimestampToSeconds(message.timestamp);
  const primary = `v2:content:${fingerprint}:${timestamp}`;
  const candidates = [primary];

  // INVARIANT: Only the arrival's own second is written. Neighboring checks absorb clock skew
  // without extending an earlier event's lock into further windows.
  for (let offset = 1; offset <= clockSkewSeconds; offset++) {
    candidates.push(`v2:content:${fingerprint}:${timestamp - offset}`);
    candidates.push(`v2:content:${fingerprint}:${timestamp + offset}`);
  }

  return { primary, candidates };
}
