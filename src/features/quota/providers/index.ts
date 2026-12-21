/**
 * 额度提供商适配器 = 数据层（data.ts，React-free）+ 渲染体（*QuotaBody.tsx）。
 *
 * 页面侧以擦除泛型的 QuotaAdapter 视图统一消费（与 AuthFileQuotaSection 的
 * 窄接口 cast 同一模式）；具体状态类型由各 data.ts 的强类型导出承载。
 */

import type { ComponentType } from 'react';
import type { TFunction } from 'i18next';
import { useAuthStore, useQuotaStore } from '@/stores';
import type { AuthFileItem } from '@/types';
import { resetKeyOf } from '../resetFlow';
import { spendGuard, spendRecordKey } from '../spendGuard';
import type { SpendRequest } from '../spendRequest';
import type { QuotaBodyProps } from '../types';
import type { QuotaProviderType, QuotaStore } from './types';
import { ANTIGRAVITY_CONFIG } from './antigravity/data';
import { AntigravityQuotaBody } from './antigravity/AntigravityQuotaBody';
import { CLAUDE_CONFIG } from './claude/data';
import { ClaudeQuotaBody } from './claude/ClaudeQuotaBody';
import { DEVIN_CONFIG } from './devin/data';
import { DevinQuotaBody } from './devin/DevinQuotaBody';
import { CODEX_CONFIG } from './codex/data';
import { CodexQuotaBody } from './codex/CodexQuotaBody';
import { META_CONFIG } from './meta/data';
import { MetaQuotaBody } from './meta/MetaQuotaBody';
import { KIMI_CONFIG } from './kimi/data';
import { KimiQuotaBody } from './kimi/KimiQuotaBody';
import { XAI_CONFIG } from './xai/data';
import { XaiQuotaBody } from './xai/XaiQuotaBody';

/** 所有 provider 额度状态的公共骨架（各 *QuotaState 的结构子集）。 */
export interface QuotaCardState {
  status: 'idle' | 'loading' | 'success' | 'error';
  error?: string;
  errorStatus?: number;
  /** The last reset attempt that was over when the read behind a loaded state began. */
  readAfter?: string | null;
}

export interface QuotaAdapter {
  type: QuotaProviderType;
  i18nPrefix: string;
  filterFn: (file: AuthFileItem) => boolean;
  fetchQuota: (file: AuthFileItem, t: TFunction) => Promise<unknown>;
  spendReset?: (file: AuthFileItem, t: TFunction, request: SpendRequest) => Promise<void>;
  canResetQuota?: (quota: QuotaCardState) => boolean;
  countResets?: (quota: QuotaCardState) => number | null;
  storeSelector: (state: QuotaStore) => Record<string, QuotaCardState>;
  storeSetter: keyof QuotaStore;
  buildLoadingState: () => QuotaCardState;
  buildSuccessState: (data: unknown) => QuotaCardState;
  buildErrorState: (message: string, status?: number) => QuotaCardState;
  Body: ComponentType<QuotaBodyProps<QuotaCardState>>;
}

/** Where the spend guard keeps an account's attempt. */
export const recordKeyOf = (apiBase: string, adapter: QuotaAdapter, file: AuthFileItem) =>
  spendRecordKey(apiBase, resetKeyOf(adapter.type, file));

/** Marks every successful state with the reset attempt it already counts, for all callers alike. */
const adapt = (config: unknown, Body: unknown): QuotaAdapter => {
  const base = config as QuotaAdapter;
  return {
    ...base,
    fetchQuota: async (file, t) => {
      const after = base.spendReset
        ? await spendGuard.lastOver(recordKeyOf(useAuthStore.getState().apiBase, base, file))
        : null;
      return { data: await base.fetchQuota(file, t), after };
    },
    buildSuccessState: (read) => {
      const { data, after } = read as { data: unknown; after: string | null };
      return { ...base.buildSuccessState(data), readAfter: after };
    },
    Body: Body as QuotaAdapter['Body'],
  };
};

export const QUOTA_ADAPTERS: Record<QuotaProviderType, QuotaAdapter> = {
  antigravity: adapt(ANTIGRAVITY_CONFIG, AntigravityQuotaBody),
  claude: adapt(CLAUDE_CONFIG, ClaudeQuotaBody),
  codex: adapt(CODEX_CONFIG, CodexQuotaBody),
  devin: adapt(DEVIN_CONFIG, DevinQuotaBody),
  kimi: adapt(KIMI_CONFIG, KimiQuotaBody),
  meta: adapt(META_CONFIG, MetaQuotaBody),
  xai: adapt(XAI_CONFIG, XaiQuotaBody),
};

export type QuotaMapUpdater = (
  updater: (prev: Record<string, QuotaCardState>) => Record<string, QuotaCardState>
) => void;

/** 取 adapter 对应的 store setter（getState 直读，不建立订阅）。 */
export const getQuotaSetter = (adapter: QuotaAdapter): QuotaMapUpdater =>
  useQuotaStore.getState()[adapter.storeSetter] as unknown as QuotaMapUpdater;

/** 取 adapter 对应的额度缓存快照（getState 直读，不建立订阅）。 */
export const getQuotaMap = (adapter: QuotaAdapter): Record<string, QuotaCardState> =>
  adapter.storeSelector(useQuotaStore.getState() as unknown as QuotaStore);
