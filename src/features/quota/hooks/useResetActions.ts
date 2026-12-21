/**
 * Reset, unlock and re-check, shared by the quota page and the auth-file cards.
 * The rules live in resetFlow.ts and spendGuard.ts; this hook adds the one
 * confirmation, the messages, and the check that settles an unclear attempt.
 */

import { createElement, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { getTypeLabel } from '@/features/authFiles/constants';
import { useAuthStore, useNotificationStore, useQuotaStore } from '@/stores';
import type { AuthFileItem } from '@/types';
import { getQuotaDisplayName } from '@/utils/quota/identity';
import { ResetConfirmBody } from '../components/ResetConfirmBody';
import confirmStyles from '../components/ResetConfirmBody.module.scss';
import type { QuotaAdapter, QuotaCardState } from '../providers';
import {
  canSpendReset,
  quotaOf,
  readAccount,
  recordKeyOf,
  resetsLeftOf,
  runReset,
} from '../resetActions';
import { resetKeyOf, useResetStore, type ResetMode, type ResetOutcome } from '../resetFlow';
import { isSpendBlocked, spendNoteOf, useSpendGuard, type SpendNote } from '../spendGuard';

export interface UseResetActionsOptions {
  disabled: boolean;
  /** Re-reads the account list on screen, so it stops showing a lock that is gone. */
  refreshList?: () => unknown;
}

type Toast = [key: string, type: 'success' | 'warning' | 'error'];

function toastFor(outcome: ResetOutcome): Toast | null {
  switch (outcome.kind) {
    case 'done':
      if (outcome.lock === 'unknown') {
        return [outcome.spent ? 'toast_spent_unverified' : 'toast_unlock_unverified', 'warning'];
      }
      if (outcome.lock === 'held') {
        return [outcome.spent ? 'toast_spent_still_locked' : 'toast_still_locked', 'warning'];
      }
      return [outcome.spent ? 'toast_spent' : 'toast_unlocked', 'success'];
    case 'lock_failed':
      return [outcome.spent ? 'toast_spent_locked' : 'toast_lock_failed', 'error'];
    case 'not_spent':
      return [outcome.reason === 'changed' ? 'toast_changed' : 'toast_not_spent', 'error'];
    case 'unclear':
      return ['toast_unknown', 'warning'];
    default:
      return null;
  }
}

export function useResetActions({ disabled, refreshList }: UseResetActionsOptions) {
  const { t } = useTranslation();
  const showNotification = useNotificationStore((state) => state.showNotification);
  const showConfirmation = useNotificationStore((state) => state.showConfirmation);
  const session = useQuotaStore((state) => state.cacheGeneration);

  /** Claude and Codex accounts often share an email, so the provider is part of the name. */
  const nameOf = useCallback(
    (file: AuthFileItem, adapter: QuotaAdapter) =>
      `${getTypeLabel(t, adapter.type)} ${file.email?.trim() || getQuotaDisplayName(file)}`,
    [t]
  );
  const notify = useCallback(
    (file: AuthFileItem, adapter: QuotaAdapter, [key, type]: Toast) =>
      showNotification(t(`quota_reset.${key}`, { name: nameOf(file, adapter) }), type),
    [nameOf, showNotification, t]
  );

  const run = useCallback(
    async (file: AuthFileItem, adapter: QuotaAdapter, mode: ResetMode) => {
      const outcome = await runReset(file, adapter, mode, t, refreshList);
      if (!outcome || outcome.kind === 'stale') return;
      const toast = toastFor(outcome);
      if (toast) notify(file, adapter, toast);
    },
    [notify, refreshList, t]
  );

  const canAct = useCallback(
    (file: AuthFileItem, adapter: QuotaAdapter) =>
      !disabled &&
      !file.disabled &&
      useAuthStore.getState().connectionStatus === 'connected' &&
      session === useQuotaStore.getState().cacheGeneration &&
      !useResetStore.getState().entries[resetKeyOf(adapter.type, file)]?.phase,
    [disabled, session]
  );

  /**
   * Asks once, then spends one reset and clears the lock. `headroom` is the
   * percent left when no limit is close, so the user knows it would be wasted.
   */
  const spendReset = useCallback(
    (file: AuthFileItem, adapter: QuotaAdapter, headroom: number | null = null) => {
      if (!canAct(file, adapter) || !canSpendReset(adapter, file)) return;
      const available = resetsLeftOf(adapter, quotaOf(adapter, file)) ?? undefined;
      showConfirmation({
        title: t('quota_reset.confirm_title'),
        message: createElement(ResetConfirmBody, {
          name: nameOf(file, adapter),
          available,
          headroom,
        }),
        confirmText: t('quota_reset.confirm_button'),
        confirmClassName: confirmStyles.confirm,
        // Close at once: progress and result are shown on the account itself.
        onConfirm: () => {
          // The dialog may have been open for a while; what it promised has to still hold.
          const unchanged =
            canAct(file, adapter) &&
            canSpendReset(adapter, file) &&
            (resetsLeftOf(adapter, quotaOf(adapter, file)) ?? undefined) === available;
          if (unchanged) void run(file, adapter, 'spend');
          else notify(file, adapter, ['toast_changed', 'warning']);
        },
      });
    },
    [canAct, nameOf, notify, run, showConfirmation, t]
  );

  /** Clears the lock only. Never spends, so it needs no confirmation. */
  const unlock = useCallback(
    (file: AuthFileItem, adapter: QuotaAdapter) => {
      if (canAct(file, adapter)) void run(file, adapter, 'unlock');
    },
    [canAct, run]
  );

  /** Reads the account again. Never spends and never unlocks. */
  const recheck = useCallback(
    (file: AuthFileItem, adapter: QuotaAdapter) => {
      if (canAct(file, adapter)) void run(file, adapter, 'check');
    },
    [canAct, run]
  );

  return { spendReset, unlock, recheck };
}

export interface SpendStatus {
  blocked: boolean;
  note: SpendNote | null;
}

/** Looks up, for any account on screen, what earlier attempts still hold it back. */
export function useSpendStatus() {
  const records = useSpendGuard((state) => state.records);
  const apiBase = useAuthStore((state) => state.apiBase);
  return useCallback(
    (file: AuthFileItem, adapter: QuotaAdapter, quota: QuotaCardState | undefined): SpendStatus => {
      const record = records[recordKeyOf(apiBase, adapter, file)];
      if (!record) return { blocked: false, note: null };
      const read = readAccount(adapter, file, quota);
      return { blocked: isSpendBlocked(record, read), note: spendNoteOf(record, read) };
    },
    [apiBase, records]
  );
}

export interface WaitingAccount {
  file: AuthFileItem;
  adapter: QuotaAdapter;
  note: SpendNote | null;
}

/**
 * Checks an unanswered attempt once by itself, at the first moment the reset
 * count can tell what happened. Later checks are the user's.
 */
export function useSettleUnclear(
  accounts: WaitingAccount[],
  recheck: (file: AuthFileItem, adapter: QuotaAdapter) => void
) {
  /** Attempts first seen while still open; one that ended earlier is read on page load anyway. */
  const due = useRef(new Set<string>());
  useEffect(() => {
    const timers = accounts.flatMap(({ file, adapter, note }) => {
      if (note?.kind !== 'waiting') return [];
      const id = `${resetKeyOf(adapter.type, file)}:${note.readableFrom}`;
      const wait = note.readableFrom - Date.now();
      if (wait > 0) due.current.add(id);
      if (!due.current.has(id)) return [];
      return [
        window.setTimeout(
          () => {
            due.current.delete(id);
            recheck(file, adapter);
          },
          Math.max(0, wait) + 50
        ),
      ];
    });
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [accounts, recheck]);
}
