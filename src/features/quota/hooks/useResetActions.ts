/**
 * Reset and unlock actions, shared by the quota page and the auth-file cards.
 * The rules live in resetFlow.ts; this hook adds the one confirmation, the
 * messages, and the re-reads that show what really happened.
 */

import { createElement, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { authFilesApi } from '@/services/api';
import {
  captureQuotaCacheGeneration,
  commitIfQuotaCacheCurrent,
  useNotificationStore,
  useQuotaStore,
} from '@/stores';
import type { AuthFileItem } from '@/types';
import { normalizeAuthIndex } from '@/utils/authIndex';
import { getStatusFromError } from '@/utils/quota';
import { getQuotaCacheKey, getQuotaDisplayName } from '@/utils/quota/identity';
import { ResetConfirmBody } from '../components/ResetConfirmBody';
import { getQuotaMap, getQuotaSetter, type QuotaAdapter } from '../providers';
import { readLocks } from '../rescueModel';
import { isSpendBlocked, resetKeyOf, useResetStore, type ResetMode } from '../resetFlow';
import { messageOf } from '../spendRequest';

export interface SpendContext {
  /** Free resets the account holds, for the confirmation text. */
  available?: number;
  /** Percent left when no limit is close, so the user knows the reset would be wasted. */
  headroom?: number | null;
}

export interface UseResetActionsOptions {
  disabled: boolean;
  /** Re-reads the account list on screen; without it only this account is looked up. */
  reloadFiles?: () => Promise<AuthFileItem[] | null>;
  /** Called after any outcome, for screens that re-read their own list. */
  onFinished?: () => void;
}

const accountNameOf = (file: AuthFileItem) => file.email?.trim() || getQuotaDisplayName(file);

export function useResetActions({ disabled, reloadFiles, onFinished }: UseResetActionsOptions) {
  const { t } = useTranslation();
  const showNotification = useNotificationStore((state) => state.showNotification);
  const showConfirmation = useNotificationStore((state) => state.showConfirmation);
  const session = useQuotaStore((state) => state.cacheGeneration);

  /** Shows the refilled limits. The old ones stay on screen until the new ones are in. */
  const rereadQuota = useCallback(
    async (file: AuthFileItem, adapter: QuotaAdapter, spent: boolean) => {
      const cacheKey = getQuotaCacheKey(file);
      const generation = captureQuotaCacheGeneration(file.name);
      const setQuota = getQuotaSetter(adapter);
      try {
        const data = await adapter.fetchQuota(file, t);
        commitIfQuotaCacheCurrent(generation, () =>
          setQuota((prev) => ({ ...prev, [cacheKey]: adapter.buildSuccessState(data) }))
        );
      } catch (error) {
        // After a spend the old numbers are wrong, and keeping them would invite a second one.
        if (!spent) return;
        commitIfQuotaCacheCurrent(generation, () =>
          setQuota((prev) => ({
            ...prev,
            [cacheKey]: adapter.buildErrorState(messageOf(error), getStatusFromError(error)),
          }))
        );
      }
    },
    [t]
  );

  const run = useCallback(
    async (file: AuthFileItem, adapter: QuotaAdapter, mode: ResetMode) => {
      const name = accountNameOf(file);
      const authIndex = normalizeAuthIndex(file['auth_index'] ?? file.authIndex);
      const startedIn = useQuotaStore.getState().cacheGeneration;
      const outcome = await useResetStore.getState().run(resetKeyOf(adapter.type, file), mode, {
        spend: async () => adapter.spendReset?.(file, t),
        unlock: async () => {
          if (!authIndex) throw new Error(t(`${adapter.i18nPrefix}.missing_auth_index`));
          await authFilesApi.clearQuotaLock(authIndex);
        },
        isCurrent: () => useQuotaStore.getState().cacheGeneration === startedIn,
      });
      if (!outcome || outcome.kind === 'stale') return;

      if (mode === 'spend' && outcome.kind !== 'spend_failed') {
        void rereadQuota(file, adapter, outcome.kind !== 'spend_unknown');
      }
      onFinished?.();
      const files = reloadFiles
        ? await reloadFiles()
        : await authFilesApi.list({ name: file.name, authIndex: authIndex ?? undefined }).then(
            (response) => response.files,
            () => null
          );

      if (outcome.kind === 'spend_failed') {
        showNotification(t('quota_reset.toast_not_spent', { name }), 'error');
      } else if (outcome.kind === 'spend_unknown') {
        showNotification(t('quota_reset.toast_unknown', { name }), 'warning');
      } else if (outcome.kind === 'lock_failed') {
        showNotification(
          t(outcome.spent ? 'quota_reset.toast_spent_locked' : 'quota_reset.toast_lock_failed', {
            name,
          }),
          'error'
        );
      } else {
        // Trust the proxy's own list over its "ok": some locks have another cause.
        const after = files?.find(
          (candidate) => candidate.name === file.name && candidate.authIndex === file.authIndex
        );
        const stillLocked = after ? readLocks(after, Date.now()).length > 0 : false;
        const message = outcome.spent
          ? stillLocked
            ? 'quota_reset.toast_spent_still_locked'
            : 'quota_reset.toast_spent'
          : stillLocked
            ? 'quota_reset.toast_still_locked'
            : 'quota_reset.toast_unlocked';
        showNotification(t(message, { name }), stillLocked ? 'warning' : 'success');
      }
    },
    [onFinished, reloadFiles, rereadQuota, showNotification, t]
  );

  const canAct = useCallback(
    (file: AuthFileItem, adapter: QuotaAdapter) =>
      !disabled &&
      !file.disabled &&
      session === useQuotaStore.getState().cacheGeneration &&
      !useResetStore.getState().entries[resetKeyOf(adapter.type, file)]?.phase,
    [disabled, session]
  );

  /** Asks once, then spends one reset and clears the proxy lock. */
  const spendReset = useCallback(
    (file: AuthFileItem, adapter: QuotaAdapter, context: SpendContext = {}) => {
      if (!adapter.spendReset || !canAct(file, adapter)) return;
      if (getQuotaMap(adapter)[getQuotaCacheKey(file)]?.status === 'loading') return;
      if (isSpendBlocked(useResetStore.getState().entries[resetKeyOf(adapter.type, file)])) return;
      showConfirmation({
        title: t('quota_reset.confirm_title'),
        message: createElement(ResetConfirmBody, { name: accountNameOf(file), ...context }),
        confirmText: t('quota_reset.confirm_button'),
        variant: 'primary',
        // Close at once: progress and result are shown on the account itself.
        onConfirm: () => {
          if (canAct(file, adapter)) void run(file, adapter, 'spend');
        },
      });
    },
    [canAct, run, showConfirmation, t]
  );

  /** Clears the proxy lock only. Never spends, so it needs no confirmation. */
  const unlock = useCallback(
    (file: AuthFileItem, adapter: QuotaAdapter) => {
      if (canAct(file, adapter)) void run(file, adapter, 'unlock');
    },
    [canAct, run]
  );

  return { spendReset, unlock };
}
