import { performance } from "node:perf_hooks";
import { normalizeOutboundPayload } from "../dist/queues/outbound-worker.js";

function parseArgs(argv) {
  let mode = "canonical";
  let iters = 20000;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode" && argv[i + 1]) {
      mode = argv[i + 1];
      i += 1;
    } else if (arg === "--iters" && argv[i + 1]) {
      iters = Number.parseInt(argv[i + 1], 10);
      i += 1;
    }
  }
  if (mode !== "canonical" && mode !== "native") {
    throw new Error(`Invalid --mode "${mode}": expected "canonical" or "native"`);
  }
  if (!Number.isInteger(iters) || iters <= 0) {
    throw new Error(`Invalid --iters "${iters}": expected positive integer`);
  }
  return { mode, iters };
}

const CANONICAL_FIXTURES = [
  {
    phone_number: "5511999998888@c.us",
    content: "Hello from downstream gateway client",
    quote_id: "3EB0A1B2C3D4E5F6",
    uuid: "11111111-1111-4111-8111-111111111111",
    priority: "normal",
  },
  {
    phone_number: "5511988887777@c.us",
    content: "Check out this clip",
    media_url: "https://cdn.example.com/media/clip.mp4?token=fixture",
    media_mimetype: "video/mp4",
    priority: "urgent",
    retryCount: 1,
  },
  {
    phone_number: "5511977776666@g.us",
    is_sticker: true,
    media_base64: "UklGRhIAAABXRUJQVlA4TAYAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
    media_mimetype: "image/webp",
    sticker_name: "Pack",
    sticker_author: "Bot",
    audio_base64: "T2dnUwACAAAAAAAAAAA=",
    audio_mimetype: "audio/ogg; codecs=opus",
    audio_seconds: 3,
    priority: "low",
  },
  {
    number: "5511966665555",
    message: "Queued reminder message",
    mentions: ["5511911112222@s.whatsapp.net", "5511933334444@s.whatsapp.net"],
    source: "scheduler",
    retryCount: 0,
    lastError: "temporary timeout",
  },
];

const NATIVE_FIXTURES = [
  {
    id: "native-text-1",
    to: "5511999998888@s.whatsapp.net",
    type: "text",
    text: "Hello native outbound payload",
    quotedMessageId: null,
    priority: "urgent",
  },
  {
    id: "native-image-2",
    to: "5511988887777@s.whatsapp.net",
    type: "image",
    text: "Image caption",
    media: {
      mimeType: "image/jpeg",
      url: "https://cdn.example.com/media/photo.jpg",
      sizeBytes: 102400,
      caption: "Image caption",
    },
    priority: "normal",
    retryCount: 1,
  },
  {
    id: "native-sticker-3",
    to: "5511977776666@g.us",
    type: "sticker",
    media: {
      mimeType: "image/webp",
      data: "UklGRhIAAABXRUJQVlA4TAYAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
    },
    stickerAudio: {
      mimeType: "audio/ogg; codecs=opus",
      data: "T2dnUwACAAAAAAAAAAA=",
      seconds: 4,
    },
    stickerName: "Pack",
    stickerAuthor: "Bot",
    priority: "low",
  },
  {
    id: "native-mentions-4",
    to: "5511966665555@g.us",
    type: "text",
    text: "@5511911112222 ping",
    mentions: ["5511911112222@s.whatsapp.net"],
    sendAsDocument: false,
    retryCount: 0,
  },
];

const { mode, iters } = parseArgs(process.argv.slice(2));
const fixtures = mode === "canonical" ? CANONICAL_FIXTURES : NATIVE_FIXTURES;
const len = fixtures.length;

for (let i = 0; i < 500; i += 1) {
  normalizeOutboundPayload(fixtures[i % len]);
}

const start = performance.now();
for (let i = 0; i < iters; i += 1) {
  normalizeOutboundPayload(fixtures[i % len]);
}
const elapsedMs = performance.now() - start;

process.stdout.write(`METRIC:elapsed_ms=${elapsedMs.toFixed(3)}\n`);
