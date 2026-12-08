import {
  generateWAMessageFromContent,
  prepareWAMessageMedia,
  proto,
  type UserFacingSocketConfig,
  type WASocket,
} from "@whiskeysockets/baileys";
import type { Logger } from "pino";
import type { OutboundMessage } from "../contracts/messages.js";
import { resolveMediaDataPayload, validateWebpPayload } from "./baileys-mapper.js";

const PROTO_PATCH_SYMBOL = Symbol.for("baileys-wwebjs-failover.audioStickerProtoPatched");

const STICKER_FIELD_PREMIUM = 24;
const STICKER_FIELD_EMOJIS = 25;
const STICKER_FIELD_AUDIO_MESSAGE = 26;
const MESSAGE_FIELD_AUDIO_STICKER = 134;

export type StickerMessageWithAudio = proto.Message.IStickerMessage & {
  premium?: number | null;
  emojis?: string | null;
  audioMessage?: proto.Message.IAudioMessage | null;
};

export type MessageWithAudioSticker = proto.IMessage & {
  audioStickerMessage?:
    | (proto.Message.IFutureProofMessage & {
        message?: MessageWithAudioSticker | null;
      })
    | null;
  stickerMessage?: StickerMessageWithAudio | null;
  deviceSentMessage?:
    | (proto.Message.IDeviceSentMessage & {
        message?: MessageWithAudioSticker | null;
      })
    | null;
};

interface ProtobufReaderLike {
  readonly buf: Uint8Array;
  readonly pos: number;
  readonly len: number;
}

interface ProtobufWriterLike {
  uint32(value: number): ProtobufWriterLike;
  int32(value: number): ProtobufWriterLike;
  string(value: string): ProtobufWriterLike;
  fork(): ProtobufWriterLike;
  ldelim(): ProtobufWriterLike;
  finish(): Uint8Array;
}

interface PatchedCodecTarget<T> {
  encode: (message: T, writer?: ProtobufWriterLike) => ProtobufWriterLike;
  decode: (reader: Uint8Array | ProtobufReaderLike, length?: number) => T;
  fromObject: (object: Record<string, unknown>) => T;
  toObject: (message: T, options?: Record<string, unknown>) => Record<string, unknown>;
  verify: (message: Record<string, unknown>) => string | null;
}

function readVarint(buf: Uint8Array, start: number, end: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let pos = start;

  while (pos < end) {
    const byte = buf[pos] ?? 0;
    pos += 1;
    if (shift < 32) {
      result = (result | ((byte & 0x7f) << shift)) >>> 0;
    }
    if ((byte & 0x80) === 0) {
      return { value: result, next: pos };
    }
    shift += 7;
  }

  return { value: result, next: pos };
}

function skipWireField(buf: Uint8Array, pos: number, end: number, wireType: number): number {
  switch (wireType) {
    case 0:
      return readVarint(buf, pos, end).next;
    case 1:
      return Math.min(pos + 8, end);
    case 2: {
      const len = readVarint(buf, pos, end);
      return Math.min(len.next + len.value, end);
    }
    case 5:
      return Math.min(pos + 4, end);
    default:
      return end;
  }
}

function scanWireFields(
  buf: Uint8Array,
  start: number,
  end: number,
  onField: (fieldNumber: number, wireType: number, valueStart: number) => number | undefined,
): void {
  let pos = start;
  while (pos < end) {
    const tag = readVarint(buf, pos, end);
    pos = tag.next;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 7;
    if (fieldNumber === 0) {
      break;
    }

    const handledNext = onField(fieldNumber, wireType, pos);
    pos = handledNext !== undefined ? handledNext : skipWireField(buf, pos, end, wireType);
  }
}

function getReaderBounds(
  reader: Uint8Array | ProtobufReaderLike,
  length?: number,
): { buf: Uint8Array; start: number; end: number } {
  if (reader instanceof Uint8Array) {
    return {
      buf: reader,
      start: 0,
      end: length === undefined ? reader.byteLength : Math.min(length, reader.byteLength),
    };
  }
  const start = reader.pos;
  const end = length === undefined ? reader.len : Math.min(start + length, reader.len);
  return { buf: reader.buf, start, end };
}

