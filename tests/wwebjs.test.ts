import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import pkg from "whatsapp-web.js";
import {
  DEFAULT_CHROMIUM_FLAGS,
  type InboundMessage,
  mapBaileysMessageToInbound,
  mapOutboundToWWebJSContent,
  mapWWebJSMessageToInbound,
  normalizeToCanonicalJid,
  type OutboundMessage,
  toWWebJSChatId,
  type WWebJSClientInterface,
  WWebJSDriver,
} from "../src/index.js";

const { MessageMedia } = pkg;

class MockWWebJSClient extends EventEmitter implements WWebJSClientInterface {
  public info = {
    wid: {
      _serialized: "bot-phone@c.us",
    },
  };

  public mockPid: number | undefined = 12345;
  public mockKilled = false;
  public autoEmitReady = true;

  public pupBrowser = {
    process: () => ({
      pid: this.mockPid,
      killed: this.mockKilled,
    }),
  };

  public initializeMock = vi.fn().mockResolvedValue(undefined);
  public destroyMock = vi.fn().mockImplementation(async () => {
    this.mockKilled = true;
  });
  public sendMessageMock = vi.fn().mockResolvedValue({
    id: { id: "sent-wweb-msg-id", _serialized: "false_target@c.us_sent-wweb-msg-id" },
  });
  public sendStateTypingMock = vi.fn().mockResolvedValue(undefined);
  public clearStateMock = vi.fn().mockResolvedValue(undefined);
  public sendPresenceAvailableMock = vi.fn().mockResolvedValue(undefined);

  public async getChatById(_chatId: string) {
    return {
      sendStateTyping: this.sendStateTypingMock,
      clearState: this.clearStateMock,
    };
  }

  public async sendPresenceAvailable(): Promise<void> {
    await this.sendPresenceAvailableMock();
  }

  public async initialize(): Promise<void> {
    await this.initializeMock();
    if (this.autoEmitReady) {
      queueMicrotask(() => this.emit("ready"));
    }
  }

  public async destroy(): Promise<void> {
    await this.destroyMock();
  }

  public async sendMessage(
    chatId: string,
    content: unknown,
    options?: unknown,
  ): Promise<{ id?: { id?: string; _serialized?: string } }> {
    return this.sendMessageMock(chatId, content, options);
  }
}

function createTestDriver(
  options: {
    mockClient?: MockWWebJSClient;
    teardownTimeoutMs?: number;
    readyTimeoutMs?: number;
    awaitReady?: boolean;
  } = {},
): {
  driver: WWebJSDriver;
  mockClient: MockWWebJSClient;
  cleanup: () => void;
} {
  const tempParent = mkdtempSync(join(tmpdir(), "wwebjs-unit-"));
  const authDir = join(tempParent, "auth");
  const mockClient = options.mockClient ?? new MockWWebJSClient();

  const driver = new WWebJSDriver({
    authDir,
    clientFactory: () => mockClient,
    ...(options.teardownTimeoutMs !== undefined
      ? { teardownTimeoutMs: options.teardownTimeoutMs }
      : {}),
    ...(options.readyTimeoutMs !== undefined ? { readyTimeoutMs: options.readyTimeoutMs } : {}),
    ...(options.awaitReady !== undefined ? { awaitReady: options.awaitReady } : {}),
  });

  const cleanup = () => {
    rmSync(tempParent, { recursive: true, force: true });
  };

  return { driver, mockClient, cleanup };
}

describe("JID Normalization & Conversion", () => {
  it("normalizes @c.us to canonical @s.whatsapp.net", () => {
    expect(normalizeToCanonicalJid("5511999999999@c.us")).toBe("5511999999999@s.whatsapp.net");
  });

  it("preserves group @g.us and broadcast JIDs", () => {
    expect(normalizeToCanonicalJid("123456789-987654@g.us")).toBe("123456789-987654@g.us");
    expect(normalizeToCanonicalJid("status@broadcast")).toBe("status@broadcast");
  });

  it("converts raw digits to canonical @s.whatsapp.net", () => {
    expect(normalizeToCanonicalJid("+55 (11) 99999-9999")).toBe("5511999999999@s.whatsapp.net");
  });

  it("converts canonical @s.whatsapp.net to WWebJS @c.us", () => {
    expect(toWWebJSChatId("5511999999999@s.whatsapp.net")).toBe("5511999999999@c.us");
    expect(toWWebJSChatId("5511999999999@c.us")).toBe("5511999999999@c.us");
    expect(toWWebJSChatId("123456789@g.us")).toBe("123456789@g.us");
    expect(toWWebJSChatId("5511999999999")).toBe("5511999999999@c.us");
  });
});

