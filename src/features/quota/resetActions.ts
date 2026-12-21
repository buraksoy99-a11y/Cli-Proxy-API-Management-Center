/**
 * Binds the reset flow to real accounts: the provider's spend request, the
 * proxy's unlock, and the re-reads that show what really happened. React-free;
 * the hook in hooks/useResetActions.ts adds the confirmation and the messages.
 */

import type { TFunction } from 'i18next';
import { authFilesApi } from '@/services/api';
import {
  captureQuotaCacheGeneration,
  commitIfQuotaCacheCurrent,
  useAuthStore,
  useQuotaStore,
} from '@/stores';
import type { AuthFileItem } from '@/types';
import { normalizeAuthIndex } from '@/utils/authIndex';
import { getStatusFromError } from '@/utils/quota';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import { isLockHeld } from './locks';
import {
  getQuotaMap,
  getQuotaSetter,
  recordKeyOf,
  type QuotaAdapter,
  type QuotaCardState,
} from './providers';
import { resetKeyOf, useResetStore, type ResetMode, type ResetOutcome } from './resetFlow';
import { isSpendBlocked, useSpendGuard, type AccountRead } from './spendGuard';
import { messageOf } from './spendRequest';

export const quotaOf = (adapter: QuotaAdapter, file: AuthFileItem): QuotaCardState | undefined =>
  getQuotaMap(adapter)[getQuotaCacheKey(file)];

/** Null when nothing can be said about resets: not loaded, or the provider kept quiet. */
export const resetsLeftOf = (adapter: QuotaAdapter, quota: QuotaCardState | undefined) =>
  quota?.status === 'success' ? (adapter.countResets?.(quota) ?? null) : null;

export const readAccount = (
  adapter: QuotaAdapter,
  quota: QuotaCardState | undefined
): AccountRead => ({
  after: quota?.readAfter ?? null,
  resetsLeft: resetsLeftOf(adapter, quota),
});

/** Whether a reset may be spent on the account right now, by everything the panel knows. */
export const canSpendReset = (adapter: QuotaAdapter, file: AuthFileItem): boolean => {
  const quota = quotaOf(adapter, file);
  return (
    Boolean(adapter.spendReset) &&
    quota?.status === 'success' &&
    Boolean(adapter.canResetQuota?.(quota)) &&
    !isSpendBlocked(
      useSpendGuard.getState().records[recordKeyOf(useAuthStore.getState().apiBase, adapter, file)],
      readAccount(adapter, quota)
    )
  );
};

async function rereadQuota(
  file: AuthFileItem,
  adapter: QuotaAdapter,
  t: TFunction,
  keepOld: boolean
) {
  const cacheKey = getQuotaCacheKey(file);
  const generation = captureQuotaCacheGeneration(file.name);
  const commit = (state: QuotaCardState) =>
    commitIfQuotaCacheCurrent(generation, () =>
      getQuotaSetter(adapter)((prev) => ({ ...prev, [cacheKey]: state }))
    );
  try {
    commit(adapter.buildSuccessState(await adapter.fetchQuota(file, t)));
  } catch (error) {
    // A read that was dropped for this one left "loading" behind; that has to end too.
    if (keepOld && quotaOf(adapter, file)?.status !== 'loading') return;
    commit(adapter.buildErrorState(messageOf(error), getStatusFromError(error)));
  }
}

/** Null when nothing ran because another operation is under way on the account. */
export async function runReset(
  file: AuthFileItem,
  adapter: QuotaAdapter,
  mode: ResetMode,
  t: TFunction,
  /** Re-reads the account list on screen while the account still shows as busy. */
  refreshList?: () => unknown
): Promise<ResetOutcome | null> {
  const authIndex = normalizeAuthIndex(file['auth_index'] ?? file.authIndex);
  const session = useQuotaStore.getState().cacheGeneration;
  const { apiBase } = useAuthStore.getState();

  return useResetStore.getState().run(resetKeyOf(adapter.type, file), mode, {
    recordKey: recordKeyOf(apiBase, adapter, file),
    read: () => readAccount(adapter, quotaOf(adapter, file)),
    spend: async (request) => {
      if (!adapter.spendReset) throw new Error('This provider has no resets');
      await adapter.spendReset(file, t, request);
    },
    unlock: async () => {
      if (!authIndex) throw new Error(t(`${adapter.i18nPrefix}.missing_auth_index`));
      await authFilesApi.clearQuotaLock(authIndex);
    },
    // Asked for this account alone, so parallel resets cannot cancel each other's check.
    lockHeld: () =>
      authFilesApi.list({ name: file.name, authIndex: authIndex ?? undefined }).then(
        ({ files }) =>
          isLockHeld(
            files.find(
              (candidate) =>
                candidate.name === file.name &&
                normalizeAuthIndex(candidate['auth_index'] ?? candidate.authIndex) === authIndex
            ),
            Date.now()
          ),
        () => null
      ),
    refreshList: async () => {
      await refreshList?.();
    },
    dropReads: () => useQuotaStore.getState().dropQuotaReads(file.name),
    reread: (keepOld) => rereadQuota(file, adapter, t, keepOld),
    isCurrent: () =>
      useQuotaStore.getState().cacheGeneration === session &&
      useAuthStore.getState().apiBase === apiBase,
  });
}