function patchStickerMessageCodec(): void {
  const target = proto.Message
    .StickerMessage as unknown as PatchedCodecTarget<StickerMessageWithAudio>;
  const origEncode = target.encode;
  const origDecode = target.decode;
  const origFromObject = target.fromObject;
  const origToObject = target.toObject;
  const origVerify = target.verify;

  target.encode = function encode(message, writer) {
    const w = origEncode.call(this, message, writer);
    if (message.premium != null && Object.hasOwn(message, "premium")) {
      w.uint32((STICKER_FIELD_PREMIUM << 3) | 0).int32(message.premium);
    }
    if (message.emojis != null && Object.hasOwn(message, "emojis")) {
      w.uint32((STICKER_FIELD_EMOJIS << 3) | 2).string(message.emojis);
    }
    if (message.audioMessage != null && Object.hasOwn(message, "audioMessage")) {
      const audioEncoder = proto.Message.AudioMessage.encode as unknown as (
        msg: proto.Message.IAudioMessage,
        w: ProtobufWriterLike,
      ) => ProtobufWriterLike;
      audioEncoder(
        message.audioMessage,
        w.uint32((STICKER_FIELD_AUDIO_MESSAGE << 3) | 2).fork(),
      ).ldelim();
    }
    return w;
  };

  target.decode = function decode(reader, length) {
    const { buf, start, end } = getReaderBounds(reader, length);
    const decoded = origDecode.call(this, reader, length);

    scanWireFields(buf, start, end, (fieldNumber, wireType, valueStart) => {
      if (fieldNumber === STICKER_FIELD_PREMIUM && wireType === 0) {
        const parsed = readVarint(buf, valueStart, end);
        decoded.premium = parsed.value | 0;
        return parsed.next;
      }
      if (fieldNumber === STICKER_FIELD_EMOJIS && wireType === 2) {
        const len = readVarint(buf, valueStart, end);
        const sliceEnd = Math.min(len.next + len.value, end);
        decoded.emojis = Buffer.from(buf.subarray(len.next, sliceEnd)).toString("utf8");
        return sliceEnd;
      }
      if (fieldNumber === STICKER_FIELD_AUDIO_MESSAGE && wireType === 2) {
        const len = readVarint(buf, valueStart, end);
        const sliceEnd = Math.min(len.next + len.value, end);
        decoded.audioMessage = proto.Message.AudioMessage.decode(buf.subarray(len.next, sliceEnd));
        return sliceEnd;
      }
      return undefined;
    });

    return decoded;
  };

  target.fromObject = function fromObject(object) {
    const message = origFromObject.call(this, object);
    if (typeof object.premium === "number") {
      message.premium = object.premium | 0;
    }
    if (typeof object.emojis === "string") {
      message.emojis = object.emojis;
    }
    if (object.audioMessage != null && typeof object.audioMessage === "object") {
      message.audioMessage = proto.Message.AudioMessage.fromObject(
        object.audioMessage as Record<string, unknown>,
      );
    }
    return message;
  };

  target.toObject = function toObject(message, options) {
    const obj = origToObject.call(this, message, options);
    if (message.premium != null && Object.hasOwn(message, "premium")) {
      obj.premium = message.premium;
    }
    if (message.emojis != null && Object.hasOwn(message, "emojis")) {
      obj.emojis = message.emojis;
    }
    if (message.audioMessage != null && Object.hasOwn(message, "audioMessage")) {
      obj.audioMessage = proto.Message.AudioMessage.toObject(
        message.audioMessage as proto.Message.AudioMessage,
        options,
      );
    }
    return obj;
  };

  target.verify = function verify(message) {
    const baseErr = origVerify.call(this, message);
    if (baseErr) {
      return baseErr;
    }
    if (message.audioMessage != null && Object.hasOwn(message, "audioMessage")) {
      const audioErr = proto.Message.AudioMessage.verify(
        message.audioMessage as Record<string, unknown>,
      );
      if (audioErr) {
        return `audioMessage.${audioErr}`;
      }
    }
    return null;
  };
}

