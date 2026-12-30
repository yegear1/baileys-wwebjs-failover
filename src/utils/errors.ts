const RECIPIENT_ERROR_STATUS_CODES = new Set([400, 403, 404, 406, 409, 410, 422]);

// INVARIANT: 401 (loggedOut), 405 (WA Web version mismatch), 408 (timeout), 429 (rate limit),
// and 5xx errors reflect session/socket/transport health and MUST still be counted by the
// circuit breaker and treated as retryable unless handled by dedicated disconnect paths.
const NON_RETRYABLE_RECIPIENT_MESSAGE_PATTERN =
  /\b(bad-request|bad request|forbidden|item-not-found|not-authorized|not-found|recipient.*invalid|invalid.*jid)\b/i;

interface ErrorWithCode {
  readonly data?: unknown;
  readonly statusCode?: unknown;
  readonly output?: {
    readonly statusCode?: unknown;
  };
  readonly message?: unknown;
}

/**
 * Extracts a numeric HTTP/XMPP status code from Boom-like or standard errors.
 *
 * INVARIANT: Baileys assertNodeErrorFree() stores the XMPP error code (e.g. 400, 403, 404)
 * in `error.data` while leaving `error.output.statusCode` at Boom's default 500. Inspect
 * `data` first when it is a valid 3-digit numeric status code.
 */
export function extractErrorStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const err = error as ErrorWithCode;
  if (
    typeof err.data === "number" &&
    Number.isInteger(err.data) &&
    err.data >= 100 &&
    err.data < 600
  ) {
    return err.data;
  }
  if (typeof err.statusCode === "number" && Number.isInteger(err.statusCode)) {
    return err.statusCode;
  }
  if (typeof err.output?.statusCode === "number" && Number.isInteger(err.output.statusCode)) {
    return err.output.statusCode;
  }
  return undefined;
}

/**
 * Returns true when an error represents a permanent, recipient-scoped 4xx rejection
 * (e.g. XMPP 400 bad-request, 403 forbidden, 404 item-not-found) that will not succeed
 * on retry and does NOT indicate primary driver socket/session failure.
 */
export function isNonRetryableRecipientError(error: unknown): boolean {
  const code = extractErrorStatusCode(error);
  if (code !== undefined && RECIPIENT_ERROR_STATUS_CODES.has(code)) {
    return true;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : typeof (error as ErrorWithCode | null)?.message === "string"
          ? String((error as ErrorWithCode).message)
          : "";
  return NON_RETRYABLE_RECIPIENT_MESSAGE_PATTERN.test(message);
}