describe("Cross-Engine Deduplication Hash Invariant", () => {
  it("produces identical SHA-256 deduplication hashes across Baileys and WWebJS", () => {
    const timestampSec = 1700000000;
    const text = "Failover test message across engines";

    // Baileys format
    const baileysInbound = mapBaileysMessageToInbound({
      key: {
        id: "baileys-id-1",
        remoteJid: "5511999999999@s.whatsapp.net",
        fromMe: false,
      },
      messageTimestamp: timestampSec,
      message: {
        conversation: text,
      },
    });

    // WWebJS format
    const wwebjsInbound = mapWWebJSMessageToInbound({
      id: { id: "wwebjs-id-1", _serialized: "false_5511999999999@c.us_wwebjs-id-1" },
      from: "5511999999999@c.us",
      fromMe: false,
      timestamp: timestampSec,
      type: "chat",
      body: text,
    });

    expect(baileysInbound).not.toBeNull();
    expect(wwebjsInbound).not.toBeNull();
    expect(baileysInbound?.remoteJid).toBe(wwebjsInbound?.remoteJid);
    expect(baileysInbound?.senderJid).toBe(wwebjsInbound?.senderJid);
    expect(baileysInbound?.dedupHash).toBe(wwebjsInbound?.dedupHash);
    expect(wwebjsInbound?.dedupHash.length).toBe(64);
  });
});

describe("WWebJS Message Mapper", () => {
  it("maps text chat message", () => {
    const inbound = mapWWebJSMessageToInbound({
      id: { id: "msg-001" },
      from: "5511888888888@c.us",
      fromMe: false,
      timestamp: 1700000010,
      type: "chat",
      body: "Hello from standby!",
    });

    expect(inbound).not.toBeNull();
    expect(inbound?.id).toBe("msg-001");
    expect(inbound?.type).toBe("text");
    expect(inbound?.textBody).toBe("Hello from standby!");
    expect(inbound?.remoteJid).toBe("5511888888888@s.whatsapp.net");
    expect(inbound?.senderJid).toBe("5511888888888@s.whatsapp.net");
    expect(inbound?.fromMe).toBe(false);
  });

  it("maps group chat message with author as senderJid", () => {
    const inbound = mapWWebJSMessageToInbound({
      id: { id: "grp-001" },
      from: "123456789@g.us",
      author: "5511777777777@c.us",
      fromMe: false,
      timestamp: 1700000020,
      type: "chat",
      body: "Group announcement",
    });

    expect(inbound).not.toBeNull();
    expect(inbound?.remoteJid).toBe("123456789@g.us");
    expect(inbound?.senderJid).toBe("5511777777777@s.whatsapp.net");
    expect(inbound?.textBody).toBe("Group announcement");
    expect(inbound?.groupParticipants).toBeUndefined();
  });

  it("maps group chat message with groupParticipants when provided", () => {
    const participants = ["5511777777777@s.whatsapp.net", "5511888888888@s.whatsapp.net"];
    const inbound = mapWWebJSMessageToInbound(
      {
        id: { id: "grp-002" },
        from: "123456789@g.us",
        author: "5511777777777@c.us",
        fromMe: false,
        timestamp: 1700000020,
        type: "chat",
        body: "!sorteio",
      },
      undefined,
      participants,
    );

    expect(inbound?.groupParticipants).toEqual(participants);
  });

  it("ensures direct messages do not include groupParticipants", () => {
    const inbound = mapWWebJSMessageToInbound({
      id: { id: "msg-dm" },
      from: "5511888888888@c.us",
      fromMe: false,
      timestamp: 1700000010,
      type: "chat",
      body: "Hello in DM",
    });

    expect(inbound?.groupParticipants).toBeUndefined();
    expect(inbound).not.toHaveProperty("groupParticipants");
  });

  it("maps media messages (image, audio, document)", () => {
    const imageInbound = mapWWebJSMessageToInbound({
      id: { id: "img-001" },
      from: "5511999999999@c.us",
      fromMe: false,
      timestamp: 1700000030,
      type: "image",
      body: "Photo caption",
      hasMedia: true,
      mediaKey: "img-key-hash",
    });

    expect(imageInbound?.type).toBe("image");
    expect(imageInbound?.media?.mimeType).toBe("image/jpeg");
    expect(imageInbound?.media?.caption).toBe("Photo caption");
    expect(imageInbound?.media?.digest).toBe("img-key-hash");

    const audioInbound = mapWWebJSMessageToInbound({
      id: { id: "aud-001" },
      from: "5511999999999@c.us",
      fromMe: false,
      timestamp: 1700000040,
      type: "ptt",
      hasMedia: true,
    });

    expect(audioInbound?.type).toBe("audio");
    expect(audioInbound?.media?.mimeType).toBe("audio/ogg");
  });

  it("returns null for malformed or missing id messages", () => {
    expect(
      mapWWebJSMessageToInbound({
        id: {},
        from: "5511999999999@c.us",
        fromMe: false,
        timestamp: 1700000000,
        type: "chat",
      }),
    ).toBeNull();
  });
});

