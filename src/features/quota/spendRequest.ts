/**
 * The irreversible half of a reset: one request that uses up a free reset.
 * React-free and shared by the Claude and Codex providers.
 */

/** The spend request was sent, but no answer proved whether the reset was used. */
export class ResetOutcomeUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResetOutcomeUnknownError';
  }
}

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** How long an unanswered spend is replayed instead of started afresh. */
export const SPEND_REPLAY_MS = 10 * 60 * 1000;

const createRequestId = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const value = Math.floor(Math.random() * 16);
    return (char === 'x' ? value : (value & 0x3) | 0x8).toString(16);
  });
};

/**
 * Remembers the exact request of a spend whose answer never came. Pressing the
 * button again replays that request with the same id, which the provider can
 * recognise, instead of spending a second reset.
 */
export function createSpendLedger<T extends object>(now: () => number = Date.now) {
  const pending = new Map<string, T & { requestId: string; at: number }>();
  return {
    pending(account: string) {
      const request = pending.get(account);
      if (request && now() - request.at < SPEND_REPLAY_MS) return request;
      pending.delete(account);
      return undefined;
    },
    open(account: string, details: T) {
      const request = { ...details, requestId: createRequestId(), at: now() };
      pending.set(account, request);
      return request;
    },
    settle(account: string) {
      pending.delete(account);
    },
  };
}

interface SpendResponse {
  statusCode: number;
}

/**
 * Sends the irreversible request and sorts the ways it can go wrong: a clear
 * refusal (4xx) leaves the reset unspent, anything else (timeout, dropped
 * connection, 5xx) leaves it unknown.
 */
export async function sendSpend<T extends SpendResponse>(
  send: () => Promise<T>,
  errorMessage: (result: T) => string
): Promise<{ result: T; refused: string | null }> {
  let result: T;
  try {
    result = await send();
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return { result: { statusCode: status } as T, refused: messageOf(error) };
    }
    throw new ResetOutcomeUnknownError(messageOf(error));
  }
  if (result.statusCode >= 200 && result.statusCode < 300) return { result, refused: null };
  if (result.statusCode >= 400 && result.statusCode < 500) {
    return { result, refused: errorMessage(result) };
  }
  throw new ResetOutcomeUnknownError(errorMessage(result));
}
