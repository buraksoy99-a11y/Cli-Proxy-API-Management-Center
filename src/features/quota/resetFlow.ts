/**
 * Reset flow: spend at most one reset, then release the proxy's own lock.
 *
 * After a 429 the proxy keeps an account out of rotation until its stored
 * deadline, whatever the provider says since. A reset spent upstream therefore
 * only helps once that lock is cleared too, so the two steps are one flow here.
 *
 * Rules this module owns (tested in tests/quotaResetFlow.test.ts):
 * - the lock is cleared after every confirmed spend, and never after a failed one;
 * - a failed clear is its own outcome, and retrying it only clears;
 * - while that outcome is open the account cannot spend another reset;
 * - one operation per account at a time.
 */

import { create } from 'zustand';
import { useQuotaStore } from '@/stores/useQuotaStore';
import type { AuthFileItem } from '@/types';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import type { QuotaProviderType } from './providers/types';
import { messageOf, ResetOutcomeUnknownError } from './spendRequest';

export type ResetMode = 'spend' | 'unlock';
export type ResetPhase = 'spending' | 'unlocking';

export type ResetOutcome =
  | { kind: 'done'; spent: boolean }
  /** `spent` tells whether a reset was used before the lock refused to clear. */
  | { kind: 'lock_failed'; spent: boolean; message: string }
  | { kind: 'spend_failed'; message: string }
  | { kind: 'spend_unknown'; message: string }
  /** The panel was connected to another proxy meanwhile; nothing more was sent. */
  | { kind: 'stale' };

export interface ResetEntry {
  phase: ResetPhase | null;
  /** Only outcomes the user still has to know about; success clears the entry. */
  outcome: Exclude<ResetOutcome, { kind: 'done' } | { kind: 'stale' }> | null;
}

export interface ResetSteps {
  spend: () => Promise<void>;
  unlock: () => Promise<unknown>;
  /** False once the panel talks to a different proxy than when the flow began. */
  isCurrent: () => boolean;
}

interface ResetStore {
  entries: Record<string, ResetEntry>;
  /** Resolves null when refused: already running, or a spent reset awaits its unlock. */
  run: (key: string, mode: ResetMode, steps: ResetSteps) => Promise<ResetOutcome | null>;
  dismiss: (key: string) => void;
  /** Forget everything: the panel now talks to another proxy. */
  clear: () => void;
}

/** One account's identity, the same one its tank and row use. */
export const resetKeyOf = (type: QuotaProviderType, file: AuthFileItem): string =>
  `${type}:${getQuotaCacheKey(file)}`;

export const isSpendBlocked = (entry: ResetEntry | undefined): boolean =>
  Boolean(entry?.phase) || (entry?.outcome?.kind === 'lock_failed' && entry.outcome.spent);

export const useResetStore = create<ResetStore>((set, get) => {
  const write = (key: string, entry: ResetEntry | null) =>
    set((state) => {
      const entries = { ...state.entries };
      if (entry) entries[key] = entry;
      else delete entries[key];
      return { entries };
    });

  const execute = async (
    key: string,
    mode: ResetMode,
    spentBefore: boolean,
    steps: ResetSteps
  ): Promise<ResetOutcome> => {
    if (mode === 'spend') {
      write(key, { phase: 'spending', outcome: null });
      try {
        await steps.spend();
      } catch (error) {
        const kind = error instanceof ResetOutcomeUnknownError ? 'spend_unknown' : 'spend_failed';
        return { kind, message: messageOf(error) };
      }
    }
    const spent = mode === 'spend' || spentBefore;
    if (!steps.isCurrent()) return { kind: 'stale' };
    write(key, { phase: 'unlocking', outcome: null });
    try {
      await steps.unlock();
    } catch (error) {
      return { kind: 'lock_failed', spent, message: messageOf(error) };
    }
    return { kind: 'done', spent };
  };

  return {
    entries: {},
    run: async (key, mode, steps) => {
      const previous = get().entries[key];
      if (previous?.phase) return null;
      if (mode === 'spend' && isSpendBlocked(previous)) return null;
      const spentBefore = previous?.outcome?.kind === 'lock_failed' && previous.outcome.spent;

      const outcome = await execute(key, mode, spentBefore, steps);
      // Never report one proxy's result on another proxy's account of the same name.
      if (!steps.isCurrent()) {
        write(key, null);
        return { kind: 'stale' };
      }
      write(
        key,
        outcome.kind === 'done' || outcome.kind === 'stale' ? null : { phase: null, outcome }
      );
      return outcome;
    },
    dismiss: (key) => {
      if (!get().entries[key]?.phase) write(key, null);
    },
    clear: () => set({ entries: {} }),
  };
});

// Outcomes belong to one connection; drop them when the panel connects elsewhere.
useQuotaStore.subscribe((state, previous) => {
  if (state.cacheGeneration !== previous.cacheGeneration) useResetStore.getState().clear();
});
