/**
 * Spend guard: the memory that keeps a reset from being spent twice.
 *
 * Every attempt leaves one record per account in IndexedDB, written before
 * anything is sent, so it survives a reload and is shared by all tabs. That
 * record is the only truth: each change reads and writes it in one transaction,
 * which the browser runs strictly one after another across tabs. (localStorage
 * may lag between tabs, and Web Locks are missing on plain-http addresses.)
 *
 * While a record blocks, spending on that account is off. Nothing the user
 * closes on screen opens it again; only a quota read that began after the
 * attempt was over does, because only that one is sure to count it. No clock is
 * compared for this: a read asks the store which attempt is over before it
 * starts, and settles that attempt alone. (tests/quotaSpendGuard.test.ts)
 */

import { create } from 'zustand';

const DATABASE = 'cpamc-spend';
const STORE = 'attempts';
/**
 * How long an unanswered request can still take effect: the panel gives up on
 * the proxy after 30 s, the proxy on the provider 60 s after it was asked.
 */
export const IN_FLIGHT_MS = 95_000;
/** A browser that does not answer by then counts as having no IndexedDB. */
const PATIENCE_MS = 3_000;

export interface SpendRecord {
  key: string;
  id: string;
  /** `open`: may be on its way or still take effect. The other two are over. */
  state: 'open' | 'unclear' | 'spent';
  /** Resets held before the attempt. */
  before: number | null;
  /** The reset was spent, but the account's lock is not known to be cleared. */
  unlockOwed: boolean;
  /** Raw error text, shown as a technical detail. */
  detail?: string;
  /** The user closed the message. Changes nothing about the block. */
  seen?: boolean;
  /** While open: what comes back if nothing was spent after all. */
  previous?: SpendRecord;
}

/** What the panel currently knows about an account. */
export interface AccountRead {
  /** The attempt that was the last one over when the shown quota was requested. */
  after: string | null;
  /** Null when the provider did not say, or nothing is loaded. */
  resetsLeft: number | null;
}

export const spendRecordKey = (apiBase: string, accountKey: string) =>
  `${apiBase.replace(/\/+$/, '')}|${accountKey}`;

const isCounted = (record: SpendRecord, read: AccountRead) =>
  record.state !== 'open' && read.after === record.id && read.resetsLeft !== null;

export const isSpendBlocked = (record: SpendRecord | undefined, read: AccountRead) =>
  record !== undefined && (!isCounted(record, read) || record.unlockOwed);

export type SpendNote =
  /** Spending is off until a current reset count arrives. */
  | { kind: 'waiting'; id: string; open: boolean; spent: boolean; detail?: string }
  /** Spent, but the lock still has to go. `seen` = message closed, block still on. */
  | { kind: 'unlock_owed'; seen: boolean; detail?: string }
  /** An unclear attempt, now readable: the count tells what probably happened. */
  | { kind: 'resolved'; before: number | null; left: number };

export function spendNoteOf(record: SpendRecord | undefined, read: AccountRead): SpendNote | null {
  if (!record) return null;
  const { id, state, detail, seen = false } = record;
  if (!isCounted(record, read)) {
    return { kind: 'waiting', id, open: state === 'open', spent: state === 'spent', detail };
  }
  if (record.unlockOwed) return { kind: 'unlock_owed', seen, detail };
  if (state === 'spent' || seen) return null;
  return { kind: 'resolved', before: record.before, left: read.resetsLeft as number };
}

/* ------------------------------------------------------------------ storage */

/** Runs one transaction. Rejects when that fails or took too long to act on the result. */
const transact = (mode: IDBTransactionMode, work: (store: IDBObjectStore) => void) => {
  let timer: ReturnType<typeof setTimeout>;
  return new Promise<void>((resolve, reject) => {
    const started = performance.now();
    const tooLate = () => reject(new Error('IndexedDB does not answer'));
    timer = setTimeout(tooLate, PATIENCE_MS);
    const opening = globalThis.indexedDB.open(DATABASE, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore(STORE, { keyPath: 'key' });
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const transaction = opening.result.transaction(STORE, mode);
      transaction.oncomplete = () => {
        opening.result.close();
        // A tab that was frozen meanwhile may get here before its timer does.
        if (performance.now() - started > PATIENCE_MS) tooLate();
        else resolve();
      };
      transaction.onabort = () => {
        opening.result.close();
        reject(transaction.error);
      };
      work(transaction.objectStore(STORE));
    };
  }).finally(() => clearTimeout(timer));
};

