/**
 * Reset flow: spend at most one reset, release the account's lock, then read
 * the account again.
 *
 * After a 429 the proxy keeps an account out of rotation until its stored
 * deadline, whatever the provider says since. A reset spent upstream therefore
 * only helps once that lock is cleared too, so the steps are one flow here.
 *
 * Rules this module owns (tested in tests/quotaResetFlow.test.ts):
 * - the lock is cleared after every confirmed spend, and never after a failed one;
 * - a failed clear is its own outcome unless the lock is gone anyway, and
 *   retrying it only clears;
 * - whether a spend may start is decided by spendGuard, not by what is on screen;
 * - one operation per account at a time, and it reports only to its own session.
 */

import { create } from 'zustand';
import { useQuotaStore } from '@/stores/useQuotaStore';
import type { AuthFileItem } from '@/types';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import type { QuotaProviderType } from './providers/types';
import { spendGuard, useSpendGuard, type AccountRead } from './spendGuard';
import {
  messageOf,
  ResetOutcomeUnknownError,
  ResetRefusedError,
  type SpendRequest,
} from './spendRequest';

/** `check` only re-reads the account, to settle an attempt with an unclear end. */
export type ResetMode = 'spend' | 'unlock' | 'check';
export type ResetPhase = 'spending' | 'unlocking' | 'checking';

/** `unknown`: the proxy accepted the unlock, but the account could not be looked up after. */
export type LockCheck = 'clear' | 'held' | 'unknown';

export type NotSpentReason =
  /** The provider said no, for a reason it named (translated message). */
  | 'refused'
  /** The attempt failed before or at the provider (raw message). */
  | 'failed'
  /** Something else happened to this account first; nothing was sent. */
  | 'changed'
  /** The browser does not let the panel keep its record; nothing was sent. */
  | 'no_storage';

export type ResetOutcome =
  | { kind: 'done'; spent: boolean; lock: LockCheck }
  /** `spent` tells whether a reset was used before the lock refused to clear. */
  | { kind: 'lock_failed'; spent: boolean; message: string }
  | { kind: 'not_spent'; reason: NotSpentReason; message: string }
  /** Sent, but nobody knows whether it counted. The guard holds the account. */
  | { kind: 'unclear' }
  | { kind: 'checked' }
  /** The panel was connected to another proxy meanwhile; nothing more was sent. */
  | { kind: 'stale' };

/** Outcomes the account keeps showing until the user closes them. */
export type ShownOutcome = Extract<ResetOutcome, { kind: 'lock_failed' | 'not_spent' }>;

export interface ResetEntry {
  /** The operation that owns this entry; only it may change it. */
  run: number;
  phase: ResetPhase | null;
  outcome: ShownOutcome | null;
}

export interface ResetSteps {
  /** The account's record in spendGuard. Bound to the proxy the flow began with. */
  recordKey: string;
  /** What the panel knows about the account at this moment. */
  read: () => AccountRead;
  spend: (request: SpendRequest) => Promise<void>;
  unlock: () => Promise<unknown>;
  /** Asks the proxy whether the lock is really gone; null when it cannot tell. */
  lockHeld: () => Promise<boolean | null>;
  /** Re-reads the account list on screen. Must not reject. */
  refreshList: () => Promise<void>;
  /** Drops every quota read of this account that is still under way. */
  dropReads: () => void;
  /** Reads the quota again. `keepOld` leaves the shown numbers if that fails. */
  reread: (keepOld: boolean) => Promise<void>;
  /** False once the panel talks to a different proxy than when the flow began. */
  isCurrent: () => boolean;
}

interface ResetStore {
  entries: Record<string, ResetEntry>;
  /** Resolves null when another operation is running on the account. */
  run: (key: string, mode: ResetMode, steps: ResetSteps) => Promise<ResetOutcome | null>;
  /** Closes the message. Never changes whether a reset may be spent. */
  dismiss: (key: string) => void;
  /** Forget everything on screen: the panel now talks to another proxy. */
  clear: () => void;
}

/** One account's identity, the same one its tank and row use. */
export const resetKeyOf = (type: QuotaProviderType, file: AuthFileItem): string =>
  `${type}:${getQuotaCacheKey(file)}`;

const FIRST_PHASE: Record<ResetMode, ResetPhase> = {
  spend: 'spending',
  unlock: 'unlocking',
  check: 'checking',
};

/** The providers want a UUID, and plain-http pages have no crypto.randomUUID. */
const createId = (): string =>
  globalThis.crypto?.randomUUID?.() ??
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const value = Math.floor(Math.random() * 16);
    return (char === 'x' ? value : (value & 0x3) | 0x8).toString(16);
  });

type SpendResult =
  { kind: 'spent'; id: string } | Extract<ResetOutcome, { kind: 'not_spent' | 'unclear' }>;

