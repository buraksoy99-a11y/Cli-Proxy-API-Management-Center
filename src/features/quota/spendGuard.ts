/**
 * Spend guard: the memory that keeps a reset from being spent twice.
 *
 * Every attempt leaves one record per account in localStorage, written before
 * anything is sent, so it survives a reload and is shared by all tabs. While a
 * record is open, spending on that account is off. Nothing the user closes on
 * screen opens it again; only evidence does: a quota read that began after the
 * attempt was over and that states how many resets are left.
 *
 * Whether spending is blocked is always derived from the record and the current
 * quota, never stored. Which of several tabs may start an attempt is decided by
 * spendLease; the record then tells all of them how it went.
 * (tests/quotaSpendGuard.test.ts)
 */

import { create } from 'zustand';
import { spendLease } from './spendLease';

const PREFIX = 'cpamc-reset:v1:';

/**
 * How long an unanswered request can still take effect. The proxy gives up on
 * the provider after 60 s, twice as long as the panel waits for the proxy.
 */
export const IN_FLIGHT_MS = 65_000;
/** Lets what the previous holder of the lease wrote become visible here. */
const SETTLE_MS = 60;
/**
 * How long a failed unlock holds spending back when the proxy never says
 * whether the account is locked. Without an end, such an account would stay
 * blocked for good.
 */
export const UNKNOWN_LOCK_MS = 10 * 60_000;

export interface SpendRecord {
  id: string;
  /** `sending` outlives its tab when that is closed or reloaded mid-request. */
  state: 'sending' | 'unclear' | 'spent';
  /** Quota reads begun before this moment prove nothing about the attempt. */
  readableFrom: number;
  /** Resets held before the attempt. */
  before: number | null;
  /** The reset was spent, but the account's lock is not known to be cleared. */
  unlockOwed: boolean;
  /** Raw error text, shown as a technical detail. */
  detail?: string;
  /** The user closed the message. Changes nothing about the block. */
  seen?: boolean;
}

/** What the panel currently knows about an account. */
export interface AccountRead {
  /** When the shown quota was requested; null unless it loaded successfully. */
  startedAt: number | null;
  /** Null when the provider did not say. */
  resetsLeft: number | null;
  /** Lock state from the account list; `held` is null when the proxy did not say. */
  lock: { at: number; held: boolean | null };
}

export const spendRecordKey = (apiBase: string, accountKey: string) =>
  `${PREFIX}${apiBase.replace(/\/+$/, '')}|${accountKey}`;

const isAnswered = (record: SpendRecord, read: AccountRead) =>
  read.startedAt !== null && read.startedAt >= record.readableFrom && read.resetsLeft !== null;

const owesUnlock = (record: SpendRecord, read: AccountRead) => {
  if (!record.unlockOwed) return false;
  const held = read.lock.at >= record.readableFrom ? read.lock.held : null;
  if (held !== null) return held;
  return read.startedAt === null || read.startedAt < record.readableFrom + UNKNOWN_LOCK_MS;
};

export const isSpendBlocked = (record: SpendRecord | undefined | null, read: AccountRead) =>
  Boolean(record) && (!isAnswered(record!, read) || owesUnlock(record!, read));

export type SpendNote =
  /** Spending is off until a current reset count arrives. */
  | { kind: 'waiting'; spent: boolean; readableFrom: number; detail?: string }
  /** Spent, but the lock still has to go. `seen` = message closed, block still on. */
  | { kind: 'unlock_owed'; seen: boolean; detail?: string }
  /** An unclear attempt, now readable: the count tells what probably happened. */
  | { kind: 'resolved'; before: number | null; left: number };

export function spendNoteOf(
  record: SpendRecord | undefined | null,
  read: AccountRead
): SpendNote | null {
  if (!record) return null;
  if (!isAnswered(record, read)) {
    return {
      kind: 'waiting',
      spent: record.state === 'spent',
      readableFrom: record.readableFrom,
      detail: record.detail,
    };
  }
  if (owesUnlock(record, read)) {
    return { kind: 'unlock_owed', seen: record.seen === true, detail: record.detail };
  }
  if (record.state === 'spent' || record.seen) return null;
  return { kind: 'resolved', before: record.before, left: read.resetsLeft as number };
}

/* ------------------------------------------------------------------ storage */

const parseRecord = (raw: string | null): SpendRecord | null => {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Partial<SpendRecord> | null;
    if (value && typeof value.id === 'string' && Number.isFinite(value.readableFrom)) {
      return {
        id: value.id,
        state: value.state === 'spent' || value.state === 'sending' ? value.state : 'unclear',
        readableFrom: value.readableFrom as number,
        before: typeof value.before === 'number' ? value.before : null,
        unlockOwed: value.unlockOwed === true,
        ...(typeof value.detail === 'string' ? { detail: value.detail } : {}),
        ...(value.seen === true ? { seen: true } : {}),
      };
    }
  } catch {
    // Not JSON; readStored() replaces it.
  }
  return null;
};

const readStored = (key: string): SpendRecord | null => {
  const raw = globalThis.localStorage.getItem(key);
  if (raw === null) return null;
  const record = parseRecord(raw);
  const latest = Date.now() + IN_FLIGHT_MS;
  if (record && record.readableFrom <= latest) return record;
  // Damaged, or from a clock that ran ahead. Written back at once, so that a
  // fresh count can settle it within the usual time.
  const repaired: SpendRecord = record
    ? { ...record, readableFrom: latest }
    : {
        id: 'unreadable',
        state: 'unclear',
        readableFrom: Date.now() + 1,
        before: null,
        unlockOwed: false,
      };
  globalThis.localStorage.setItem(key, JSON.stringify(repaired));
  return repaired;
};

