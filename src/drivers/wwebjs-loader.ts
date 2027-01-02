import type pkg from "whatsapp-web.js";

let cachedModulePromise: Promise<typeof pkg> | null = null;

/**
 * Lazily imports whatsapp-web.js (and its transitive Puppeteer dependency tree) on first use.
 *
 * INVARIANT: Steady-state PRIMARY_ACTIVE and baileys_only deployments never invoke WWebJS.
 * Deferring this import avoids ~220 ms cold-start latency and ~18 MB RSS during normal operation.
 */
export function loadWWebJSModule(): Promise<typeof pkg> {
  if (!cachedModulePromise) {
    cachedModulePromise = import("whatsapp-web.js").then((mod) => mod.default ?? mod);
  }
  return cachedModulePromise;
}
