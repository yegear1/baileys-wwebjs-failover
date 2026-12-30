import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AuthenticationState,
  proto,
  type UserFacingSocketConfig,
  type WASocket,
} from "@whiskeysockets/baileys";
import { describe, expect, it, vi } from "vitest";
import {
  BaileysDriver,
  BaileysSendTimeoutError,
  BoundedRetryCounterCache,
  ensureAudioStickerProtoSupport,
  ensureSecureAuthDirectory,
  getBrazilianJidCandidate,
  type InboundMessage,
  installLibsignalLogFilter,
  type MessageWithAudioSticker,
  mapBaileysMessageToInbound,
  mapOutboundToBaileysContent,
  purgeAuthDirectory,
  restoreLibsignalLogFilter,
  type StickerMessageWithAudio,
  wrapAudioStickerForSending,
} from "../src/index.js";

class MockSocketEventEmitter extends EventEmitter {
  public process = vi.fn();
  public buffer = vi.fn();
  public flush = vi.fn();
  public createBufferedFunction = vi.fn();
}

function createMockSocket(options?: {
  groupMetadataMock?: ReturnType<typeof vi.fn>;
  onWhatsAppMock?: ReturnType<typeof vi.fn>;
}): {
  sock: WASocket;
  ev: MockSocketEventEmitter;
  sendMessageMock: ReturnType<typeof vi.fn>;
  sendPresenceUpdateMock: ReturnType<typeof vi.fn>;
  uploadPreKeysMock: ReturnType<typeof vi.fn>;
  endMock: ReturnType<typeof vi.fn>;
  groupMetadataMock: ReturnType<typeof vi.fn>;
  onWhatsAppMock: ReturnType<typeof vi.fn>;
} {
  const ev = new MockSocketEventEmitter();
  const sendMessageMock = vi.fn().mockResolvedValue({
    key: { id: "mock-wa-msg-id" },
  });
  const sendPresenceUpdateMock = vi.fn().mockResolvedValue(undefined);
  const uploadPreKeysMock = vi.fn().mockResolvedValue(undefined);
  const endMock = vi.fn();
  const groupMetadataMock =
    options?.groupMetadataMock ??
    vi.fn().mockResolvedValue({
      id: "123456789@g.us",
      participants: [
        { id: "5511888888888@s.whatsapp.net" },
        { id: "5511777777777@s.whatsapp.net" },
      ],
    });
  const onWhatsAppMock = options?.onWhatsAppMock ?? vi.fn().mockResolvedValue([]);

  const sock = {
    ev: ev as unknown as WASocket["ev"],
    user: { id: "bot-user:1@s.whatsapp.net" },
    sendMessage: sendMessageMock,
    sendPresenceUpdate: sendPresenceUpdateMock,
    uploadPreKeysToServerIfRequired: uploadPreKeysMock,
    uploadPreKeys: uploadPreKeysMock,
    groupMetadata: groupMetadataMock,
    onWhatsApp: onWhatsAppMock,
    end: endMock,
  } as unknown as WASocket;

  return {
    sock,
    ev,
    sendMessageMock,
    sendPresenceUpdateMock,
    uploadPreKeysMock,
    endMock,
    groupMetadataMock,
    onWhatsAppMock,
  };
}