function patchMessageCodec(): void {
  const target = proto.Message as unknown as PatchedCodecTarget<MessageWithAudioSticker>;
  const origEncode = target.encode;
  const origDecode = target.decode;
  const origFromObject = target.fromObject;
  const origToObject = target.toObject;
  const origVerify = target.verify;

  target.encode = function encode(message, writer) {
    const w = origEncode.call(this, message, writer);
    if (message.audioStickerMessage != null && Object.hasOwn(message, "audioStickerMessage")) {
      const fpEncoder = proto.Message.FutureProofMessage.encode as unknown as (
        msg: proto.Message.IFutureProofMessage,
        w: ProtobufWriterLike,
      ) => ProtobufWriterLike;
      fpEncoder(
        message.audioStickerMessage,
        w.uint32((MESSAGE_FIELD_AUDIO_STICKER << 3) | 2).fork(),
      ).ldelim();
    }
    return w;
  };

  target.decode = function decode(reader, length) {
    const { buf, start, end } = getReaderBounds(reader, length);
    const decoded = origDecode.call(this, reader, length);

    scanWireFields(buf, start, end, (fieldNumber, wireType, valueStart) => {
      if (fieldNumber === MESSAGE_FIELD_AUDIO_STICKER && wireType === 2) {
        const len = readVarint(buf, valueStart, end);
        const sliceEnd = Math.min(len.next + len.value, end);
        decoded.audioStickerMessage = proto.Message.FutureProofMessage.decode(
          buf.subarray(len.next, sliceEnd),
        );
        return sliceEnd;
      }
      return undefined;
    });

    return decoded;
  };

  target.fromObject = function fromObject(object) {
    const message = origFromObject.call(this, object);
    if (object.audioStickerMessage != null && typeof object.audioStickerMessage === "object") {
      message.audioStickerMessage = proto.Message.FutureProofMessage.fromObject(
        object.audioStickerMessage as Record<string, unknown>,
      );
    }
    return message;
  };

  target.toObject = function toObject(message, options) {
    const obj = origToObject.call(this, message, options);
    if (message.audioStickerMessage != null && Object.hasOwn(message, "audioStickerMessage")) {
      obj.audioStickerMessage = proto.Message.FutureProofMessage.toObject(
        message.audioStickerMessage as proto.Message.FutureProofMessage,
        options,
      );
    }
    return obj;
  };

  target.verify = function verify(message) {
    const baseErr = origVerify.call(this, message);
    if (baseErr) {
      return baseErr;
    }
    if (message.audioStickerMessage != null && Object.hasOwn(message, "audioStickerMessage")) {
      const fpErr = proto.Message.FutureProofMessage.verify(
        message.audioStickerMessage as Record<string, unknown>,
      );
      if (fpErr) {
        return `audioStickerMessage.${fpErr}`;
      }
    }
    return null;
  };
}

/**
 * Idempotently extends Baileys' WAProto Message and StickerMessage codecs in-memory
 * to encode and decode WhatsApp sound stickers (Message field 134 -> StickerMessage field 26).
 *
 * INVARIANT: Baileys 6.7.x WAProto omits StickerMessage.audioMessage (26) and
 * Message.audioStickerMessage (134). Patching at runtime avoids mutating node_modules
 * while preserving full binary wire compatibility with WhatsApp Android/iOS clients.
 */
export function ensureAudioStickerProtoSupport(): void {
  const markerHolder = proto.Message as unknown as Record<symbol, boolean>;
  if (markerHolder[PROTO_PATCH_SYMBOL]) {
    return;
  }

  patchStickerMessageCodec();
  patchMessageCodec();
  markerHolder[PROTO_PATCH_SYMBOL] = true;
}

/**
 * Wraps a stickerMessage containing an embedded audioMessage into top-level field 134
 * (`audioStickerMessage` FutureProofMessage envelope) right before Signal encryption.
 *
 * INVARIANT: Baileys `relayMessage` inspects `message.stickerMessage` to set `<enc mediatype="sticker">`
 * BEFORE invoking `patchMessageBeforeSending`. Keeping `stickerMessage` at top level until this
 * hook runs preserves `mediatype="sticker"` on the stanza while emitting field 134 on the wire.
 */