/** Copy of the records for rendering. Whether a reset may go out is decided in claim(). */
export const useSpendGuard = create<{ records: Record<string, SpendRecord> }>(() => ({
  records: {},
}));

const load = async () => {
  const records: Record<string, SpendRecord> = {};
  await transact('readonly', (store) => {
    const request: IDBRequest<SpendRecord[]> = store.getAll();
    request.onsuccess = () => request.result.forEach((record) => (records[record.key] = record));
  });
  useSpendGuard.setState({ records });
};

/** Tells the other tabs that something changed; they read the store themselves. */
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(DATABASE);
const reload = () => void load().catch(() => {});
if (channel) channel.onmessage = reload;
reload();

/** Replaces an account's record in one step; `next` returns undefined for none. */
async function change(
  key: string,
  next: (record: SpendRecord | undefined) => SpendRecord | undefined
) {
  let result: SpendRecord | undefined;
  await transact('readwrite', (store) => {
    const request: IDBRequest<SpendRecord | undefined> = store.get(key);
    request.onsuccess = () => {
      result = next(request.result);
      if (result) store.put(result);
      else if (request.result) store.delete(key);
    };
  });
  useSpendGuard.setState((state) => {
    const records = { ...state.records };
    if (result) records[key] = result;
    else delete records[key];
    return { records };
  });
  channel?.postMessage(null);
}

/**
 * Changes the record of one attempt; a newer attempt's is left alone. A failure
 * is ignored: what could not be written keeps blocking, which is the safe side.
 */
const update = (key: string, id: string, next: (record: SpendRecord) => SpendRecord | undefined) =>
  change(key, (record) => (record?.id === id ? next(record) : record)).catch(() => {});

const OVER = { state: 'unclear', previous: undefined } as const;

/**
 * An open attempt ends once some tab has watched it for the whole window. Timed
 * by that tab, not by comparing times: a clock may be set, a timer only runs late.
 */
const watched = new Set<string>();
useSpendGuard.subscribe(({ records }) => {
  for (const { key, id, state } of Object.values(records)) {
    if (state !== 'open' || watched.has(id)) continue;
    watched.add(id);
    setTimeout(
      () =>
        void update(key, id, (record) =>
          record.state === 'open' ? { ...record, ...OVER } : record
        ),
      IN_FLIGHT_MS
    );
  }
});

export const spendGuard = {
  load,

  /**
   * Takes the account's only spend slot; false when an attempt still blocks it.
   * Rejects when that cannot be written down. Send right after it resolves.
   */
  async claim(key: string, id: string, read: AccountRead): Promise<boolean> {
    let claimed = false;
    await change(key, (record) => {
      if (isSpendBlocked(record, read)) return record;
      claimed = true;
      return {
        key,
        id,
        state: 'open',
        before: read.resetsLeft,
        unlockOwed: false,
        previous: record,
      };
    });
    return claimed;
  },

  /** Nothing was sent, or it was clearly refused: back to how things were. */
  release: (key: string, id: string) =>
    update(key, id, (record) => (record.state === 'open' ? record.previous : record)),

  settleSpent: (key: string, id: string) =>
    update(key, id, (record) => ({ ...record, ...OVER, state: 'spent', unlockOwed: true })),

  /** `over`: the provider itself answered, so nothing can take effect any more. */
  settleUnclear: (key: string, id: string, detail: string, over: boolean) =>
    update(key, id, (record) => ({ ...record, ...(over ? OVER : {}), detail })),

  /** Notes how the unlock after an attempt went; null ends what is owed, for good. */
  noteUnlock: (key: string, id: string, failure: string | null) =>
    update(key, id, (record) =>
      failure === null
        ? { ...record, unlockOwed: false }
        : { ...record, detail: failure, seen: false }
    ),

  /** Closes the message only. */
  async markSeen(key: string) {
    const shown = useSpendGuard.getState().records[key];
    if (shown) await update(key, shown.id, (record) => ({ ...record, seen: true }));
  },

  /** Must be asked before a quota read starts: the attempt whose effect it will show. */
  async lastOver(key: string): Promise<string | null> {
    let record: SpendRecord | undefined;
    try {
      await transact('readonly', (store) => {
        const request: IDBRequest<SpendRecord | undefined> = store.get(key);
        request.onsuccess = () => {
          record = request.result;
        };
      });
    } catch {
      return null;
    }
    return (record?.state === 'open' ? record.previous : record)?.id ?? null;
  },
};