const loadAll = (): Record<string, SpendRecord> => {
  const records: Record<string, SpendRecord> = {};
  try {
    const storage = globalThis.localStorage;
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      const record = key?.startsWith(PREFIX) ? readStored(key) : null;
      if (key && record) records[key] = record;
    }
  } catch {
    // No storage: claim() refuses to spend, so there is nothing to remember.
  }
  return records;
};

/** Mirror of the stored records for rendering. Decisions read the storage itself. */
export const useSpendGuard = create<{ records: Record<string, SpendRecord> }>(() => ({
  records: loadAll(),
}));

const mirror = (key: string, record: SpendRecord | null) =>
  useSpendGuard.setState((state) => {
    const records = { ...state.records };
    if (record) records[key] = record;
    else delete records[key];
    return { records };
  });

const store = (key: string, record: SpendRecord | null): boolean => {
  mirror(key, record);
  try {
    if (record) globalThis.localStorage.setItem(key, JSON.stringify(record));
    else globalThis.localStorage.removeItem(key);
    return (readStored(key)?.id ?? null) === (record?.id ?? null);
  } catch {
    return false;
  }
};

/** The stored record, or the last one seen here when storage was wiped or cannot be read. */
const current = (key: string): SpendRecord | null => {
  const seen = useSpendGuard.getState().records[key] ?? null;
  try {
    return readStored(key) ?? seen;
  } catch {
    return seen;
  }
};

if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('storage', (event: StorageEvent) => {
    // A wiped storage (key null) keeps what this tab knows: forgetting would unblock.
    if (event.key?.startsWith(PREFIX)) mirror(event.key, parseRecord(event.newValue));
  });
}

const createId = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const value = Math.floor(Math.random() * 16);
    return (char === 'x' ? value : (value & 0x3) | 0x8).toString(16);
  });
};

export type SpendClaim =
  | { status: 'ok'; id: string; previous: SpendRecord | null }
  /** Another attempt is open, here or in another tab. */
  | { status: 'blocked' }
  /** The attempt could not be written down, so it must not be made. */
  | { status: 'no_storage' };

export const spendGuard = {
  isBlocked: (key: string, read: AccountRead) => isSpendBlocked(current(key), read),
  /** The attempt whose reset was spent while its lock may still be there. */
  owedUnlock: (key: string): string | null => {
    const record = current(key);
    return record?.unlockOwed ? record.id : null;
  },

  /**
   * Takes the account's only spend slot. Must succeed before anything is sent,
   * and be handed back with finish() once the outcome is written down.
   */
  async claim(key: string, read: AccountRead): Promise<SpendClaim> {
    if (isSpendBlocked(current(key), read)) return { status: 'blocked' };
    const id = createId();
    try {
      if (!(await spendLease.take(key, id, IN_FLIGHT_MS))) return { status: 'blocked' };
    } catch {
      return { status: 'no_storage' };
    }
    // Alone now. Another tab may have finished an attempt a moment ago.
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    const previous = current(key);
    if (isSpendBlocked(previous, read)) {
      await spendLease.end(key, id);
      return { status: 'blocked' };
    }
    const written = store(key, {
      id,
      state: 'sending',
      readableFrom: Date.now() + IN_FLIGHT_MS,
      before: read.resetsLeft,
      unlockOwed: false,
    });
    if (!written) {
      mirror(key, previous);
      await spendLease.end(key, id);
      return { status: 'no_storage' };
    }
    return { status: 'ok', id, previous };
  },

  /** Restarts the in-flight window right before sending. False = this attempt lost its slot. */
  async arm(key: string, id: string): Promise<boolean> {
    if (!(await spendLease.renew(key, id, IN_FLIGHT_MS))) return false;
    const record = current(key);
    if (record?.id !== id) return false;
    return store(key, { ...record, readableFrom: Date.now() + IN_FLIGHT_MS });
  },

  settleSpent(key: string, id: string) {
    const record = current(key);
    if (record?.id !== id) return;
    store(key, { ...record, state: 'spent', readableFrom: Date.now(), unlockOwed: true });
  },

  settleUnclear(key: string, id: string, detail: string, answered: boolean) {
    const record = current(key);
    if (record?.id !== id) return;
    store(key, {
      ...record,
      state: 'unclear',
      detail,
      // Unanswered: keep the window opened by arm(), the proxy may still be at it.
      ...(answered ? { readableFrom: Date.now() } : {}),
    });
  },

  /** Nothing was sent, or it was clearly refused: back to how things were. */
  release(key: string, id: string, previous: SpendRecord | null) {
    if (current(key)?.id === id) store(key, previous);
  },

  /** Hands the slot back. From here on the record alone decides. */
  finish: (key: string, id: string) => spendLease.end(key, id),

  /**
   * Notes how the unlock for one attempt went (`detail` = why it failed). An
   * answer that arrives late must not touch the record of a newer attempt.
   */
  noteUnlock(key: string, id: string, detail: string | null) {
    const record = current(key);
    if (record?.id !== id || !record.unlockOwed) return;
    store(
      key,
      detail === null ? { ...record, unlockOwed: false } : { ...record, detail, seen: false }
    );
  },

  /** Closes the message only. */
  markSeen(key: string) {
    const record = current(key);
    if (record) store(key, { ...record, seen: true });
  },
};
