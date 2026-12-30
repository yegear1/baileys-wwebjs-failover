const LIBSIGNAL_INFO_PREFIXES = [
  "Closing session:",
  "Opening session:",
  "Removing old closed session:",
  "Migrating session to:",
];

const LIBSIGNAL_WARN_PREFIXES = [
  "Closing stale open session for new outgoing prekey bundle",
  "Closing open session in favor of incoming prekey bundle",
  "Session already closed",
  "Session already open",
  "Decrypted message with closed session.",
];

type ConsoleFn = (...args: unknown[]) => void;

interface InstalledConsoleState {
  readonly originalInfo: ConsoleFn;
  readonly originalWarn: ConsoleFn;
  readonly wrappedInfo: ConsoleFn;
  readonly wrappedWarn: ConsoleFn;
}

let installedState: InstalledConsoleState | null = null;

function matchesAnyPrefix(firstArg: unknown, prefixes: readonly string[]): boolean {
  if (typeof firstArg !== "string") {
    return false;
  }
  return prefixes.some((prefix) => firstArg.startsWith(prefix));
}

/**
 * Suppresses high-volume non-JSON plaintext session logs emitted directly to console
 * by libsignal (e.g. "Closing session: SessionEntry ..."), which expose internal ratchet
 * structures and break NDJSON log ingestion while leaving all other console output intact.
 */
export function installLibsignalLogFilter(): boolean {
  if (installedState) {
    return false;
  }

  const originalInfo = console.info;
  const originalWarn = console.warn;

  const wrappedInfo: ConsoleFn = (...args: unknown[]) => {
    if (matchesAnyPrefix(args[0], LIBSIGNAL_INFO_PREFIXES)) {
      return;
    }
    originalInfo.apply(console, args);
  };

  const wrappedWarn: ConsoleFn = (...args: unknown[]) => {
    if (matchesAnyPrefix(args[0], LIBSIGNAL_WARN_PREFIXES)) {
      return;
    }
    originalWarn.apply(console, args);
  };

  console.info = wrappedInfo;
  console.warn = wrappedWarn;

  installedState = {
    originalInfo,
    originalWarn,
    wrappedInfo,
    wrappedWarn,
  };
  return true;
}

/**
 * Restores original console.info / console.warn handlers if the libsignal filter is active.
 */
export function restoreLibsignalLogFilter(): boolean {
  if (!installedState) {
    return false;
  }

  if (console.info === installedState.wrappedInfo) {
    console.info = installedState.originalInfo;
  }
  if (console.warn === installedState.wrappedWarn) {
    console.warn = installedState.originalWarn;
  }

  installedState = null;
  return true;
}