describe("Outbound Message Mapper", () => {
  it("maps outbound text message", async () => {
    const outbound: OutboundMessage = {
      to: "5511999999999@s.whatsapp.net",
      type: "text",
      text: "Test outbound text",
      quotedMessageId: "quote-123",
    };

    const payload = await mapOutboundToWWebJSContent(outbound);
    expect(payload.content).toBe("Test outbound text");
    expect(payload.options?.quotedMessageId).toBe("quote-123");
  });

  it("maps outbound media with base64 data URL", async () => {
    const outbound: OutboundMessage = {
      to: "5511999999999@s.whatsapp.net",
      type: "image",
      text: "Image with caption",
      media: {
        mimeType: "image/png",
        filename: "test.png",
        url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      },
    };

    const payload = await mapOutboundToWWebJSContent(outbound);
    expect(payload.content).toBeInstanceOf(MessageMedia);
    const media = payload.content as pkg.MessageMedia;
    expect(media.mimetype).toBe("image/png");
    expect(media.filename).toBe("test.png");
    expect(payload.options?.caption).toBe("Image with caption");
  });

  it("throws error for media outbound without url", async () => {
    const outbound: OutboundMessage = {
      to: "5511999999999@s.whatsapp.net",
      type: "image",
    };

    await expect(mapOutboundToWWebJSContent(outbound)).rejects.toThrow(
      "Outbound image message requires media.url",
    );
  });
});

