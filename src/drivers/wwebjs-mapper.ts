import type pkg from "whatsapp-web.js";
import type {
  InboundMessage,
  MediaAttachment,
  MessageType,
  OutboundMessage,
} from "../contracts/messages.js";
import {
  calculateDedupHash,
  normalizeMediaDigest,
  normalizeTimestampToSeconds,
} from "../utils/dedup.js";
import { loadWWebJSModule } from "./wwebjs-loader.js";

export interface WWebJSDownloadedMedia {
  readonly mimetype?: string;
  readonly data?: string;
  readonly filename?: string | null;
  readonly filesize?: number | null;
}

export interface WWebJSMessageLike {
  readonly id: {
    readonly id?: string;
    readonly _serialized?: string;
  };
  readonly from: string;
  readonly to?: string;
  readonly fromMe: boolean;
  readonly author?: string;
  readonly body?: string;
  readonly timestamp: number;
  readonly type: string;
  readonly hasMedia?: boolean;
  readonly mediaKey?: string;
  readonly filehash?: string;
  readonly _data?: {
    readonly filehash?: string;
    readonly mediaKey?: string;
    readonly size?: number;
  };
  readonly hasQuotedMsg?: boolean;
  readonly downloadMedia?: () => Promise<WWebJSDownloadedMedia | undefined>;
  readonly getQuotedMessage?: () => Promise<WWebJSMessageLike | undefined>;
  readonly duration?: string;
  readonly location?: {
    readonly latitude?: number;
    readonly longitude?: number;
    readonly description?: string;
  };
  readonly vCards?: string[];
  readonly getChat?: () => Promise<{
    readonly isGroup?: boolean;
    readonly participants?: Array<
      | {
          readonly id?: { readonly _serialized?: string; readonly user?: string } | string;
          readonly _serialized?: string;
        }
      | string
    >;
  }>;
}

export interface WWebJSSendPayload {
  readonly content: string | pkg.MessageMedia;
  readonly options?: {
    readonly caption?: string;
    readonly quotedMessageId?: string;
    readonly sendAudioAsVoice?: boolean;
    readonly sendMediaAsSticker?: boolean;
    readonly stickerName?: string;
    readonly stickerAuthor?: string;
    readonly mentions?: string[];
    readonly sendMediaAsDocument?: boolean;
  };
}

/**
 * Normalizes any WhatsApp JID to canonical format (@s.whatsapp.net for contacts, preserving @g.us).
 *
 * INVARIANT: Cross-engine deduplication hashing relies on identical JID strings.
 * WWebJS natively uses '@c.us' for contacts, whereas Baileys uses '@s.whatsapp.net'.
 * Normalizing '@c.us' to '@s.whatsapp.net' ensures identical deduplication hashes across engines.
 */
export function normalizeToCanonicalJid(jid: string): string {
  if (jid.endsWith("@c.us")) {
    return `${jid.slice(0, -5)}@s.whatsapp.net`;
  }
  if (jid.includes("@")) {
    return jid;
  }
  const cleanNumber = jid.replace(/\D/g, "");
  return `${cleanNumber}@s.whatsapp.net`;
}

/**
 * Normalizes canonical or raw recipient JID to WWebJS chat ID format (@c.us for contacts, @g.us for groups).
 */
export function toWWebJSChatId(jid: string): string {
  if (jid.endsWith("@s.whatsapp.net")) {
    return `${jid.slice(0, -15)}@c.us`;
  }
  if (jid.endsWith("@c.us") || jid.endsWith("@g.us") || jid.endsWith("@broadcast")) {
    return jid;
  }
  if (!jid.includes("@")) {
    const cleanNumber = jid.replace(/\D/g, "");
    return `${cleanNumber}@c.us`;
  }
  return jid;
}

/**
 * Maps WWebJS message type string to normalized domain MessageType.
 */
export function mapWWebJSTypeToMessageType(type: string): MessageType {
  switch (type) {
    case "chat":
      return "text";
    case "image":
      return "image";
    case "video":
      return "video";
    case "audio":
    case "ptt":
      return "audio";
    case "document":
      return "document";
    case "sticker":
      return "sticker";
    case "location":
      return "location";
    case "vcard":
    case "multi_vcard":
      return "contact";
    default:
      return "unknown";
  }
}

function extractWWebJSMediaAttachment(
  sourceMsg: WWebJSMessageLike,
  caption?: string,
): MediaAttachment | undefined {
  if (!sourceMsg.hasMedia) {
    return undefined;
  }

  const msgType = mapWWebJSTypeToMessageType(sourceMsg.type);
  const defaultMime =
    msgType === "image"
      ? "image/jpeg"
      : msgType === "video"
        ? "video/mp4"
        : msgType === "audio"
          ? "audio/ogg"
          : msgType === "sticker"
            ? "image/webp"
            : "application/octet-stream";

  const rawDigest =
    sourceMsg.filehash ??
    sourceMsg._data?.filehash ??
    sourceMsg.mediaKey ??
    sourceMsg._data?.mediaKey;
  const digest = normalizeMediaDigest(rawDigest);
  const sizeBytes =
    typeof sourceMsg._data?.size === "number" && sourceMsg._data.size >= 0
      ? sourceMsg._data.size
      : undefined;

  return {
    mimeType: defaultMime,
    digest,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(caption !== undefined ? { caption } : {}),
  };
}