describe("ensureSecureAuthDirectory & purgeAuthDirectory", () => {
  it("creates directory and enforces 0700 permissions", () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-test-"));
    const authPath = join(tempParent, "baileys-test");

    try {
      ensureSecureAuthDirectory(authPath);
      const stats = statSync(authPath);
      expect(stats.isDirectory()).toBe(true);
      // POSIX mode check (rwx------)
      if (process.platform !== "win32") {
        expect(stats.mode & 0o777).toBe(0o700);
      }
    } finally {
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("purges stale files and subdirectories while preserving mount root and 0700 permissions", () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-purge-test-"));
    const authPath = join(tempParent, "baileys-mount");

    try {
      ensureSecureAuthDirectory(authPath);
      const rootInodeBefore = statSync(authPath).ino;

      writeFileSync(join(authPath, "creds.json"), '{"noiseKey":"stale"}');
      writeFileSync(join(authPath, "app-state-sync-key-1.json"), "{}");
      mkdirSync(join(authPath, "nested-session"), { recursive: true });
      writeFileSync(join(authPath, "nested-session", "pre-key-1.json"), "{}");

      expect(readdirSync(authPath).length).toBe(3);

      purgeAuthDirectory(authPath);

      const statsAfter = statSync(authPath);
      expect(statsAfter.isDirectory()).toBe(true);
      expect(statsAfter.ino).toBe(rootInodeBefore);
      expect(readdirSync(authPath)).toEqual([]);
      if (process.platform !== "win32") {
        expect(statsAfter.mode & 0o777).toBe(0o700);
      }
    } finally {
      rmSync(tempParent, { recursive: true, force: true });
    }
  });
});

describe("Baileys Message Mapper", () => {
  it("maps simple conversation text message", () => {
    const inbound = mapBaileysMessageToInbound({
      key: {
        id: "msg-123",
        remoteJid: "5511999999999@s.whatsapp.net",
        fromMe: false,
      },
      messageTimestamp: 1700000000,
      message: {
        conversation: "Hello world!",
      },
    });

    expect(inbound).not.toBeNull();
    expect(inbound?.id).toBe("msg-123");
    expect(inbound?.type).toBe("text");
    expect(inbound?.textBody).toBe("Hello world!");
    expect(inbound?.senderJid).toBe("5511999999999@s.whatsapp.net");
    expect(inbound?.dedupHash).toBeDefined();
    expect(inbound?.dedupHash.length).toBe(64);
  });

  it("maps group message with participant as senderJid", () => {
    const inbound = mapBaileysMessageToInbound({
      key: {
        id: "group-msg-1",
        remoteJid: "123456789@g.us",
        participant: "5511888888888@s.whatsapp.net",
        fromMe: false,
      },
      messageTimestamp: 1700000010,
      message: {
        extendedTextMessage: {
          text: "Group message text",
        },
      },
    });

    expect(inbound?.senderJid).toBe("5511888888888@s.whatsapp.net");
    expect(inbound?.remoteJid).toBe("123456789@g.us");
    expect(inbound?.textBody).toBe("Group message text");
  });

  it("maps group message with groupParticipants when provided", () => {
    const participants = ["5511888888888@s.whatsapp.net", "5511777777777@s.whatsapp.net"];
    const inbound = mapBaileysMessageToInbound(
      {
        key: {
          id: "group-msg-parts",
          remoteJid: "123456789@g.us",
          participant: "5511888888888@s.whatsapp.net",
          fromMe: false,
        },
        messageTimestamp: 1700000010,
        message: {
          extendedTextMessage: {
            text: "!sorteio",
          },
        },
      },
      undefined,
      participants,
    );

    expect(inbound?.groupParticipants).toEqual(participants);
  });

  it("ensures direct messages do not include groupParticipants", () => {
    const inbound = mapBaileysMessageToInbound({
      key: {
        id: "dm-msg-1",
        remoteJid: "5511999999999@s.whatsapp.net",
        fromMe: false,
      },
      messageTimestamp: 1700000010,
      message: {
        conversation: "Hello in DM",
      },
    });

    expect(inbound?.groupParticipants).toBeUndefined();
    expect(inbound).not.toHaveProperty("groupParticipants");
  });

  it("maps image message with digest and caption", () => {
    const fileSha = new Uint8Array([1, 2, 3, 4, 5]);
    const inbound = mapBaileysMessageToInbound({
      key: {
        id: "img-msg-1",
        remoteJid: "5511999999999@s.whatsapp.net",
        fromMe: false,
      },
      messageTimestamp: 1700000020,
      message: {
        imageMessage: {
          mimetype: "image/jpeg",
          caption: "Photo caption",
          fileSha256: fileSha,
          fileLength: 1024,
        },
      },
    });

    expect(inbound?.type).toBe("image");
    expect(inbound?.textBody).toBe("Photo caption");
    expect(inbound?.media?.digest).toBe(Buffer.from(fileSha).toString("hex"));
    expect(inbound?.media?.sizeBytes).toBe(1024);
  });

  it("returns null for empty or keyless messages", () => {
    expect(
      mapBaileysMessageToInbound({
        key: undefined,
      } as unknown as Parameters<typeof mapBaileysMessageToInbound>[0]),
    ).toBeNull();
    expect(mapBaileysMessageToInbound({ key: { id: "1" } })).toBeNull();
  });

  it("maps outbound text message to Baileys content", () => {
    const content = mapOutboundToBaileysContent({
      to: "5511999999999@s.whatsapp.net",
      type: "text",
      text: "Test outbound text",
    });

    expect(content).toEqual({ text: "Test outbound text" });
  });

  it("maps outbound image message with media.url", () => {
    const content = mapOutboundToBaileysContent({
      to: "5511999999999@s.whatsapp.net",
      type: "image",
      text: "Look at this",
      media: {
        url: "https://example.com/image.png",
        mimeType: "image/png",
      },
    });

    expect(content).toEqual({
      image: { url: "https://example.com/image.png" },
      mimetype: "image/png",
      caption: "Look at this",
    });
  });

  it("throws when outbound media message lacks media.url", () => {
    expect(() =>
      mapOutboundToBaileysContent({
        to: "5511999999999@s.whatsapp.net",
        type: "image",
      }),
    ).toThrow("Outbound image message requires media.url");
  });
});

describe("BaileysDriver", () => {
  it("initializes in DISCONNECTED state", () => {
    const driver = new BaileysDriver();
    const status = driver.getStatus();

    expect(status.engine).toBe("baileys");
    expect(status.state).toBe("DISCONNECTED");
    expect(status.connected).toBe(false);
    expect(driver.getQrCode()).toBeUndefined();
  });

  it("manages connection lifecycle and pairing QR event", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-"));
    const authDir = join(tempParent, "creds");
    const { sock, ev } = createMockSocket();

    const saveCredsMock = vi.fn().mockResolvedValue(undefined);
    const authStateLoader = vi.fn().mockResolvedValue({
      state: {} as AuthenticationState,
      saveCreds: saveCredsMock,
    });
    const socketFactory = vi.fn().mockReturnValue(sock);

    const driver = new BaileysDriver({
      authDir,
      authStateLoader,
      socketFactory: socketFactory as unknown as (config: UserFacingSocketConfig) => WASocket,
    });

    const statusUpdates: string[] = [];
    driver.onStatusChange((status) => {
      statusUpdates.push(status.state);
    });

    try {
      await driver.connect();
      expect(driver.getStatus().state).toBe("CONNECTING");

      // Simulate QR emitted
      ev.emit("connection.update", { qr: "qr-raw-payload-string" });
      expect(driver.getStatus().state).toBe("PAIRING_QR_READY");
      expect(driver.getQrCode()).toBe("qr-raw-payload-string");

      // Simulate Connection open
      ev.emit("connection.update", { connection: "open" });
      expect(driver.getStatus().state).toBe("CONNECTED");
      expect(driver.getStatus().connected).toBe(true);
      expect(driver.getQrCode()).toBeUndefined();

      // Simulate Creds update
      ev.emit("creds.update");
      expect(saveCredsMock).toHaveBeenCalled();

      // Verify sequence of status updates
      expect(statusUpdates).toEqual(["CONNECTING", "PAIRING_QR_READY", "CONNECTED"]);
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("handles inbound messages from messages.upsert", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-upsert-"));
    const authDir = join(tempParent, "creds");
    const { sock, ev } = createMockSocket();

    const driver = new BaileysDriver({
      authDir,
      authStateLoader: vi.fn().mockResolvedValue({
        state: {} as AuthenticationState,
        saveCreds: vi.fn(),
      }),
      socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
        config: UserFacingSocketConfig,
      ) => WASocket,
    });

    const receivedMessages: string[] = [];
    driver.onMessage(async (msg) => {
      if (msg.textBody) {
        receivedMessages.push(msg.textBody);
      }
    });

    try {
      await driver.connect();

      ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          {
            key: {
              id: "upsert-msg-1",
              remoteJid: "5511999999999@s.whatsapp.net",
              fromMe: false,
            },
            messageTimestamp: 1700000050,
            message: {
              conversation: "Upsert incoming message",
            },
          },
        ],
      });

      expect(receivedMessages).toContain("Upsert incoming message");
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("sends message and returns receipt when connected", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-send-"));
    const authDir = join(tempParent, "creds");
    const { sock, ev, sendMessageMock } = createMockSocket();

    const driver = new BaileysDriver({
      authDir,
      authStateLoader: vi.fn().mockResolvedValue({
        state: {} as AuthenticationState,
        saveCreds: vi.fn(),
      }),
      socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
        config: UserFacingSocketConfig,
      ) => WASocket,
    });

    try {
      await driver.connect();
      // Set to connected
      ev.emit("connection.update", { connection: "open" });

      const receipt = await driver.sendMessage("5511999999999", {
        to: "5511999999999",
        type: "text",
        text: "Hello via Baileys",
      });

      expect(sendMessageMock).toHaveBeenCalledWith("5511999999999@s.whatsapp.net", {
        text: "Hello via Baileys",
      });
      expect(receipt.id).toBe("mock-wa-msg-id");
      expect(receipt.status).toBe("SENT");
      expect(receipt.to).toBe("5511999999999");
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("aborts with BaileysSendTimeoutError when socket sendMessage hangs beyond timeout", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-send-timeout-"));
    const authDir = join(tempParent, "creds");
    const { sock, ev } = createMockSocket();

    // Socket sendMessage hangs indefinitely
    sock.sendMessage = vi.fn().mockImplementation(() => new Promise(() => {}));

    const driver = new BaileysDriver({
      authDir,
      sendMessageTimeoutMs: 50,
      authStateLoader: vi.fn().mockResolvedValue({
        state: {} as AuthenticationState,
        saveCreds: vi.fn(),
      }),
      socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
        config: UserFacingSocketConfig,
      ) => WASocket,
    });

    try {
      await driver.connect();
      ev.emit("connection.update", { connection: "open" });

      await expect(
        driver.sendMessage("5511999999999", {
          to: "5511999999999",
          type: "text",
          text: "Will hang",
        }),
      ).rejects.toThrow(BaileysSendTimeoutError);
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("throws when sendMessage is called while disconnected", async () => {
    const driver = new BaileysDriver();
    await expect(
      driver.sendMessage("5511999999999", {
        to: "5511999999999",
        type: "text",
        text: "Hello",
      }),
    ).rejects.toThrow("Cannot send message: Baileys driver is not connected");
  });

  it("handles DisconnectReason.loggedOut by purging stale credentials and regenerating a fresh QR session", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-logout-"));
    const authDir = join(tempParent, "creds");
    const socket1 = createMockSocket();
    const socket2 = createMockSocket();

    let callIndex = 0;
    const socketFactory = vi.fn().mockImplementation(() => {
      callIndex += 1;
      return callIndex === 1 ? socket1.sock : socket2.sock;
    });

    const driver = new BaileysDriver({
      authDir,
      reconnectInitialDelayMs: 15,
      authStateLoader: vi.fn().mockResolvedValue({
        state: {} as AuthenticationState,
        saveCreds: vi.fn(),
      }),
      socketFactory: socketFactory as unknown as (config: UserFacingSocketConfig) => WASocket,
    });

    try {
      await driver.connect();
      writeFileSync(join(authDir, "creds.json"), '{"stale":true}');
      writeFileSync(join(authDir, "session-1.json"), '{"ratchet":true}');
      expect(readdirSync(authDir).length).toBe(2);

      socket1.ev.emit("connection.update", { connection: "open" });

      // Emit logout close event (statusCode 401)
      const error = Object.assign(new Error("Connection logged out"), {
        output: { statusCode: 401 },
      });
      socket1.ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error },
      });

      // Immediately purges stale credentials and enters UNPAIRED
      expect(driver.getStatus().state).toBe("UNPAIRED");
      expect(driver.getStatus().connected).toBe(false);
      expect(readdirSync(authDir)).toEqual([]);

      // Automatically re-initializes connect() to generate a fresh QR code
      await vi.waitFor(() => {
        expect(socketFactory).toHaveBeenCalledTimes(2);
      });

      socket2.ev.emit("connection.update", { qr: "fresh-regenerated-qr-token" });
      expect(driver.getStatus().state).toBe("PAIRING_QR_READY");
      expect(driver.getQrCode()).toBe("fresh-regenerated-qr-token");
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("returns normalized self JID stripping device suffixes", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-self-"));
    const authDir = join(tempParent, "creds");
    const { sock } = createMockSocket();

    const driver = new BaileysDriver({
      authDir,
      authStateLoader: vi.fn().mockResolvedValue({
        state: {} as AuthenticationState,
        saveCreds: vi.fn(),
      }),
      socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
        config: UserFacingSocketConfig,
      ) => WASocket,
    });

    try {
      expect(driver.getSelfJid()).toBeUndefined();
      await driver.connect();
      expect(driver.getSelfJid()).toBe("bot-user@s.whatsapp.net");
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("dispatches presence update through socket", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-presence-"));
    const authDir = join(tempParent, "creds");
    const { sock, ev, sendPresenceUpdateMock } = createMockSocket();

    const driver = new BaileysDriver({
      authDir,
      authStateLoader: vi.fn().mockResolvedValue({
        state: {} as AuthenticationState,
        saveCreds: vi.fn(),
      }),
      socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
        config: UserFacingSocketConfig,
      ) => WASocket,
    });

    try {
      await driver.connect();
      ev.emit("connection.update", { connection: "open" });

      await driver.sendPresence("5511999998888@s.whatsapp.net", "composing");
      expect(sendPresenceUpdateMock).toHaveBeenCalledWith(
        "composing",
        "5511999998888@s.whatsapp.net",
      );
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("schedules auto-reconnect on transient network drop and resets attempts upon open", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-reconnect-"));
    const authDir = join(tempParent, "creds");
    const { sock, ev } = createMockSocket();

    let connectCount = 0;
    const socketFactoryMock = vi.fn().mockImplementation(() => {
      connectCount += 1;
      return sock;
    });

    const driver = new BaileysDriver({
      authDir,
      reconnectInitialDelayMs: 10,
      reconnectMaxDelayMs: 50,
      reconnectMaxAttempts: 3,
      authStateLoader: vi.fn().mockResolvedValue({
        state: {} as AuthenticationState,
        saveCreds: vi.fn(),
      }),
      socketFactory: socketFactoryMock as unknown as (config: UserFacingSocketConfig) => WASocket,
    });

    try {
      await driver.connect();
      expect(connectCount).toBe(1);
      ev.emit("connection.update", { connection: "open" });
      expect(driver.getStatus().state).toBe("CONNECTED");

      // Transient disconnect with DisconnectReason.connectionLost (408)
      const transientErr = Object.assign(new Error("Connection lost"), {
        output: { statusCode: 408 },
      });
      ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: transientErr },
      });

      expect(driver.getStatus().state).toBe("DISCONNECTED");

      // Await automatic reconnect
      await vi.waitFor(() => {
        expect(connectCount).toBe(2);
      });

      // Confirm state resets on reconnect open
      ev.emit("connection.update", { connection: "open" });
      expect(driver.getStatus().state).toBe("CONNECTED");
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("cancels pending reconnect timer upon explicit disconnect()", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-cancel-reconnect-"));
    const authDir = join(tempParent, "creds");
    const { sock, ev } = createMockSocket();

    let connectCount = 0;
    const driver = new BaileysDriver({
      authDir,
      reconnectInitialDelayMs: 50,
      reconnectMaxAttempts: 3,
      authStateLoader: vi.fn().mockResolvedValue({
        state: {} as AuthenticationState,
        saveCreds: vi.fn(),
      }),
      socketFactory: vi.fn().mockImplementation(() => {
        connectCount += 1;
        return sock;
      }) as unknown as (config: UserFacingSocketConfig) => WASocket,
    });

    try {
      await driver.connect();
      expect(connectCount).toBe(1);
      ev.emit("connection.update", { connection: "open" });

      // Trigger transient drop
      const dropErr = Object.assign(new Error("Restart required"), {
        output: { statusCode: 515 },
      });
      ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: dropErr },
      });

      // Immediately execute explicit disconnect
      await driver.disconnect();
      expect(driver.getStatus().state).toBe("DISCONNECTED");

      // Wait longer than initial delay to ensure no reconnect fired
      await new Promise((r) => setTimeout(r, 70));
      expect(connectCount).toBe(1);
    } finally {
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("transitions to ERROR when auto-reconnect attempts are exhausted", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-exhausted-"));
    const authDir = join(tempParent, "creds");
    const { sock, ev } = createMockSocket();

    const driver = new BaileysDriver({
      authDir,
      reconnectInitialDelayMs: 5,
      reconnectMaxDelayMs: 10,
      reconnectMaxAttempts: 2,
      authStateLoader: vi.fn().mockResolvedValue({
        state: {} as AuthenticationState,
        saveCreds: vi.fn(),
      }),
      socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
        config: UserFacingSocketConfig,
      ) => WASocket,
    });

    try {
      await driver.connect();
      ev.emit("connection.update", { connection: "open" });

      const transientErr = Object.assign(new Error("Connection closed"), {
        output: { statusCode: 428 },
      });

      // Drop 1 -> schedules attempt 1
      ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: transientErr },
      });

      // Await auto-reconnect attempt 1
      await vi.waitFor(() => {
        expect(driver.getStatus().state).toBe("CONNECTING");
      });

      // Drop 2 -> attempts exhausted (reconnectMaxAttempts = 2) and transitions to ERROR
      ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: transientErr },
      });

      await vi.waitFor(() => {
        expect(driver.getStatus().state).toBe("ERROR");
        expect(driver.getStatus().error).toContain("Auto-reconnect failed after 2 attempts");
      });
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("recovers from ERROR state via cooldown reconnect and resets backoff attempts on open", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-cooldown-"));
    const authDir = join(tempParent, "creds");
    const { sock, ev } = createMockSocket();

    let connectCount = 0;
    const driver = new BaileysDriver({
      authDir,
      reconnectInitialDelayMs: 5,
      reconnectMaxDelayMs: 10,
      reconnectMaxAttempts: 1,
      reconnectCooldownMs: 25,
      authStateLoader: vi.fn().mockResolvedValue({
        state: {} as AuthenticationState,
        saveCreds: vi.fn(),
      }),
      socketFactory: vi.fn().mockImplementation(() => {
        connectCount += 1;
        return sock;
      }) as unknown as (config: UserFacingSocketConfig) => WASocket,
    });

    try {
      await driver.connect();
      expect(connectCount).toBe(1);
      ev.emit("connection.update", { connection: "open" });

      const transientErr = Object.assign(new Error("error in sending keep alive"), {
        output: { statusCode: 408 },
      });

      // Drop 1 -> schedules fast attempt 1
      ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: transientErr },
      });

      await vi.waitFor(() => {
        expect(connectCount).toBe(2);
      });

      // Drop 2 -> fast attempts exhausted (reconnectMaxAttempts = 1) -> ERROR
      ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: transientErr },
      });

      expect(driver.getStatus().state).toBe("ERROR");

      // Cooldown recovery should trigger a new connect() attempt after reconnectCooldownMs
      await vi.waitFor(() => {
        expect(connectCount).toBe(3);
      });

      // If still failing during cooldown, it returns to ERROR and schedules another cooldown
      ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: transientErr },
      });
      expect(driver.getStatus().state).toBe("ERROR");

      await vi.waitFor(() => {
        expect(connectCount).toBe(4);
      });

      // When network recovers, connection.open transitions to CONNECTED and resets reconnectAttempt
      ev.emit("connection.update", { connection: "open" });
      expect(driver.getStatus().state).toBe("CONNECTED");
      expect(driver.getStatus().connected).toBe(true);
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("does not schedule cooldown reconnect on permanent loggedOut (401) when autoPurgeOnLogout is false", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-no-cooldown-401-"));
    const authDir = join(tempParent, "creds");
    const { sock, ev } = createMockSocket();

    let connectCount = 0;
    const driver = new BaileysDriver({
      authDir,
      autoPurgeOnLogout: false,
      reconnectInitialDelayMs: 5,
      reconnectMaxAttempts: 1,
      reconnectCooldownMs: 15,
      authStateLoader: vi.fn().mockResolvedValue({
        state: {} as AuthenticationState,
        saveCreds: vi.fn(),
      }),
      socketFactory: vi.fn().mockImplementation(() => {
        connectCount += 1;
        return sock;
      }) as unknown as (config: UserFacingSocketConfig) => WASocket,
    });

    try {
      await driver.connect();
      expect(connectCount).toBe(1);
      ev.emit("connection.update", { connection: "open" });

      const logoutErr = Object.assign(new Error("Logged out"), {
        output: { statusCode: 401 },
      });
      ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: logoutErr },
      });

      expect(driver.getStatus().state).toBe("UNPAIRED");
      await new Promise((r) => setTimeout(r, 50));
      expect(connectCount).toBe(1);
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  describe("BoundedRetryCounterCache", () => {
    it("tracks retry counts and locks when reaching maxRetries without deletion", () => {
      const cache = new BoundedRetryCounterCache({ maxRetries: 3 });

      expect(cache.get("msg1")).toBeUndefined();
      cache.set("msg1", 1);
      expect(cache.get("msg1")).toBe(1);

      cache.del("msg1");
      expect(cache.get("msg1")).toBeUndefined();

      // Set to maxRetries
      cache.set("msg1", 3);
      expect(cache.get("msg1")).toBe(3);

      // Attempt deletion on maxRetries (Baileys behavior) should be ignored
      cache.del("msg1");
      expect(cache.get("msg1")).toBe(3);
    });

    it("flushes and clears on flushAll()", () => {
      const cache = new BoundedRetryCounterCache();
      cache.set("k1", 2);
      cache.set("k2", 3);

      cache.flushAll();
      expect(cache.get("k1")).toBeUndefined();
      expect(cache.get("k2")).toBeUndefined();
    });
  });

  describe("Inbound Media Buffer Download & Resilience", () => {
    it("automatically downloads media buffer and populates media.data as base64", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-media-"));
      const authDir = join(tempParent, "creds");
      const { sock, ev } = createMockSocket();
      const mockBuffer = Buffer.from("test image binary data");

      const mockDownloader = vi.fn().mockResolvedValue(mockBuffer);

      const driver = new BaileysDriver({
        authDir,
        mediaDownloader: mockDownloader,
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      const receivedMessages: unknown[] = [];
      driver.onMessage(async (msg) => {
        receivedMessages.push(msg);
      });

      try {
        await driver.connect();

        const fakeImageMsg = {
          key: {
            id: "msg-media-1",
            remoteJid: "120363410090219458@g.us",
            fromMe: false,
          },
          messageTimestamp: 1700000000,
          message: {
            imageMessage: {
              mimetype: "image/jpeg",
              caption: "Test photo",
              fileLength: 50,
            },
          },
        };

        ev.emit("messages.upsert", {
          messages: [fakeImageMsg],
          type: "notify",
        });

        await vi.waitFor(() => {
          expect(receivedMessages.length).toBe(1);
        });

        const received = receivedMessages[0] as {
          id: string;
          media?: { data?: string; mimeType: string };
        };
        expect(received.id).toBe("msg-media-1");
        expect(received.media).toBeDefined();
        expect(received.media?.data).toBe(mockBuffer.toString("base64"));
        expect(mockDownloader).toHaveBeenCalledTimes(1);
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("downloads media buffer from quotedMessage when replying with command !s", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-quoted-"));
      const authDir = join(tempParent, "creds");
      const { sock, ev } = createMockSocket();
      const mockStickerBuffer = Buffer.from("quoted sticker binary");

      const mockDownloader = vi.fn().mockResolvedValue(mockStickerBuffer);

      const driver = new BaileysDriver({
        authDir,
        mediaDownloader: mockDownloader,
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      const receivedMessages: unknown[] = [];
      driver.onMessage(async (msg) => {
        receivedMessages.push(msg);
      });

      try {
        await driver.connect();

        const fakeQuotedMsg = {
          key: {
            id: "cmd-sticker-1",
            remoteJid: "120363410090219458@g.us",
            fromMe: false,
          },
          messageTimestamp: 1700000000,
          message: {
            extendedTextMessage: {
              text: "!s",
              contextInfo: {
                stanzaId: "target-quoted-id",
                quotedMessage: {
                  imageMessage: {
                    mimetype: "image/png",
                    fileLength: 120,
                  },
                },
              },
            },
          },
        };

        ev.emit("messages.upsert", {
          messages: [fakeQuotedMsg],
          type: "notify",
        });

        await vi.waitFor(() => {
          expect(receivedMessages.length).toBe(1);
        });

        const received = receivedMessages[0] as {
          id: string;
          textBody?: string;
          media?: { data?: string; mimeType: string };
        };
        expect(received.id).toBe("cmd-sticker-1");
        expect(received.textBody).toBe("!s");
        expect(received.media).toBeDefined();
        expect(received.media?.data).toBe(mockStickerBuffer.toString("base64"));
        expect(mockDownloader).toHaveBeenCalledTimes(1);
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("resolves targetJid from bounded messageStore when sendReaction receives raw ID without remoteJid", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-reaction-"));
      const authDir = join(tempParent, "creds");
      const { sock, ev, sendMessageMock } = createMockSocket();

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      try {
        await driver.connect();
        ev.emit("connection.update", { connection: "open" });

        // Simulate incoming message to populate messageStore
        const incoming = {
          key: {
            id: "AC7E4D5CA9D30649B95CF1340EB8D5DB",
            remoteJid: "120363410090219458@g.us",
            fromMe: false,
          },
          messageTimestamp: 1700000000,
          message: {
            conversation: "!dl https://example.com/video",
          },
        };

        ev.emit("messages.upsert", {
          messages: [incoming],
          type: "notify",
        });

        // sendReaction without remoteJid parameter should look up targetJid from store
        await driver.sendReaction("AC7E4D5CA9D30649B95CF1340EB8D5DB", "⏳");

        expect(sendMessageMock).toHaveBeenCalledWith("120363410090219458@g.us", {
          react: {
            text: "⏳",
            key: {
              remoteJid: "120363410090219458@g.us",
              fromMe: false,
              id: "AC7E4D5CA9D30649B95CF1340EB8D5DB",
            },
          },
        });

        // getMessage callback returns stored message
        const retrieved = await driver.getMessage({
          id: "AC7E4D5CA9D30649B95CF1340EB8D5DB",
        });
        expect(retrieved?.conversation).toBe("!dl https://example.com/video");
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });
  });

  describe("Signal Decryption Healing & Session Recovery", () => {
    it("detects CIPHERTEXT stub with Bad MAC and evicts direct session key", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-test-"));
      const authDir = join(tempParent, "baileys-test");
      const { sock, ev } = createMockSocket();

      const keysSetMock = vi.fn().mockResolvedValue(undefined);
      const mockAuthState = {
        creds: {},
        keys: {
          get: vi.fn().mockResolvedValue({}),
          set: keysSetMock,
        },
      } as unknown as AuthenticationState;

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: mockAuthState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      const messageHandler = vi.fn();
      driver.onMessage(messageHandler);

      try {
        await driver.connect();

        const cipherStub = {
          key: {
            id: "msg-bad-mac-1",
            remoteJid: "5511999998888@s.whatsapp.net",
            fromMe: false,
          },
          messageTimestamp: 1700000000,
          messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
          messageStubParameters: ["Bad MAC"],
        };

        ev.emit("messages.upsert", {
          messages: [cipherStub],
          type: "notify",
        });

        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(keysSetMock).toHaveBeenCalledWith({
          session: {
            "5511999998888.0": null,
          },
        });
        expect(messageHandler).not.toHaveBeenCalled();
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("detects group message decryption failure and evicts both session and sender-key", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-test-"));
      const authDir = join(tempParent, "baileys-test");
      const { sock, ev } = createMockSocket();

      const keysSetMock = vi.fn().mockResolvedValue(undefined);
      const mockAuthState = {
        creds: {},
        keys: {
          get: vi.fn().mockResolvedValue({}),
          set: keysSetMock,
        },
      } as unknown as AuthenticationState;

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: mockAuthState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      try {
        await driver.connect();

        const groupStub = {
          key: {
            id: "grp-fail-1",
            remoteJid: "120363000000000000@g.us",
            participant: "5511888887777:2@s.whatsapp.net",
            fromMe: false,
          },
          messageTimestamp: 1700000000,
          messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
          messageStubParameters: ["SessionError: failed to decrypt"],
        };

        ev.emit("messages.upsert", {
          messages: [groupStub],
          type: "notify",
        });

        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(keysSetMock).toHaveBeenCalledWith({
          session: {
            "5511888887777.2": null,
          },
        });
        expect(keysSetMock).toHaveBeenCalledWith({
          "sender-key": {
            "120363000000000000@g.us::5511888887777::2": null,
          },
        });
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("replenishes pre-keys when decryption stub contains prekey error", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-test-"));
      const authDir = join(tempParent, "baileys-test");
      const { sock, ev, uploadPreKeysMock } = createMockSocket();

      const keysSetMock = vi.fn().mockResolvedValue(undefined);
      const mockAuthState = {
        creds: {},
        keys: {
          get: vi.fn().mockResolvedValue({}),
          set: keysSetMock,
        },
      } as unknown as AuthenticationState;

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: mockAuthState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      try {
        await driver.connect();

        const preKeyStub = {
          key: {
            id: "prekey-fail-1",
            remoteJid: "5511777776666@s.whatsapp.net",
            fromMe: false,
          },
          messageTimestamp: 1700000000,
          messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
          messageStubParameters: ["PreKey bundle not found for recipient"],
        };

        ev.emit("messages.upsert", {
          messages: [preKeyStub],
          type: "notify",
        });

        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(keysSetMock).toHaveBeenCalledWith({
          session: {
            "5511777776666.0": null,
          },
        });
        expect(uploadPreKeysMock).toHaveBeenCalled();
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("debounces consecutive failures for the same sessionId within cooldown window", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-test-"));
      const authDir = join(tempParent, "baileys-test");
      const { sock, ev } = createMockSocket();

      const keysSetMock = vi.fn().mockResolvedValue(undefined);
      const mockAuthState = {
        creds: {},
        keys: {
          get: vi.fn().mockResolvedValue({}),
          set: keysSetMock,
        },
      } as unknown as AuthenticationState;

      const driver = new BaileysDriver({
        authDir,
        sessionHealCooldownMs: 5000,
        authStateLoader: vi.fn().mockResolvedValue({
          state: mockAuthState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      try {
        await driver.connect();

        const stub1 = {
          key: { id: "burst-1", remoteJid: "5511999998888@s.whatsapp.net", fromMe: false },
          messageTimestamp: 1700000000,
          messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
          messageStubParameters: ["Bad MAC"],
        };
        const stub2 = {
          key: { id: "burst-2", remoteJid: "5511999998888@s.whatsapp.net", fromMe: false },
          messageTimestamp: 1700000001,
          messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
          messageStubParameters: ["Bad MAC"],
        };

        ev.emit("messages.upsert", { messages: [stub1, stub2], type: "notify" });
        await new Promise((resolve) => setTimeout(resolve, 10));

        // Exactly one session eviction should have happened
        expect(keysSetMock).toHaveBeenCalledTimes(1);
        expect(keysSetMock).toHaveBeenCalledWith({
          session: {
            "5511999998888.0": null,
          },
        });
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("unlocks retryCounterCache entry upon self-healing", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-test-"));
      const authDir = join(tempParent, "baileys-test");
      const { sock, ev } = createMockSocket();

      const retryCache = new BoundedRetryCounterCache({ maxRetries: 3 });
      retryCache.set("locked-msg-123", 3);
      // Standard del() preserves locked counter
      retryCache.del("locked-msg-123");
      expect(retryCache.get("locked-msg-123")).toBe(3);

      const keysSetMock = vi.fn().mockResolvedValue(undefined);
      const mockAuthState = {
        creds: {},
        keys: {
          get: vi.fn().mockResolvedValue({}),
          set: keysSetMock,
        },
      } as unknown as AuthenticationState;

      const driver = new BaileysDriver({
        authDir,
        retryCounterCache: retryCache,
        authStateLoader: vi.fn().mockResolvedValue({
          state: mockAuthState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      try {
        await driver.connect();

        const stub = {
          key: { id: "locked-msg-123", remoteJid: "5511999998888@s.whatsapp.net", fromMe: false },
          messageTimestamp: 1700000000,
          messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
          messageStubParameters: ["Bad MAC"],
        };

        ev.emit("messages.upsert", { messages: [stub], type: "notify" });
        await new Promise((resolve) => setTimeout(resolve, 10));

        // Self healing forceDel unlocked the cache
        expect(retryCache.get("locked-msg-123")).toBeUndefined();
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("does not heal when autoHealSignalSessions is disabled", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-test-"));
      const authDir = join(tempParent, "baileys-test");
      const { sock, ev } = createMockSocket();

      const keysSetMock = vi.fn().mockResolvedValue(undefined);
      const mockAuthState = {
        creds: {},
        keys: {
          get: vi.fn().mockResolvedValue({}),
          set: keysSetMock,
        },
      } as unknown as AuthenticationState;

      const driver = new BaileysDriver({
        authDir,
        autoHealSignalSessions: false,
        authStateLoader: vi.fn().mockResolvedValue({
          state: mockAuthState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      try {
        await driver.connect();

        const cipherStub = {
          key: { id: "msg-bad-mac-2", remoteJid: "5511999998888@s.whatsapp.net", fromMe: false },
          messageTimestamp: 1700000000,
          messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
          messageStubParameters: ["Bad MAC"],
        };

        ev.emit("messages.upsert", { messages: [cipherStub], type: "notify" });
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(keysSetMock).not.toHaveBeenCalled();
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("does not evict 1:1 session on group SenderKeyMessage Invalid signature! with explicit companion device", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-test-"));
      const authDir = join(tempParent, "baileys-test");
      const { sock, ev } = createMockSocket();

      const keysSetMock = vi.fn().mockResolvedValue(undefined);
      const mockAuthState = {
        creds: {},
        keys: {
          get: vi.fn().mockResolvedValue({}),
          set: keysSetMock,
        },
      } as unknown as AuthenticationState;

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: mockAuthState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      try {
        await driver.connect();

        ev.emit("messages.upsert", {
          messages: [
            {
              key: {
                id: "grp-sig-fail-70",
                remoteJid: "120363000000000000@g.us",
                participant: "123456789:70@lid",
                fromMe: false,
              },
              messageTimestamp: 1700000000,
              messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
              messageStubParameters: ["Invalid signature!"],
            },
          ],
          type: "notify",
        });

        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(keysSetMock).toHaveBeenCalledTimes(1);
        expect(keysSetMock).toHaveBeenCalledWith({
          "sender-key": {
            "120363000000000000@g.us::123456789::70": null,
          },
        });
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("does not evict 1:1 session.0 on group Invalid signature! when stub omits :device", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-test-"));
      const authDir = join(tempParent, "baileys-test");
      const { sock, ev } = createMockSocket();

      const keysSetMock = vi.fn().mockResolvedValue(undefined);
      const mockAuthState = {
        creds: {},
        keys: {
          get: vi.fn().mockResolvedValue({}),
          set: keysSetMock,
        },
      } as unknown as AuthenticationState;

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: mockAuthState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      try {
        await driver.connect();

        ev.emit("messages.upsert", {
          messages: [
            {
              key: {
                id: "grp-sig-fail-nodev",
                remoteJid: "120363000000000000@g.us",
                participant: "123456789@lid",
                fromMe: false,
              },
              messageTimestamp: 1700000000,
              messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
              messageStubParameters: ["Invalid signature!"],
            },
          ],
          type: "notify",
        });

        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(keysSetMock).toHaveBeenCalledTimes(1);
        expect(keysSetMock).toHaveBeenCalledWith({
          "sender-key": {
            "120363000000000000@g.us::123456789::0": null,
          },
        });
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("preserves real companion device captured pre-cleanMessage when decrypt log reports :70", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-test-"));
      const authDir = join(tempParent, "baileys-test");
      const { sock, ev } = createMockSocket();

      const keysSetMock = vi.fn().mockResolvedValue(undefined);
      const mockAuthState = {
        creds: {},
        keys: {
          get: vi.fn().mockResolvedValue({}),
          set: keysSetMock,
        },
      } as unknown as AuthenticationState;

      let capturedLogger: UserFacingSocketConfig["logger"] | undefined;
      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: mockAuthState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockImplementation((cfg: UserFacingSocketConfig) => {
          capturedLogger = cfg.logger;
          return sock;
        }) as unknown as (config: UserFacingSocketConfig) => WASocket,
      });

      try {
        await driver.connect();

        // Simulate Baileys decode-wa-message.js logging raw key.participant BEFORE cleanMessage strips :70
        capturedLogger?.error(
          {
            key: {
              id: "grp-sig-preclean-70",
              remoteJid: "120363000000000000@g.us",
              participant: "9988776655:70@lid",
            },
            err: new Error("Invalid signature!"),
          },
          "failed to decrypt message",
        );

        // Emit post-cleanMessage stub where :70 has been stripped
        ev.emit("messages.upsert", {
          messages: [
            {
              key: {
                id: "grp-sig-preclean-70",
                remoteJid: "120363000000000000@g.us",
                participant: "9988776655@lid",
                fromMe: false,
              },
              messageTimestamp: 1700000000,
              messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
              messageStubParameters: ["Invalid signature!"],
            },
          ],
          type: "notify",
        });

        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(keysSetMock).toHaveBeenCalledTimes(1);
        expect(keysSetMock).toHaveBeenCalledWith({
          "sender-key": {
            "120363000000000000@g.us::9988776655::70": null,
          },
        });
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("does not blindly evict session.0 for group non-SenderKey error when :device is omitted", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-test-"));
      const authDir = join(tempParent, "baileys-test");
      const { sock, ev } = createMockSocket();

      const keysSetMock = vi.fn().mockResolvedValue(undefined);
      const mockAuthState = {
        creds: {},
        keys: {
          get: vi.fn().mockResolvedValue({}),
          set: keysSetMock,
        },
      } as unknown as AuthenticationState;

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: mockAuthState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      try {
        await driver.connect();

        ev.emit("messages.upsert", {
          messages: [
            {
              key: {
                id: "grp-nosession-nodev",
                remoteJid: "120363000000000000@g.us",
                participant: "123456789@lid",
                fromMe: false,
              },
              messageTimestamp: 1700000000,
              messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
              messageStubParameters: ["No session record"],
            },
          ],
          type: "notify",
        });

        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(keysSetMock).not.toHaveBeenCalled();
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("scopes cooldown so group sender-key heal does not suppress subsequent 1:1 session heal", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-test-"));
      const authDir = join(tempParent, "baileys-test");
      const { sock, ev } = createMockSocket();

      const keysSetMock = vi.fn().mockResolvedValue(undefined);
      const mockAuthState = {
        creds: {},
        keys: {
          get: vi.fn().mockResolvedValue({}),
          set: keysSetMock,
        },
      } as unknown as AuthenticationState;

      const driver = new BaileysDriver({
        authDir,
        sessionHealCooldownMs: 5000,
        authStateLoader: vi.fn().mockResolvedValue({
          state: mockAuthState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      try {
        await driver.connect();

        // First: group SenderKeyMessage error
        ev.emit("messages.upsert", {
          messages: [
            {
              key: {
                id: "grp-sig-1",
                remoteJid: "120363000000000000@g.us",
                participant: "558688283077@s.whatsapp.net",
                fromMe: false,
              },
              messageTimestamp: 1700000000,
              messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
              messageStubParameters: ["Invalid signature!"],
            },
            {
              key: {
                id: "dm-badmac-1",
                remoteJid: "558688283077@s.whatsapp.net",
                fromMe: false,
              },
              messageTimestamp: 1700000001,
              messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
              messageStubParameters: ["Bad MAC"],
            },
          ],
          type: "notify",
        });

        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(keysSetMock).toHaveBeenNthCalledWith(1, {
          "sender-key": {
            "120363000000000000@g.us::558688283077::0": null,
          },
        });
        expect(keysSetMock).toHaveBeenNthCalledWith(2, {
          session: {
            "558688283077.0": null,
          },
        });
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("filters noisy libsignal plaintext session logs while preserving normal console output", () => {
      restoreLibsignalLogFilter();
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        expect(installLibsignalLogFilter()).toBe(true);
        expect(installLibsignalLogFilter()).toBe(false);

        console.info("Closing session:", { currentRatchet: {} });
        console.info("Opening session:", { indexInfo: {} });
        console.warn("Closing stale open session for new outgoing prekey bundle");
        console.info("Application info message");
        console.warn("Application warning message");

        expect(infoSpy).toHaveBeenCalledTimes(1);
        expect(infoSpy).toHaveBeenCalledWith("Application info message");
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith("Application warning message");
      } finally {
        restoreLibsignalLogFilter();
        infoSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });
  });

  describe("Recipient JID/LID Resolution on bad-request", () => {
    it("generates alternate Brazilian mobile JID candidates with and without the 9th digit", () => {
      expect(getBrazilianJidCandidate("5586995416560@s.whatsapp.net")).toBe(
        "558695416560@s.whatsapp.net",
      );
      expect(getBrazilianJidCandidate("558688283077@s.whatsapp.net")).toBe(
        "5586988283077@s.whatsapp.net",
      );
      expect(getBrazilianJidCandidate("120363000000000000@g.us")).toBeUndefined();
      expect(getBrazilianJidCandidate("123456789@lid")).toBeUndefined();
    });

    it("resolves alternate BR 8-digit JID via onWhatsApp on bad-request, retries once, and caches it", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-jid-res-"));
      const authDir = join(tempParent, "baileys-test");
      const onWhatsAppMock = vi.fn().mockResolvedValue([
        {
          jid: "558695416560@s.whatsapp.net",
          exists: true,
          lid: "111222333@lid",
        },
      ]);
      const { sock, ev, sendMessageMock } = createMockSocket({ onWhatsAppMock });

      const boomBadRequest = Object.assign(new Error("bad-request"), {
        data: 400,
        output: { statusCode: 500 },
      });

      sendMessageMock
        .mockRejectedValueOnce(boomBadRequest)
        .mockResolvedValueOnce({ key: { id: "sent-resolved-1" } })
        .mockResolvedValueOnce({ key: { id: "sent-cached-2" } });

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      try {
        await driver.connect();
        ev.emit("connection.update", { connection: "open" });

        const receipt1 = await driver.sendMessage("5586995416560", {
          to: "5586995416560",
          type: "text",
          text: "First attempt",
        });

        expect(receipt1.id).toBe("sent-resolved-1");
        expect(onWhatsAppMock).toHaveBeenCalledWith(
          "5586995416560@s.whatsapp.net",
          "558695416560@s.whatsapp.net",
        );
        expect(sendMessageMock).toHaveBeenNthCalledWith(1, "5586995416560@s.whatsapp.net", {
          text: "First attempt",
        });
        expect(sendMessageMock).toHaveBeenNthCalledWith(2, "558695416560@s.whatsapp.net", {
          text: "First attempt",
        });

        // Second send uses cached resolved JID immediately without hitting bad-request or onWhatsApp
        const receipt2 = await driver.sendMessage("5586995416560", {
          to: "5586995416560",
          type: "text",
          text: "Second attempt",
        });
        expect(receipt2.id).toBe("sent-cached-2");
        expect(onWhatsAppMock).toHaveBeenCalledTimes(1);
        expect(sendMessageMock).toHaveBeenNthCalledWith(3, "558695416560@s.whatsapp.net", {
          text: "Second attempt",
        });
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("falls back to LID returned by onWhatsApp when matching @s.whatsapp.net fails with bad-request", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-lid-res-"));
      const authDir = join(tempParent, "baileys-test");
      const onWhatsAppMock = vi.fn().mockResolvedValue([
        {
          jid: "558688283077@s.whatsapp.net",
          exists: true,
          lid: "444555666@lid",
        },
      ]);
      const { sock, ev, sendMessageMock } = createMockSocket({ onWhatsAppMock });

      const boomBadRequest = Object.assign(new Error("bad-request"), {
        data: 400,
        output: { statusCode: 500 },
      });

      sendMessageMock
        .mockRejectedValueOnce(boomBadRequest)
        .mockResolvedValueOnce({ key: { id: "sent-lid-1" } });

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      try {
        await driver.connect();
        ev.emit("connection.update", { connection: "open" });

        const receipt = await driver.sendMessage("558688283077@c.us", {
          to: "558688283077@c.us",
          type: "text",
          text: "Hello via LID",
        });

        expect(receipt.id).toBe("sent-lid-1");
        expect(sendMessageMock).toHaveBeenNthCalledWith(1, "558688283077@s.whatsapp.net", {
          text: "Hello via LID",
        });
        expect(sendMessageMock).toHaveBeenNthCalledWith(2, "444555666@lid", {
          text: "Hello via LID",
        });
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });
  });

  describe("Group Metadata Caching & Resolution", () => {
    it("enriches inbound group messages with groupParticipants from socket.groupMetadata", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-grp-"));
      const authDir = join(tempParent, "creds");
      const groupMetadataMock = vi.fn().mockResolvedValue({
        id: "12036302482394@g.us",
        participants: [
          { id: "5511999998888@s.whatsapp.net" },
          { id: "5511999997777@s.whatsapp.net" },
        ],
      });
      const { sock, ev } = createMockSocket({ groupMetadataMock });

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      try {
        await driver.connect();

        ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            {
              key: {
                id: "grp-msg-1",
                remoteJid: "12036302482394@g.us",
                participant: "5511999998888@s.whatsapp.net",
                fromMe: false,
              },
              messageTimestamp: 1700000000,
              message: {
                conversation: "!sorteio",
              },
            },
          ],
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(1);
        });

        expect(groupMetadataMock).toHaveBeenCalledWith("12036302482394@g.us");
        expect(received[0]?.groupParticipants).toEqual([
          "5511999998888@s.whatsapp.net",
          "5511999997777@s.whatsapp.net",
        ]);
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("does not fetch or attach groupParticipants for direct messages (@s.whatsapp.net / @lid)", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-dm-"));
      const authDir = join(tempParent, "creds");
      const groupMetadataMock = vi.fn();
      const { sock, ev } = createMockSocket({ groupMetadataMock });

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      try {
        await driver.connect();

        ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            {
              key: {
                id: "dm-msg-1",
                remoteJid: "5511999999999@s.whatsapp.net",
                fromMe: false,
              },
              messageTimestamp: 1700000000,
              message: {
                conversation: "Hello in DM",
              },
            },
            {
              key: {
                id: "lid-msg-1",
                remoteJid: "123456789@lid",
                fromMe: false,
              },
              messageTimestamp: 1700000001,
              message: {
                conversation: "Hello via LID",
              },
            },
          ],
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(2);
        });

        expect(groupMetadataMock).not.toHaveBeenCalled();
        expect(received[0]?.groupParticipants).toBeUndefined();
        expect(received[1]?.groupParticipants).toBeUndefined();
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("prevents duplicate socket metadata queries within the cache TTL window", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-cache-"));
      const authDir = join(tempParent, "creds");
      const groupMetadataMock = vi.fn().mockResolvedValue({
        id: "12036302482394@g.us",
        participants: [{ id: "5511999998888@s.whatsapp.net" }],
      });
      const { sock, ev } = createMockSocket({ groupMetadataMock });

      const driver = new BaileysDriver({
        authDir,
        groupMetadataCacheTtlMs: 5000,
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      try {
        await driver.connect();

        // Message 1
        ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            {
              key: {
                id: "grp-msg-1",
                remoteJid: "12036302482394@g.us",
                participant: "5511999998888@s.whatsapp.net",
                fromMe: false,
              },
              messageTimestamp: 1700000000,
              message: { conversation: "First message" },
            },
          ],
        });

        // Message 2 immediately after
        ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            {
              key: {
                id: "grp-msg-2",
                remoteJid: "12036302482394@g.us",
                participant: "5511999998888@s.whatsapp.net",
                fromMe: false,
              },
              messageTimestamp: 1700000002,
              message: { conversation: "Second message" },
            },
          ],
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(2);
        });

        expect(groupMetadataMock).toHaveBeenCalledTimes(1);
        expect(received[0]?.groupParticipants).toEqual(["5511999998888@s.whatsapp.net"]);
        expect(received[1]?.groupParticipants).toEqual(["5511999998888@s.whatsapp.net"]);
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("refetches group metadata after cache TTL expiration", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-expire-"));
      const authDir = join(tempParent, "creds");
      const groupMetadataMock = vi.fn().mockResolvedValue({
        id: "12036302482394@g.us",
        participants: [{ id: "5511999998888@s.whatsapp.net" }],
      });
      const { sock, ev } = createMockSocket({ groupMetadataMock });

      const driver = new BaileysDriver({
        authDir,
        groupMetadataCacheTtlMs: 30, // Short 30ms TTL
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      try {
        await driver.connect();

        ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            {
              key: {
                id: "grp-msg-1",
                remoteJid: "12036302482394@g.us",
                participant: "5511999998888@s.whatsapp.net",
                fromMe: false,
              },
              messageTimestamp: 1700000000,
              message: { conversation: "First message" },
            },
          ],
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(1);
        });
        expect(groupMetadataMock).toHaveBeenCalledTimes(1);

        // Wait past 30ms TTL
        await new Promise((resolve) => setTimeout(resolve, 50));

        ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            {
              key: {
                id: "grp-msg-2",
                remoteJid: "12036302482394@g.us",
                participant: "5511999998888@s.whatsapp.net",
                fromMe: false,
              },
              messageTimestamp: 1700000005,
              message: { conversation: "Second message after TTL" },
            },
          ],
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(2);
        });

        expect(groupMetadataMock).toHaveBeenCalledTimes(2);
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("gracefully swallows socket errors when fetching group metadata without crashing or stalling messages.upsert", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-err-"));
      const authDir = join(tempParent, "creds");
      const groupMetadataMock = vi.fn().mockRejectedValue(new Error("Rate limited: status 429"));
      const { sock, ev } = createMockSocket({ groupMetadataMock });

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      try {
        await driver.connect();

        ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            {
              key: {
                id: "grp-msg-fail",
                remoteJid: "12036302482394@g.us",
                participant: "5511999998888@s.whatsapp.net",
                fromMe: false,
              },
              messageTimestamp: 1700000000,
              message: { conversation: "!sorteio" },
            },
          ],
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(1);
        });

        expect(groupMetadataMock).toHaveBeenCalledWith("12036302482394@g.us");
        expect(received[0]?.id).toBe("grp-msg-fail");
        expect(received[0]?.groupParticipants).toBeUndefined();
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("falls back to stale cached participants when socket query fails on refresh", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "auth-baileys-stale-"));
      const authDir = join(tempParent, "creds");
      let callCount = 0;
      const groupMetadataMock = vi.fn().mockImplementation(async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            id: "12036302482394@g.us",
            participants: [{ id: "5511888888888@s.whatsapp.net" }],
          };
        }
        throw new Error("Socket disconnected unexpectedly");
      });
      const { sock, ev } = createMockSocket({ groupMetadataMock });

      const driver = new BaileysDriver({
        authDir,
        groupMetadataCacheTtlMs: 25,
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      try {
        await driver.connect();

        // 1. Initial success - caches participants
        ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            {
              key: {
                id: "msg-1",
                remoteJid: "12036302482394@g.us",
                participant: "5511888888888@s.whatsapp.net",
                fromMe: false,
              },
              messageTimestamp: 1700000000,
              message: { conversation: "msg 1" },
            },
          ],
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(1);
        });
        expect(received[0]?.groupParticipants).toEqual(["5511888888888@s.whatsapp.net"]);

        // Wait past TTL
        await new Promise((resolve) => setTimeout(resolve, 40));

        // 2. Next message after TTL - socket throws, falls back to stale cache
        ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            {
              key: {
                id: "msg-2",
                remoteJid: "12036302482394@g.us",
                participant: "5511888888888@s.whatsapp.net",
                fromMe: false,
              },
              messageTimestamp: 1700000010,
              message: { conversation: "msg 2" },
            },
          ],
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(2);
        });
        expect(callCount).toBe(2);
        // Stale cached data preserved!
        expect(received[1]?.groupParticipants).toEqual(["5511888888888@s.whatsapp.net"]);
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("logs structured diagnostic metadata for sticker, audioSticker, and futureProof messages before normalization", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "baileys-sticker-diag-"));
      const { sock, ev } = createMockSocket();
      const infoMock = vi.fn();
      const mockLogger = {
        info: infoMock,
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
        trace: vi.fn(),
        fatal: vi.fn(),
        child: vi.fn(),
      } as unknown as Parameters<typeof BaileysDriver.prototype.connect> extends never[]
        ? never
        : NonNullable<ConstructorParameters<typeof BaileysDriver>[0]>["logger"];

      const driver = new BaileysDriver({
        authDir: join(tempParent, "auth"),
        logger: mockLogger,
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
      });

      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      try {
        await driver.connect();

        ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            {
              key: {
                id: "sticker-diag-1",
                remoteJid: "5511999999999@s.whatsapp.net",
                fromMe: false,
              },
              messageTimestamp: 1700000020,
              message: {
                stickerMessage: {
                  url: "https://mmg.whatsapp.net/v/sticker.enc",
                  mimetype: "image/webp",
                  isAnimated: true,
                  isLottie: false,
                  jpegThumbnail: Buffer.from("huge-thumb-bytes"),
                  pngThumbnail: new Uint8Array([1, 2, 3, 4]),
                  fileSha256: new Uint8Array([10, 20, 30]),
                  audioMessage: {
                    url: "https://mmg.whatsapp.net/v/audio.enc",
                    mimetype: "audio/ogg; codecs=opus",
                    seconds: 3,
                  },
                },
                futureProofMessage: {
                  message: {
                    stickerPackMessage: {
                      name: "Audio Stickers",
                    },
                  },
                },
              },
            },
          ],
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(1);
        });

        const diagCall = infoMock.mock.calls.find(
          (call) => call[1] === "Inbound sticker/futureProof protobuf diagnostic",
        );
        expect(diagCall).toBeDefined();
        const payload = diagCall?.[0] as Record<string, unknown>;
        expect(payload.id).toBe("sticker-diag-1");
        expect(payload.remoteJid).toBe("5511999999999@s.whatsapp.net");
        expect(payload.msgKeys).toEqual(["stickerMessage", "futureProofMessage"]);
        expect(payload.stickerMessage).toEqual({
          url: "https://mmg.whatsapp.net/v/sticker.enc",
          mimetype: "image/webp",
          isAnimated: true,
          isLottie: false,
          fileSha256: "<Uint8Array(3)>",
          audioMessage: {
            url: "https://mmg.whatsapp.net/v/audio.enc",
            mimetype: "audio/ogg; codecs=opus",
            seconds: 3,
          },
        });
        expect(payload.futureProofMessage).toEqual({
          message: {
            stickerPackMessage: {
              name: "Audio Stickers",
            },
          },
        });
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });
  });

  describe("WA Web protocol version resolution", () => {
    it("resolves version via versionFetcher, caches it across reconnects, and invalidates cache on 405", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "baileys-version-test-"));
      const authDir = join(tempParent, "baileys-auth");
      const { sock, ev } = createMockSocket();
      const socketFactory = vi.fn().mockReturnValue(sock);
      const versionFetcher = vi
        .fn<() => Promise<[number, number, number] | undefined>>()
        .mockResolvedValueOnce([2, 3000, 1056918234])
        .mockResolvedValueOnce([2, 3000, 1056999999]);

      const driver = new BaileysDriver({
        authDir,
        socketFactory: socketFactory as unknown as (config: UserFacingSocketConfig) => WASocket,
        authStateLoader: async () => ({
          state: { creds: {}, keys: {} } as unknown as AuthenticationState,
          saveCreds: vi.fn().mockResolvedValue(undefined),
        }),
        versionFetcher,
        autoReconnect: false,
      });

      try {
        await driver.connect();
        expect(versionFetcher).toHaveBeenCalledTimes(1);
        expect(socketFactory).toHaveBeenLastCalledWith(
          expect.objectContaining({
            version: [2, 3000, 1056918234],
          }),
        );

        // Non-405 disconnect keeps cached version
        ev.emit("connection.update", {
          connection: "close",
          lastDisconnect: { error: { output: { statusCode: 500 }, message: "Transient" } },
        });
        await driver.connect();
        expect(versionFetcher).toHaveBeenCalledTimes(1);

        // 405 disconnect invalidates cached version
        ev.emit("connection.update", {
          connection: "close",
          lastDisconnect: { error: { output: { statusCode: 405 }, message: "Connection Failure" } },
        });
        await driver.connect();
        expect(versionFetcher).toHaveBeenCalledTimes(2);
        expect(socketFactory).toHaveBeenLastCalledWith(
          expect.objectContaining({
            version: [2, 3000, 1056999999],
          }),
        );
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("passes explicit version option without calling versionFetcher", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "baileys-explicit-version-"));
      const authDir = join(tempParent, "baileys-auth");
      const { sock } = createMockSocket();
      const socketFactory = vi.fn().mockReturnValue(sock);
      const versionFetcher = vi.fn();

      const driver = new BaileysDriver({
        authDir,
        socketFactory: socketFactory as unknown as (config: UserFacingSocketConfig) => WASocket,
        authStateLoader: async () => ({
          state: { creds: {}, keys: {} } as unknown as AuthenticationState,
          saveCreds: vi.fn().mockResolvedValue(undefined),
        }),
        version: [2, 3000, 1056000001],
        versionFetcher,
        autoReconnect: false,
      });

      try {
        await driver.connect();
        expect(versionFetcher).not.toHaveBeenCalled();
        expect(socketFactory).toHaveBeenCalledWith(
          expect.objectContaining({
            version: [2, 3000, 1056000001],
            syncFullHistory: false,
          }),
        );
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("flushes stalled Baileys event buffer when isBuffering remains true", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "baileys-buffer-flush-"));
      const authDir = join(tempParent, "baileys-auth");
      const { sock, ev } = createMockSocket();
      let buffering = true;
      (ev as unknown as { isBuffering: () => boolean }).isBuffering = () => buffering;
      const flushMock = vi.fn(() => {
        buffering = false;
        return true;
      });
      ev.flush = flushMock;

      const driver = new BaileysDriver({
        authDir,
        socketFactory: vi.fn().mockReturnValue(sock) as unknown as (
          config: UserFacingSocketConfig,
        ) => WASocket,
        authStateLoader: async () => ({
          state: { creds: {}, keys: {} } as unknown as AuthenticationState,
          saveCreds: vi.fn().mockResolvedValue(undefined),
        }),
        eventBufferFlushIntervalMs: 25,
        autoReconnect: false,
      });

      try {
        await driver.connect();
        ev.emit("connection.update", { connection: "open" });

        await vi.waitFor(
          () => {
            expect(flushMock).toHaveBeenCalledTimes(1);
          },
          { timeout: 1000 },
        );
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });
  });

  describe("Audio Sticker Protobuf & Outbound Dispatch", () => {
    it("patches WAProto codecs idempotently for StickerMessage.audioMessage (26) and Message.audioStickerMessage (134)", () => {
      ensureAudioStickerProtoSupport();
      ensureAudioStickerProtoSupport();

      const stickerPayload: StickerMessageWithAudio = {
        url: "https://mmg.whatsapp.net/v/sticker.enc",
        directPath: "/v/sticker.enc",
        mimetype: "image/webp",
        isAnimated: true,
        premium: 0,
        emojis: "🔊",
        audioMessage: {
          url: "https://mmg.whatsapp.net/v/audio.enc",
          directPath: "/v/audio.enc",
          mimetype: "audio/ogg; codecs=opus",
          ptt: false,
          seconds: 4,
        },
      };
      const rawMessage: MessageWithAudioSticker = {
        audioStickerMessage: {
          message: {
            stickerMessage: stickerPayload,
          },
        },
      };

      expect(proto.Message.verify(rawMessage as Record<string, unknown>)).toBeNull();
      const constructed = proto.Message.fromObject(rawMessage as Record<string, unknown>);
      const encoded = proto.Message.encode(constructed).finish();
      const rawDecoded = proto.Message.decode(encoded);
      const decoded = rawDecoded as MessageWithAudioSticker;

      const decodedSticker = decoded.audioStickerMessage?.message?.stickerMessage;
      expect(decodedSticker?.mimetype).toBe("image/webp");
      expect(decodedSticker?.isAnimated).toBe(true);
      expect(decodedSticker?.emojis).toBe("🔊");
      expect(decodedSticker?.audioMessage?.url).toBe("https://mmg.whatsapp.net/v/audio.enc");
      expect(decodedSticker?.audioMessage?.mimetype).toBe("audio/ogg; codecs=opus");
      expect(decodedSticker?.audioMessage?.seconds).toBe(4);
      expect(decodedSticker?.audioMessage?.ptt).toBe(false);

      const asObj = proto.Message.toObject(rawDecoded) as MessageWithAudioSticker;
      const objSticker = asObj.audioStickerMessage?.message?.stickerMessage;
      expect(objSticker?.audioMessage?.seconds).toBe(4);
    });

    it("wraps stickerMessage with audioMessage (direct and deviceSentMessage) into audioStickerMessage via wrapAudioStickerForSending", () => {
      const stickerWithAudio: StickerMessageWithAudio = {
        url: "https://mmg.whatsapp.net/v/sticker.enc",
        mimetype: "image/webp",
        isAnimated: true,
        audioMessage: {
          url: "https://mmg.whatsapp.net/v/audio.enc",
          mimetype: "audio/ogg; codecs=opus",
          seconds: 3,
        },
      };

      const wrappedDirect = wrapAudioStickerForSending({
        stickerMessage: stickerWithAudio,
      } as proto.IMessage) as MessageWithAudioSticker;
      expect(wrappedDirect.stickerMessage).toBeUndefined();
      expect(wrappedDirect.audioStickerMessage?.message?.stickerMessage).toEqual(stickerWithAudio);

      const wrappedDeviceSent = wrapAudioStickerForSending({
        deviceSentMessage: {
          destinationJid: "5511999999999@s.whatsapp.net",
          message: { stickerMessage: stickerWithAudio } as proto.IMessage,
        },
      } as proto.IMessage) as MessageWithAudioSticker;
      expect(
        wrappedDeviceSent.deviceSentMessage?.message?.audioStickerMessage?.message?.stickerMessage,
      ).toEqual(stickerWithAudio);

      const plainText = { conversation: "hello" } as proto.IMessage;
      expect(wrapAudioStickerForSending(plainText)).toBe(plainText);
    });

    it("uploads WebP sticker + OGG audio track and relays audioStickerMessage wire payload", async () => {
      const tempParent = mkdtempSync(join(tmpdir(), "baileys-audio-sticker-send-"));
      const authDir = join(tempParent, "creds");
      const { sock, ev } = createMockSocket();
      const uploadedTypes: string[] = [];
      const waUploadToServerMock = vi.fn(async (_filePath: string, opts: { mediaType: string }) => {
        uploadedTypes.push(opts.mediaType);
        return opts.mediaType === "sticker"
          ? {
              mediaUrl: "https://mmg.whatsapp.net/v/t62.15575-24/sticker.enc",
              directPath: "/v/t62.15575-24/sticker.enc",
            }
          : {
              mediaUrl: "https://mmg.whatsapp.net/v/t62.7117-24/audio.enc",
              directPath: "/v/t62.7117-24/audio.enc",
            };
      });
      const relayMessageMock = vi.fn().mockResolvedValue("relayed-audio-sticker-id");
      (sock as unknown as { waUploadToServer: unknown }).waUploadToServer = waUploadToServerMock;
      (sock as unknown as { relayMessage: unknown }).relayMessage = relayMessageMock;

      let capturedPatchHook:
        | ((msg: proto.IMessage) => proto.IMessage | Promise<proto.IMessage>)
        | undefined;
      const socketFactory = vi.fn((cfg: UserFacingSocketConfig) => {
        capturedPatchHook = cfg.patchMessageBeforeSending as typeof capturedPatchHook;
        return sock;
      });

      const driver = new BaileysDriver({
        authDir,
        authStateLoader: vi.fn().mockResolvedValue({
          state: {} as AuthenticationState,
          saveCreds: vi.fn(),
        }),
        socketFactory: socketFactory as unknown as (config: UserFacingSocketConfig) => WASocket,
      });

      try {
        await driver.connect();
        ev.emit("connection.update", { connection: "open" });

        const webpBuffer = Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 \x10\x00\x00\x00test");
        const oggBuffer = Buffer.from("OggS\x00\x02fake-opus-audio-payload");

        const receipt = await driver.sendMessage("5511999999999", {
          to: "5511999999999",
          type: "sticker",
          media: {
            mimeType: "image/webp",
            data: webpBuffer.toString("base64"),
          },
          stickerAudio: {
            mimeType: "audio/ogg; codecs=opus",
            data: oggBuffer.toString("base64"),
            seconds: 3,
          },
        });

        expect(receipt.status).toBe("SENT");
        expect(receipt.id).toBeTruthy();
        expect(uploadedTypes.sort()).toEqual(["audio", "sticker"]);
        expect(waUploadToServerMock).toHaveBeenCalledTimes(2);
        expect(relayMessageMock).toHaveBeenCalledTimes(1);

        const [relayedJid, relayedMsg, relayOpts] = relayMessageMock.mock.calls[0] as [
          string,
          MessageWithAudioSticker,
          { messageId: string },
        ];
        expect(relayedJid).toBe("5511999999999@s.whatsapp.net");
        expect(relayOpts.messageId).toBe(receipt.id);
        expect(relayedMsg.stickerMessage?.url).toBe(
          "https://mmg.whatsapp.net/v/t62.15575-24/sticker.enc",
        );
        expect(relayedMsg.stickerMessage?.isAnimated).toBe(true);
        expect(relayedMsg.stickerMessage?.audioMessage?.url).toBe(
          "https://mmg.whatsapp.net/v/t62.7117-24/audio.enc",
        );
        expect(relayedMsg.stickerMessage?.audioMessage?.mimetype).toBe("audio/ogg; codecs=opus");
        expect(relayedMsg.stickerMessage?.audioMessage?.ptt).toBe(false);
        expect(relayedMsg.stickerMessage?.audioMessage?.seconds).toBe(3);

        expect(capturedPatchHook).toBeDefined();
        const patchedForWire = await capturedPatchHook?.(relayedMsg);
        const wireBytes = proto.Message.encode(patchedForWire as proto.IMessage).finish();
        const wireDecoded = proto.Message.decode(wireBytes) as MessageWithAudioSticker;
        expect(wireDecoded.audioStickerMessage?.message?.stickerMessage?.audioMessage?.url).toBe(
          "https://mmg.whatsapp.net/v/t62.7117-24/audio.enc",
        );
      } finally {
        await driver.disconnect();
        rmSync(tempParent, { recursive: true, force: true });
      }
    });

    it("unwraps inbound audioStickerMessage when mapping to InboundMessage", () => {
      ensureAudioStickerProtoSupport();
      const inbound = mapBaileysMessageToInbound({
        key: {
          id: "inbound-audio-sticker-1",
          remoteJid: "5511999999999@s.whatsapp.net",
          fromMe: false,
        },
        messageTimestamp: 1700000100,
        message: {
          audioStickerMessage: {
            message: {
              stickerMessage: {
                url: "https://mmg.whatsapp.net/v/sticker.enc",
                mimetype: "image/webp",
                isAnimated: true,
                fileSha256: new Uint8Array([9, 8, 7]),
                audioMessage: {
                  url: "https://mmg.whatsapp.net/v/audio.enc",
                  mimetype: "audio/ogg; codecs=opus",
                  seconds: 2,
                },
              },
            },
          },
        } as unknown as proto.IMessage,
      });

      expect(inbound).not.toBeNull();
      expect(inbound?.type).toBe("sticker");
      expect(inbound?.media?.mimeType).toBe("image/webp");
      expect(inbound?.media?.digest).toBe("090807");
    });
  });
});