describe("WWebJSDriver Lifecycle & Event Wiring", () => {
  it("initializes with DISCONNECTED status and default Chromium flags", () => {
    const driver = new WWebJSDriver();
    const status = driver.getStatus();

    expect(status.engine).toBe("wwebjs");
    expect(status.state).toBe("DISCONNECTED");
    expect(status.connected).toBe(false);
    expect(DEFAULT_CHROMIUM_FLAGS).toContain("--disable-dev-shm-usage");
    expect(DEFAULT_CHROMIUM_FLAGS).toContain("--no-sandbox");
  });

  it("enforces 0700 auth permissions on connect", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "wwebjs-auth-"));
    const authPath = join(tempParent, "wwebjs-test");
    const mockClient = new MockWWebJSClient();

    const driver = new WWebJSDriver({
      authDir: authPath,
      clientFactory: () => mockClient,
    });

    try {
      await driver.connect();
      const stats = statSync(authPath);
      expect(stats.isDirectory()).toBe(true);
      if (process.platform !== "win32") {
        expect(stats.mode & 0o777).toBe(0o700);
      }
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("handles QR, ready, authenticated, and battery status transitions", async () => {
    const mockClient = new MockWWebJSClient();
    mockClient.autoEmitReady = false;
    const { driver, cleanup } = createTestDriver({ mockClient, awaitReady: false });

    try {
      const statusChanges: string[] = [];
      driver.onStatusChange((s) => statusChanges.push(s.state));

      await driver.connect();
      expect(driver.getStatus().state).toBe("CONNECTING");

      // QR event
      mockClient.emit("qr", "wwebjs-pairing-qr-code");
      expect(driver.getStatus().state).toBe("PAIRING_QR_READY");
      expect(driver.getQrCode()).toBe("wwebjs-pairing-qr-code");

      // Authenticated event
      mockClient.emit("authenticated");

      // Ready event
      mockClient.emit("ready");
      expect(driver.getStatus().state).toBe("CONNECTED");
      expect(driver.getStatus().connected).toBe(true);
      expect(driver.getQrCode()).toBeUndefined();

      // Battery event
      mockClient.emit("change_battery", { battery: 85 });
      expect(driver.getStatus().batteryLevel).toBe(85);

      expect(statusChanges).toContain("PAIRING_QR_READY");
      expect(statusChanges).toContain("CONNECTED");
    } finally {
      await driver.disconnect();
      cleanup();
    }
  });

  it("handles auth_failure and disconnected events and purges invalidated LocalAuth profile data", async () => {
    const tempParent = mkdtempSync(join(tmpdir(), "wwebjs-logout-purge-"));
    const authDir = join(tempParent, "auth");
    const mockClient = new MockWWebJSClient();
    mockClient.autoEmitReady = false;

    const driver = new WWebJSDriver({
      authDir,
      clientFactory: () => mockClient,
      awaitReady: false,
    });

    try {
      await driver.connect();

      // Populate simulated LocalAuth profile directory & files inside authDir
      const sessionDir = join(authDir, "session", "Default");
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, "Cookies"), "stale-cookie-db");
      writeFileSync(join(authDir, "SingletonLock"), "stale-lock");
      expect(readdirSync(authDir).length).toBeGreaterThan(0);

      // Auth failure purges profile and transitions to UNPAIRED
      mockClient.emit("auth_failure", "Session invalid");
      expect(driver.getStatus().state).toBe("UNPAIRED");
      expect(driver.getStatus().connected).toBe(false);
      expect(driver.getStatus().error).toBe("Session invalid");
      expect(readdirSync(authDir)).toEqual([]);

      // Repopulate and test disconnected with LOGOUT
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, "Local State"), "{}");
      expect(readdirSync(authDir).length).toBe(1);

      mockClient.emit("disconnected", "LOGOUT");
      expect(driver.getStatus().state).toBe("UNPAIRED");
      expect(readdirSync(authDir)).toEqual([]);

      await vi.waitFor(() => {
        expect(mockClient.destroyMock).toHaveBeenCalled();
      });
    } finally {
      await driver.disconnect();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("forwards inbound messages to registered handler", async () => {
    const { driver, mockClient, cleanup } = createTestDriver();

    try {
      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      await driver.connect();

      mockClient.emit("message", {
        id: { id: "inbound-msg-999" },
        from: "5511999999999@c.us",
        fromMe: false,
        timestamp: 1700000050,
        type: "chat",
        body: "Testing inbound forward",
      });

      expect(received.length).toBe(1);
      expect(received[0]?.id).toBe("inbound-msg-999");
      expect(received[0]?.remoteJid).toBe("5511999999999@s.whatsapp.net");
      expect(received[0]?.textBody).toBe("Testing inbound forward");
    } finally {
      await driver.disconnect();
      cleanup();
    }
  });

  it("sends message successfully when connected", async () => {
    const { driver, mockClient, cleanup } = createTestDriver();

    try {
      await driver.connect();
      mockClient.emit("ready");

      const receipt = await driver.sendMessage("5511999999999@s.whatsapp.net", {
        to: "5511999999999@s.whatsapp.net",
        type: "text",
        text: "Test dispatch",
      });

      expect(receipt.status).toBe("SENT");
      expect(receipt.to).toBe("5511999999999@s.whatsapp.net");
      expect(receipt.id).toBe("sent-wweb-msg-id");
      expect(mockClient.sendMessageMock).toHaveBeenCalledWith(
        "5511999999999@c.us",
        "Test dispatch",
        undefined,
      );
    } finally {
      await driver.disconnect();
      cleanup();
    }
  });

  it("throws error when sending while disconnected", async () => {
    const driver = new WWebJSDriver();
    await expect(
      driver.sendMessage("5511999999999@s.whatsapp.net", {
        to: "5511999999999@s.whatsapp.net",
        type: "text",
        text: "Should fail",
      }),
    ).rejects.toThrow("Cannot send message: WWebJS driver is not connected");
  });
});