async function spendOnce(steps: ResetSteps): Promise<SpendResult> {
  const { recordKey } = steps;
  const id = createId();
  const read = steps.read();
  let stopped = null as 'changed' | 'no_storage' | null;
  // Numbers requested before the spend must not land after it.
  steps.dropReads();
  try {
    await steps.spend({
      requestId: id,
      claimSpend: async () => {
        try {
          const claimed = steps.isCurrent() && (await spendGuard.claim(recordKey, id, read));
          if (!claimed || !steps.isCurrent()) stopped = 'changed';
        } catch {
          stopped = 'no_storage';
        }
        if (stopped) throw new Error('Spend cancelled before sending');
      },
    });
  } catch (error) {
    if (error instanceof ResetOutcomeUnknownError) {
      await spendGuard.settleUnclear(recordKey, id, error.message, error.answered);
      return { kind: 'unclear' };
    }
    await spendGuard.release(recordKey, id);
    if (stopped) return { kind: 'not_spent', reason: stopped, message: '' };
    return {
      kind: 'not_spent',
      reason: error instanceof ResetRefusedError ? 'refused' : 'failed',
      message: messageOf(error),
    };
  }
  await spendGuard.settleSpent(recordKey, id);
  return { kind: 'spent', id };
}

async function execute(
  mode: ResetMode,
  steps: ResetSteps,
  setPhase: (phase: ResetPhase) => void
): Promise<ResetOutcome> {
  const reread = async (keepOld: boolean) => {
    setPhase('checking');
    steps.dropReads();
    await Promise.all([steps.reread(keepOld), steps.refreshList()]);
  };

  if (mode === 'check') {
    await reread(false);
    return { kind: 'checked' };
  }

  // The attempt this unlock belongs to, if any.
  const record = useSpendGuard.getState().records[steps.recordKey];
  let attempt = record?.unlockOwed ? record.id : null;
  if (mode === 'spend') {
    const result = await spendOnce(steps);
    if (!steps.isCurrent()) return { kind: 'stale' };
    if (result.kind !== 'spent') {
      await reread(result.kind === 'not_spent');
      return result;
    }
    attempt = result.id;
    setPhase('unlocking');
  }

  const spent = attempt !== null;
  let failure: string | null = null;
  try {
    await steps.unlock();
  } catch (error) {
    failure = messageOf(error);
  }
  const note = async (result: string | null) => {
    if (attempt !== null) await spendGuard.noteUnlock(steps.recordKey, attempt, result);
  };
  if (failure === null) await note(null);
  if (!steps.isCurrent()) return { kind: 'stale' };

  const [held] = await Promise.all([
    steps.lockHeld(),
    // The account stays blocked until these numbers are in.
    mode === 'spend' ? reread(false) : steps.refreshList(),
  ]);
  if (!steps.isCurrent()) return { kind: 'stale' };
  if (failure !== null) {
    // The unlock stays owed while there is a lock. If the proxy cannot say, one
    // failed retry ends it; otherwise the account could never spend again.
    const owed = held === true || (held === null && mode === 'spend');
    await note(owed ? failure : null);
    if (held !== false) return { kind: 'lock_failed', spent, message: failure };
  }
  return { kind: 'done', spent, lock: held === null ? 'unknown' : held ? 'held' : 'clear' };
}

let runs = 0;

export const useResetStore = create<ResetStore>((set, get) => {
  const write = (key: string, entry: ResetEntry | null) =>
    set((state) => {
      const entries = { ...state.entries };
      if (entry) entries[key] = entry;
      else delete entries[key];
      return { entries };
    });

  return {
    entries: {},
    run: async (key, mode, steps) => {
      const before = get().entries[key];
      if (before?.phase) return null;
      const run = ++runs;
      // Another session may have its own entry under this key by now.
      const own = (entry: ResetEntry | null) => {
        if (get().entries[key]?.run === run) write(key, entry);
      };
      write(key, { run, phase: FIRST_PHASE[mode], outcome: null });

      let outcome: ResetOutcome;
      try {
        outcome = await execute(mode, steps, (phase) => own({ run, phase, outcome: null }));
      } catch (error) {
        own(null);
        throw error;
      }
      if (!steps.isCurrent()) outcome = { kind: 'stale' };
      const shown =
        outcome.kind === 'lock_failed' || outcome.kind === 'not_spent'
          ? outcome
          : outcome.kind === 'checked' && before?.outcome?.kind === 'lock_failed'
            ? before.outcome
            : null;
      own(shown && { run, phase: null, outcome: shown });
      return outcome;
    },
    dismiss: (key) => {
      if (!get().entries[key]?.phase) write(key, null);
    },
    clear: () => set({ entries: {} }),
  };
});

// Entries belong to one connection; drop them when the panel connects elsewhere.
useQuotaStore.subscribe((state, previous) => {
  if (state.cacheGeneration !== previous.cacheGeneration) useResetStore.getState().clear();
});
