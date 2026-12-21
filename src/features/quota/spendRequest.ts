/**
 * The irreversible half of a reset: one request that uses up a free reset.
 * React-free and shared by the Claude and Codex providers.
 */

/** The spend request was sent, but no answer proved whether the reset was used. */
export class ResetOutcomeUnknownError extends Error {
  constructor(
    message: string,
    /** The provider itself answered, so the request is over; otherwise it may still take effect. */
    readonly answered: boolean
  ) {
    super(message);
    this.name = 'ResetOutcomeUnknownError';
  }
}

/** Nothing was spent, for a reason we can name. The message is already translated. */
export class ResetRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResetRefusedError';
  }
}

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export interface SpendRequest {
  /** Fresh for every attempt; an attempt is never repeated under the same id. */
  requestId: string;
  /**
   * Takes the account's only spend slot. Await it once, after every other await
   * and directly before the irreversible request. Rejects when that must not be
   * sent: other connection, or another attempt came first.
   */
  claimSpend: () => Promise<void>;
}

interface SpendResponse {
  statusCode: number;
}

/** 4xx answers that do not prove the request had no effect: timeouts, conflicts, client gone. */
const UNPROVEN_STATUSES = new Set([408, 409, 499]);
const isRefusal = (status: number) =>
  status >= 400 && status < 500 && !UNPROVEN_STATUSES.has(status);

/**
 * Sends the irreversible request and sorts the ways it can go wrong: a clear
 * refusal (4xx) leaves the reset unspent and throws a plain error, anything
 * else (timeout, dropped connection, 5xx) leaves it unknown.
 */
export async function sendSpend<T extends SpendResponse>(
  send: () => Promise<T>,
  errorMessage: (result: T) => string
): Promise<T> {
  let result: T;
  try {
    result = await send();
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status !== 'number') throw new ResetOutcomeUnknownError(messageOf(error), false);
    if (isRefusal(status)) throw error;
    // A gateway in between may answer while the proxy is still working.
    throw new ResetOutcomeUnknownError(messageOf(error), false);
  }
  if (result.statusCode >= 200 && result.statusCode < 300) return result;
  if (isRefusal(result.statusCode)) throw new Error(errorMessage(result));
  // 5xx, or an answer that could not be read: something behind it may still finish the job.
  throw new ResetOutcomeUnknownError(errorMessage(result), false);
}