describe("Container Process Hygiene & Teardown", () => {
  it("destroys client and terminates process gracefully", async () => {
    const { driver, mockClient, cleanup } = createTestDriver();

    try {
      await driver.connect();
      mockClient.emit("ready");

      await driver.disconnect();

      expect(mockClient.destroyMock).toHaveBeenCalled();
      expect(driver.getStatus().state).toBe("DISCONNECTED");
      expect(driver.getStatus().connected).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("escalates to SIGKILL if client.destroy() hangs or process survives", async () => {
    const mockClient = new MockWWebJSClient();
    mockClient.mockKilled = false;
    mockClient.mockPid = 99999;
    mockClient.destroyMock = vi.fn().mockImplementation(async () => {
      // Simulate hanging destroy
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    const { driver, cleanup } = createTestDriver({
      mockClient,
      teardownTimeoutMs: 10,
    });

    try {
      await driver.connect();
      await driver.disconnect();

      expect(killSpy).toHaveBeenCalledWith(expect.any(Number), "SIGKILL");
    } finally {
      killSpy.mockRestore();
      cleanup();
    }
  });

  it("returns self JID from client info when connected", async () => {
    const { driver, cleanup } = createTestDriver();
    try {
      expect(driver.getSelfJid()).toBeUndefined();
      await driver.connect();
      expect(driver.getSelfJid()).toBe("bot-phone@c.us");
    } finally {
      cleanup();
    }
  });

  it("dispatches composing and paused presence via chat state", async () => {
    const { driver, mockClient, cleanup } = createTestDriver();
    try {
      await driver.connect();
      mockClient.emit("ready");

      await driver.sendPresence("5511999998888@c.us", "composing");
      expect(mockClient.sendStateTypingMock).toHaveBeenCalled();

      await driver.sendPresence("5511999998888@c.us", "paused");
      expect(mockClient.clearStateMock).toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("passes executablePath to clientFactory puppeteer options when provided or set in env", async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    const tempParent = mkdtempSync(join(tmpdir(), "wwebjs-exec-"));
    const mockClient = new MockWWebJSClient();

    const driver = new WWebJSDriver({
      authDir: join(tempParent, "auth"),
      executablePath: "/usr/bin/custom-chromium",
      clientFactory: (opts) => {
        capturedOptions = opts as unknown as Record<string, unknown>;
        return mockClient;
      },
    });

    try {
      await driver.connect();
      expect(capturedOptions).toBeDefined();
      const puppeteerOpts = capturedOptions?.puppeteer as Record<string, unknown>;
      expect(puppeteerOpts?.executablePath).toBe("/usr/bin/custom-chromium");
    } finally {
      rmSync(tempParent, { recursive: true, force: true });
    }
  });

  it("connect() awaits 'ready' event before resolving to ensure genuine readiness", async () => {
    const mockClient = new MockWWebJSClient();
    mockClient.autoEmitReady = false;

    const { driver, cleanup } = createTestDriver({ mockClient, readyTimeoutMs: 200 });

    try {
      let isReadyBeforeConnectFinished = false;
      const connectPromise = driver.connect().then(() => {
        isReadyBeforeConnectFinished = driver.getStatus().connected;
      });

      // Simulate asynchronous ready event after 20ms
      setTimeout(() => {
        mockClient.emit("ready");
      }, 20);

      await connectPromise;

      expect(isReadyBeforeConnectFinished).toBe(true);
      expect(driver.getStatus().state).toBe("CONNECTED");
      expect(driver.getStatus().connected).toBe(true);
    } finally {
      await driver.disconnect();
      cleanup();
    }
  });

  it("connect() times out when 'ready' event is not received within readyTimeoutMs", async () => {
    const mockClient = new MockWWebJSClient();
    mockClient.autoEmitReady = false; // Never emits ready

    const { driver, cleanup } = createTestDriver({ mockClient, readyTimeoutMs: 50 });

    try {
      await expect(driver.connect()).rejects.toThrow(
        "WWebJS connect timed out waiting for 'ready' event after 50ms",
      );
      expect(driver.getStatus().state).toBe("ERROR");
      expect(driver.getStatus().connected).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("connect() rejects immediately when auth_failure is emitted during connect wait", async () => {
    const mockClient = new MockWWebJSClient();
    mockClient.autoEmitReady = false;

    const { driver, cleanup } = createTestDriver({ mockClient, readyTimeoutMs: 200 });

    try {
      const connectPromise = driver.connect();
      setTimeout(() => {
        mockClient.emit("auth_failure", "Bad companion token");
      }, 10);

      await expect(connectPromise).rejects.toThrow(
        "WWebJS authentication failed: Bad companion token",
      );
      expect(driver.getStatus().state).toBe("ERROR");
    } finally {
      cleanup();
    }
  });

  it("supports multiple statusHandlers and messageHandlers without clobbering", async () => {
    const { driver, mockClient, cleanup } = createTestDriver();

    try {
      const statusLog1: string[] = [];
      const statusLog2: string[] = [];
      driver.onStatusChange((s) => statusLog1.push(s.state));
      driver.onStatusChange((s) => statusLog2.push(s.state));

      const messages1: string[] = [];
      const messages2: string[] = [];
      driver.onMessage(async (msg) => {
        messages1.push(msg.id);
      });
      driver.onMessage(async (msg) => {
        messages2.push(msg.id);
      });

      await driver.connect();

      mockClient.emit("message", {
        id: { id: "msg-multi-listener" },
        from: "5511999999999@c.us",
        fromMe: false,
        timestamp: 1700000100,
        type: "chat",
        body: "Multi listener test",
      });

      expect(statusLog1).toContain("CONNECTED");
      expect(statusLog2).toContain("CONNECTED");

      await vi.waitFor(() => {
        expect(messages1).toContain("msg-multi-listener");
        expect(messages2).toContain("msg-multi-listener");
      });
    } finally {
      await driver.disconnect();
      cleanup();
    }
  });

  describe("Group Metadata & Participants Handling in WWebJS", () => {
    it("enriches inbound group messages with normalized groupParticipants from message.getChat()", async () => {
      const { driver, mockClient, cleanup } = createTestDriver();
      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      try {
        await driver.connect();

        const getChatMock = vi.fn().mockResolvedValue({
          isGroup: true,
          participants: [
            { id: { _serialized: "5511999998888@c.us" } },
            { id: { _serialized: "5511999997777@c.us" } },
          ],
        });

        mockClient.emit("message", {
          id: { id: "wweb-grp-1" },
          from: "12036302482394@g.us",
          author: "5511999998888@c.us",
          fromMe: false,
          timestamp: 1700000100,
          type: "chat",
          body: "!sorteio",
          getChat: getChatMock,
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(1);
        });

        expect(getChatMock).toHaveBeenCalled();
        expect(received[0]?.groupParticipants).toEqual([
          "5511999998888@s.whatsapp.net",
          "5511999997777@s.whatsapp.net",
        ]);
      } finally {
        await driver.disconnect();
        cleanup();
      }
    });

    it("does not attach groupParticipants for direct messages in WWebJS", async () => {
      const { driver, mockClient, cleanup } = createTestDriver();
      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      try {
        await driver.connect();

        const getChatMock = vi.fn();
        mockClient.emit("message", {
          id: { id: "wweb-dm-1" },
          from: "5511999998888@c.us",
          fromMe: false,
          timestamp: 1700000100,
          type: "chat",
          body: "Direct message",
          getChat: getChatMock,
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(1);
        });

        expect(getChatMock).not.toHaveBeenCalled();
        expect(received[0]?.groupParticipants).toBeUndefined();
      } finally {
        await driver.disconnect();
        cleanup();
      }
    });

    it("caches group participants and prevents redundant getChat calls within TTL window", async () => {
      const { driver, mockClient, cleanup } = createTestDriver();
      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      try {
        await driver.connect();

        const getChatMock = vi.fn().mockResolvedValue({
          isGroup: true,
          participants: [{ id: { _serialized: "5511999998888@c.us" } }],
        });

        // First message
        mockClient.emit("message", {
          id: { id: "wweb-grp-cache-1" },
          from: "12036302482394@g.us",
          author: "5511999998888@c.us",
          fromMe: false,
          timestamp: 1700000100,
          type: "chat",
          body: "Message 1",
          getChat: getChatMock,
        });

        // Second message immediately after
        mockClient.emit("message", {
          id: { id: "wweb-grp-cache-2" },
          from: "12036302482394@g.us",
          author: "5511999998888@c.us",
          fromMe: false,
          timestamp: 1700000102,
          type: "chat",
          body: "Message 2",
          getChat: getChatMock,
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(2);
        });

        expect(getChatMock).toHaveBeenCalledTimes(1);
        expect(received[0]?.groupParticipants).toEqual(["5511999998888@s.whatsapp.net"]);
        expect(received[1]?.groupParticipants).toEqual(["5511999998888@s.whatsapp.net"]);
      } finally {
        await driver.disconnect();
        cleanup();
      }
    });

    it("downloads and populates base64 media.data for direct media messages", async () => {
      const { driver, mockClient, cleanup } = createTestDriver();
      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      const sampleBase64 = Buffer.from("fake-image-bytes").toString("base64");

      try {
        await driver.connect();

        mockClient.emit("message", {
          id: { id: "wweb-direct-media-1" },
          from: "5511999998888@c.us",
          fromMe: false,
          timestamp: 1700000200,
          type: "image",
          body: "!s",
          hasMedia: true,
          filehash: "direct-hash-1",
          downloadMedia: vi.fn().mockResolvedValue({
            mimetype: "image/jpeg",
            data: sampleBase64,
            filename: "photo.jpg",
            filesize: 16,
          }),
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(1);
        });

        expect(received[0]?.type).toBe("image");
        expect(received[0]?.textBody).toBe("!s");
        expect(received[0]?.media).toEqual({
          mimeType: "image/jpeg",
          digest: "direct-hash-1",
          caption: "!s",
          data: sampleBase64,
          filename: "photo.jpg",
          sizeBytes: 16,
        });
      } finally {
        await driver.disconnect();
        cleanup();
      }
    });

    it("resolves quoted media and populates base64 media.data for !s replies", async () => {
      const { driver, mockClient, cleanup } = createTestDriver();
      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      const sampleVideoBase64 = Buffer.from("fake-video-bytes").toString("base64");

      try {
        await driver.connect();

        mockClient.emit("message", {
          id: { id: "wweb-quoted-cmd-1" },
          from: "5511999998888@c.us",
          fromMe: false,
          timestamp: 1700000201,
          type: "chat",
          body: "!s",
          hasMedia: false,
          hasQuotedMsg: true,
          getQuotedMessage: vi.fn().mockResolvedValue({
            id: { id: "wweb-quoted-target-1" },
            from: "5511999998888@c.us",
            fromMe: false,
            timestamp: 1700000190,
            type: "video",
            hasMedia: true,
            filehash: "quoted-video-hash-1",
            downloadMedia: vi.fn().mockResolvedValue({
              mimetype: "video/mp4",
              data: sampleVideoBase64,
              filesize: 16,
            }),
          }),
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(1);
        });

        expect(received[0]?.type).toBe("text");
        expect(received[0]?.textBody).toBe("!s");
        expect(received[0]?.media).toEqual({
          mimeType: "video/mp4",
          digest: "quoted-video-hash-1",
          data: sampleVideoBase64,
          sizeBytes: 16,
        });
      } finally {
        await driver.disconnect();
        cleanup();
      }
    });

    it("falls back to client.getChatById when rawMessage.getChat throws and falls back to sendPresenceAvailable on presence error", async () => {
      const { driver, mockClient, cleanup } = createTestDriver();
      const received: InboundMessage[] = [];
      driver.onMessage(async (msg) => {
        received.push(msg);
      });

      const getChatByIdSpy = vi.spyOn(mockClient, "getChatById").mockImplementation(async (id) => {
        if (id.endsWith("@g.us")) {
          return {
            isGroup: true,
            participants: [{ id: { _serialized: "5511999997777@c.us" } }],
            sendStateTyping: mockClient.sendStateTypingMock,
            clearState: mockClient.clearStateMock,
          };
        }
        throw new Error("r");
      });

      try {
        await driver.connect();

        mockClient.emit("message", {
          id: { id: "wweb-grp-fallback-1" },
          from: "12036302482394@g.us",
          author: "5511999997777@c.us",
          fromMe: false,
          timestamp: 1700000202,
          type: "chat",
          body: "hello",
          getChat: vi.fn().mockRejectedValue(new Error("r")),
        });

        await vi.waitFor(() => {
          expect(received.length).toBe(1);
        });

        expect(getChatByIdSpy).toHaveBeenCalledWith("12036302482394@g.us");
        expect(received[0]?.groupParticipants).toEqual(["5511999997777@s.whatsapp.net"]);

        await driver.sendPresence("5511999997777@s.whatsapp.net", "composing");
        expect(mockClient.sendPresenceAvailableMock).toHaveBeenCalledTimes(1);
      } finally {
        await driver.disconnect();
        cleanup();
      }
    });
  });
});
