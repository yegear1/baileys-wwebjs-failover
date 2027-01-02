import QRCode from "qrcode";
import type { IWhatsAppDriver } from "../contracts/driver.js";
import type { IQrRenderer, QrResponsePayload } from "./types.js";

const MAX_QR_SVG_CACHE_ENTRIES = 8;

/**
 * Default SVG QR code renderer backed by the battle-tested 'qrcode' library.
 *
 * INVARIANT: Memoizes up to 8 active QR tokens and coalesces concurrent renders to avoid
 * recomputing QR matrices and 8-mask penalties on every HTTP poll. Failures are never cached.
 */
export class DefaultQrRenderer implements IQrRenderer {
  private readonly svgCache = new Map<string, string>();
  private readonly inFlight = new Map<string, Promise<string>>();

  async renderSvg(text: string): Promise<string> {
    const cached = this.svgCache.get(text);
    if (cached !== undefined) {
      return cached;
    }

    const pending = this.inFlight.get(text);
    if (pending) {
      return pending;
    }

    const renderPromise = QRCode.toString(text, {
      type: "svg",
      margin: 2,
    })
      .then((svg) => {
        if (this.svgCache.size >= MAX_QR_SVG_CACHE_ENTRIES) {
          const oldestKey = this.svgCache.keys().next().value;
          if (oldestKey !== undefined) {
            this.svgCache.delete(oldestKey);
          }
        }
        this.svgCache.set(text, svg);
        return svg;
      })
      .finally(() => {
        this.inFlight.delete(text);
      });

    this.inFlight.set(text, renderPromise);
    return renderPromise;
  }
}

/**
 * Service managing pairing QR code generation and presentation for WhatsApp companion drivers.
 */
export class QrService {
  private readonly renderer: IQrRenderer;

  constructor(renderer: IQrRenderer = new DefaultQrRenderer()) {
    this.renderer = renderer;
  }

  async getQrStatus(
    driver: IWhatsAppDriver,
    options: { readonly allowPairing?: boolean } = {},
  ): Promise<QrResponsePayload> {
    // INVARIANT: Pairing is lazy and only triggered for an idle driver when the caller confirms
    // the gateway is in a safe state (PRIMARY_ACTIVE); it never touches queues or active_engine.
    const idleState = driver.getStatus().state;
    if (
      options.allowPairing &&
      typeof driver.requestPairing === "function" &&
      (idleState === "DISCONNECTED" || idleState === "UNPAIRED")
    ) {
      await driver.requestPairing();
    }

    const status = driver.getStatus();
    const qrRaw = typeof driver.getQrCode === "function" ? driver.getQrCode() : undefined;

    // INVARIANT: When a QR pairing code is available, generate an SVG alongside the raw token
    // for direct browser and HTML client rendering.
    if (qrRaw) {
      try {
        const qrSvg = await this.renderer.renderSvg(qrRaw);
        return {
          engine: driver.name,
          status: status.state,
          qr_raw: qrRaw,
          qr_svg: qrSvg,
        };
      } catch {
        // Degrade gracefully to raw token if SVG rendering fails
        return {
          engine: driver.name,
          status: status.state,
          qr_raw: qrRaw,
        };
      }
    }

    return {
      engine: driver.name,
      status: status.state,
    };
  }
}
