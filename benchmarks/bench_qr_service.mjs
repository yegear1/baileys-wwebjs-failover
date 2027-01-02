import { performance } from "node:perf_hooks";
import { DefaultQrRenderer, QrService } from "../dist/http/qr-service.js";

function parseArgs(argv) {
  let mode = "poll";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--mode" && argv[i + 1]) {
      mode = argv[i + 1];
      i += 1;
    }
  }
  if (mode !== "poll" && mode !== "cold") {
    throw new Error(`Invalid --mode "${mode}": expected "poll" or "cold"`);
  }
  return { mode };
}

function makeToken(index, tag) {
  const suffix = String(index).padStart(4, "0");
  return `2@${tag}${suffix}ABCDEF1234567890ABCDEF1234567890,partB${suffix}==,partC${suffix}==,end${suffix}`;
}

function makeDriver(getQrCode) {
  return {
    name: "baileys",
    getStatus: () => ({ engine: "baileys", state: "PAIRING_QR_READY", connected: false }),
    getQrCode,
  };
}

const { mode } = parseArgs(process.argv.slice(2));
const qrService = new QrService(new DefaultQrRenderer());

// Single warmup render outside measured window
await qrService.getQrStatus(makeDriver(() => makeToken(0, "warmup")));

const start = performance.now();
if (mode === "poll") {
  // 10 rotated pairing tokens polled 20 times each (200 total /qr/* requests)
  for (let tokenIdx = 0; tokenIdx < 10; tokenIdx += 1) {
    const token = makeToken(tokenIdx, "poll");
    const driver = makeDriver(() => token);
    for (let poll = 0; poll < 20; poll += 1) {
      await qrService.getQrStatus(driver);
    }
  }
} else {
  // 100 distinct QR tokens rendered once each
  for (let tokenIdx = 0; tokenIdx < 100; tokenIdx += 1) {
    const token = makeToken(tokenIdx, "cold");
    await qrService.getQrStatus(makeDriver(() => token));
  }
}
const elapsedMs = performance.now() - start;

process.stdout.write(`METRIC:elapsed_ms=${elapsedMs.toFixed(3)}\n`);