/**
 * Maps WWebJS message to normalized InboundMessage DTO with dedup hash.
 *
 * INVARIANT: Inbound messages are mapped with canonical JID normalization and
 * 10-second bucket SHA-256 deduplication hashing to ensure zero duplicate delivery
 * across failover switches.
 */
export function mapWWebJSMessageToInbound(
  msg: WWebJSMessageLike,
  selfJid?: string,
  groupParticipants?: string[],
  quotedMsg?: WWebJSMessageLike,
): InboundMessage | null {
  const messageId = msg.id?.id ?? msg.id?._serialized;
  if (!messageId || !msg.from) {
    return null;
  }

  const remoteJid = normalizeToCanonicalJid(msg.from);
  const fromMe = Boolean(msg.fromMe);
  const senderJid = msg.author
    ? normalizeToCanonicalJid(msg.author)
    : fromMe
      ? selfJid
        ? normalizeToCanonicalJid(selfJid)
        : remoteJid
      : remoteJid;

  const timestamp = normalizeTimestampToSeconds(msg.timestamp);
  const type = mapWWebJSTypeToMessageType(msg.type);
  const textBody = msg.body && msg.body.length > 0 ? msg.body : undefined;

  // INVARIANT: If message is text quoting a media attachment (e.g. !s command replying
  // to a photo, video, or sticker), populate media metadata from the quoted message
  // to maintain parity with BaileysDriver.
  let media = extractWWebJSMediaAttachment(msg, textBody);
  if (!media && quotedMsg) {
    const quotedCaption = quotedMsg.body && quotedMsg.body.length > 0 ? quotedMsg.body : undefined;
    media = extractWWebJSMediaAttachment(quotedMsg, quotedCaption);
  }

  const dedupHash = calculateDedupHash({
    remoteJid,
    senderJid,
    timestamp,
    textBody,
    mediaDigest: media?.digest,
  });

  return {
    id: messageId,
    remoteJid,
    senderJid,
    fromMe,
    timestamp,
    type,
    textBody,
    media,
    dedupHash,
    ...(groupParticipants !== undefined ? { groupParticipants } : {}),
  };
}

/**
 * Maps OutboundMessage to WWebJS dispatch arguments.
 */
export async function mapOutboundToWWebJSContent(
  outbound: OutboundMessage,
): Promise<WWebJSSendPayload> {
  const caption = outbound.text ?? outbound.media?.caption;
  const quotedMessageId = outbound.quotedMessageId;
  const mentions =
    outbound.mentions && outbound.mentions.length > 0 ? outbound.mentions : undefined;

  if (outbound.type === "text") {
    const options =
      quotedMessageId !== undefined || mentions !== undefined
        ? {
            ...(quotedMessageId !== undefined ? { quotedMessageId } : {}),
            ...(mentions !== undefined ? { mentions } : {}),
          }
        : undefined;
    return {
      content: outbound.text ?? "",
      ...(options ? { options } : {}),
    };
  }

  const { MessageMedia } = await loadWWebJSModule();
  let mediaInstance: pkg.MessageMedia;

  if (outbound.media?.data) {
    let base64Data: string;
    if (typeof outbound.media.data === "string") {
      const parts = outbound.media.data.split(";base64,");
      base64Data = parts[1] ?? outbound.media.data;
    } else {
      base64Data = Buffer.from(outbound.media.data).toString("base64");
    }
    mediaInstance = new MessageMedia(
      outbound.media.mimeType || "image/jpeg",
      base64Data,
      outbound.media.filename ?? null,
      outbound.media.sizeBytes ?? null,
    );
  } else if (outbound.media?.url) {
    if (outbound.media.url.startsWith("data:")) {
      const [header, base64Data] = outbound.media.url.split(";base64,");
      if (!header || !base64Data) {
        throw new Error("Invalid base64 data URL provided for media");
      }
      const mime = header.replace(/^data:/, "");
      mediaInstance = new MessageMedia(
        mime || outbound.media.mimeType,
        base64Data,
        outbound.media.filename ?? null,
        outbound.media.sizeBytes ?? null,
      );
    } else {
      const fromUrlOptions: { filename?: string; unsafeMime?: boolean } = {
        unsafeMime: true,
      };
      if (outbound.media.filename !== undefined) {
        fromUrlOptions.filename = outbound.media.filename;
      }
      mediaInstance = await MessageMedia.fromUrl(outbound.media.url, fromUrlOptions);
    }
  } else {
    throw new Error(`Outbound ${outbound.type} message requires media.url`);
  }

  const isSticker = outbound.type === "sticker";
  const isDocument = outbound.type === "document" || Boolean(outbound.sendAsDocument);

  return {
    content: mediaInstance,
    options: {
      ...(caption !== undefined && !isSticker ? { caption } : {}),
      ...(quotedMessageId !== undefined ? { quotedMessageId } : {}),
      ...(outbound.type === "audio" ? { sendAudioAsVoice: true } : {}),
      ...(isSticker
        ? {
            sendMediaAsSticker: true,
            ...(outbound.stickerName ? { stickerName: outbound.stickerName } : {}),
            ...(outbound.stickerAuthor ? { stickerAuthor: outbound.stickerAuthor } : {}),
          }
        : {}),
      ...(isDocument ? { sendMediaAsDocument: true } : {}),
      ...(mentions !== undefined ? { mentions } : {}),
    },
  };
}