export function wrapAudioStickerForSending(message: proto.IMessage): proto.IMessage {
  const typed = message as MessageWithAudioSticker;

  if (typed.stickerMessage?.audioMessage) {
    return {
      audioStickerMessage: {
        message: {
          stickerMessage: typed.stickerMessage,
        },
      },
      ...(typed.messageContextInfo ? { messageContextInfo: typed.messageContextInfo } : {}),
    } as proto.IMessage;
  }

  if (typed.deviceSentMessage?.message?.stickerMessage?.audioMessage) {
    return {
      ...typed,
      deviceSentMessage: {
        ...typed.deviceSentMessage,
        message: wrapAudioStickerForSending(typed.deviceSentMessage.message),
      },
    } as proto.IMessage;
  }

  return message;
}

export interface SendAudioStickerOptions {
  readonly logger: Logger;
  readonly mediaUploadTimeoutMs: number;
}

export interface SendAudioStickerResult {
  readonly messageId: string;
  readonly storedMessage: proto.IMessage;
}

/**
 * Uploads both the WebP sticker and the OGG/Opus audio track independently to WhatsApp's
 * media CDN, binds `audioMessage` into `stickerMessage`, and relays the composite message.
 */
export async function sendAudioStickerViaSocket(
  socket: WASocket,
  targetJid: string,
  content: OutboundMessage,
  options: SendAudioStickerOptions,
): Promise<SendAudioStickerResult> {
  if (!content.stickerAudio) {
    throw new Error("Cannot send audio sticker: stickerAudio metadata is missing");
  }

  ensureAudioStickerProtoSupport();

  const stickerPayload = resolveMediaDataPayload(content.media, content.type);
  validateWebpPayload(stickerPayload, content.media?.mimeType);

  const audioPayload = resolveMediaDataPayload(content.stickerAudio, "stickerAudio");
  if (Buffer.isBuffer(audioPayload) && audioPayload.length === 0) {
    throw new Error("Invalid stickerAudio payload: audio buffer is empty");
  }

  if (typeof socket.waUploadToServer !== "function" || typeof socket.relayMessage !== "function") {
    throw new Error(
      "Cannot send audio sticker: Baileys socket does not expose waUploadToServer and relayMessage",
    );
  }

  const baileysLogger = options.logger.child({
    component: "audio-sticker-upload",
  }) as unknown as NonNullable<UserFacingSocketConfig["logger"]>;

  const [stickerPrepared, audioPrepared] = await Promise.all([
    prepareWAMessageMedia(
      {
        sticker: stickerPayload,
        isAnimated: true,
      },
      {
        upload: socket.waUploadToServer,
        logger: baileysLogger,
        mediaUploadTimeoutMs: options.mediaUploadTimeoutMs,
      },
    ),
    prepareWAMessageMedia(
      {
        audio: audioPayload,
        mimetype: content.stickerAudio.mimeType || "audio/ogg; codecs=opus",
        ptt: false,
        ...(content.stickerAudio.seconds !== undefined
          ? { seconds: content.stickerAudio.seconds }
          : {}),
      },
      {
        upload: socket.waUploadToServer,
        logger: baileysLogger,
        mediaUploadTimeoutMs: options.mediaUploadTimeoutMs,
      },
    ),
  ]);

  if (!stickerPrepared.stickerMessage || !audioPrepared.audioMessage) {
    throw new Error("Failed to prepare encrypted sticker and audio media payloads");
  }

  const stickerWithAudio: StickerMessageWithAudio = {
    ...stickerPrepared.stickerMessage,
    isAnimated: true,
    audioMessage: audioPrepared.audioMessage,
  };

  const fullMsg = generateWAMessageFromContent(
    targetJid,
    { stickerMessage: stickerWithAudio } as proto.IMessage,
    {
      userJid: socket.user?.id ?? "",
    },
  );

  const messageId = fullMsg.key.id;
  const innerMessage = fullMsg.message;
  if (!messageId || !innerMessage) {
    throw new Error("Failed to generate WebMessageInfo for audio sticker");
  }

  await socket.relayMessage(targetJid, innerMessage, { messageId });

  return {
    messageId,
    storedMessage: innerMessage,
  };
}
