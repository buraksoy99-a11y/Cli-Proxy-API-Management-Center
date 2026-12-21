/**
 * What the reset section at the top of the quota page shows: which accounts are
 * held back, by what, and which action actually helps.
 *
 * Two independent things can hold an account back, and mixing them up wastes
 * resets: the provider's own limit (only a reset or time helps) and the proxy's
 * lock, set after a 429 and kept until its deadline even when the limit has
 * long been refilled (clearing it is free).
 *
 * Pure: `nowMs` and all state are passed in.
 */

import type { AuthFileItem } from '@/types';
import type { QuotaProviderType } from './providers/types';
import type { ResetEntry } from './resetFlow';
import type { TankModel } from './tankModel';

/** Below this much left, an account counts as near its limit. */
export const NEAR_LIMIT_PERCENT = 20;

/** Lock causes POST /reset-quota clears; the proxy keeps every other deadline. */
const CLEARABLE_REASONS = new Set(['quota', 'credential_quota', 'unknown']);

export interface AccountLock {
  /** null = the whole account. */
  model: string | null;
  reason: string;
  untilMs: number;
  clearable: boolean;
}

export interface TightLimit {
  id: string;
  label: string | null;
  labelKey?: string;
  labelParams?: Record<string, string | number>;
  remaining: number;
  resetMs: number | null;
}

export interface FreeResets {
  count: number;
  /** A reset can be spent right now. */
  spendable: boolean;
  /** When the next one is lost if unused. */
  expiresAtMs: number | null;
  /** Provider-side wait before the next reset may be used. */
  availableFromMs: number | null;
  /** Only accepted after the account has hit a limit. */
  needsLimit: boolean;
  /** The provider did not say how many there are. */
  unknown: boolean;
}

export type RescueKind =
  /** Every model is locked in the proxy. */
  | 'locked'
  /** Some models are locked in the proxy. */
  | 'partly_locked'
  /** The login is gone; no reset helps. */
  | 'login'
  /** A limit is used up. */
  | 'empty'
  /** A limit is nearly used up. */
  | 'low'
  /** Nothing is wrong any more, but a finished action still has something to say. */
  | 'notice';

export interface RescueAccount {
  key: string;
  tank: TankModel;
  locks: AccountLock[];
  limits: TightLimit[];
  resets: FreeResets;
}

export interface RescueRow extends RescueAccount {
  kind: RescueKind;
  canUnlock: boolean;
  canSpend: boolean;
  /** The action worth the emphasis, or null when nothing here helps. */
  primary: 'spend' | 'unlock' | null;
  hint: 'unlock_is_enough' | 'unlock_wont_hold' | null;
}

export interface RescueModel {
  rows: RescueRow[];
  /** Healthy accounts that hold free resets, soonest to expire first. */
  spare: RescueAccount[];
  /** Model locks with a cause no reset fixes, on accounts not listed above. */
  otherLocks: RescueAccount[];
  /** The proxy would not say which accounts it has locked. */
  locksUnknown: boolean;
  /** Accounts whose quota is still being read. */
  pending: number;
}

export interface RescueInput {
  key: string;
  file: AuthFileItem;
  provider: QuotaProviderType;
  quota: unknown;
  tank: TankModel;
  loginLost: boolean;
  canSpend: boolean;
}

export function readLocks(file: AuthFileItem, nowMs: number): AccountLock[] {
  const snapshot = file.cooldownSnapshot;
  if (!snapshot?.records) return [];
  return snapshot.records
    .map((record): AccountLock => ({
      model: record.scope === 'credential' ? null : (record.modelKey ?? null),
      reason: record.reason,
      // Anchored on receipt, so a proxy clock that is off cannot shift the countdown.
      untilMs: snapshot.receivedAtMs + record.remainingSeconds * 1000,
      clearable: CLEARABLE_REASONS.has(record.reason),
    }))
    .filter((lock) => lock.untilMs > nowMs)
    .sort((a, b) => Number(a.model !== null) - Number(b.model !== null) || b.untilMs - a.untilMs);
}

interface WindowLike {
  id?: string;
  label?: string;
  labelKey?: string;
  labelParams?: Record<string, string | number>;
  usedPercent?: number | null;
  resetAtMs?: number | null;
}

/** Limits that do not stop ordinary work: code review and per-feature Codex limits. */
const isSideWindow = (provider: QuotaProviderType, id: string) =>
  provider === 'codex' && !['five-hour', 'weekly', 'monthly'].includes(id);

export function readTightLimits(
  provider: QuotaProviderType,
  quota: unknown,
  tank: TankModel
): TightLimit[] {
  if (tank.status !== 'success') return [];
  let limits: TightLimit[];
  if (provider === 'claude' || provider === 'codex') {
    limits = ((quota as { windows?: WindowLike[] }).windows ?? []).flatMap((window) => {
      if (!window.id || isSideWindow(provider, window.id)) return [];
      if (typeof window.usedPercent !== 'number') return [];
      return [
        {
          id: window.id,
          label: window.label ?? null,
          labelKey: window.labelKey,
          labelParams: window.labelParams,
          remaining: Math.min(100, Math.max(0, 100 - window.usedPercent)),
          resetMs: window.resetAtMs ?? null,
        },
      ];
    });
  } else {
    limits = [
      { id: 'level', remaining: tank.level, resetMs: tank.levelResetMs },
      { id: 'weekly', remaining: tank.weekly, resetMs: tank.weeklyResetMs },
    ].flatMap(({ id, remaining, resetMs }) =>
      remaining === null ? [] : [{ id, label: null, remaining, resetMs }]
    );
  }
  return limits
    .filter((limit) => limit.remaining < NEAR_LIMIT_PERCENT)
    .sort((a, b) => a.remaining - b.remaining || (b.resetMs ?? 0) - (a.resetMs ?? 0));
}

const parseMs = (value: unknown): number | null => {
  const ms = typeof value === 'string' && value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};

export function readFreeResets(
  input: Pick<RescueInput, 'provider' | 'quota' | 'tank' | 'canSpend'>,
  nowMs: number
): FreeResets {
  const base: FreeResets = {
    count: input.tank.freeResets,
    spendable: input.canSpend && input.tank.freeResets > 0,
    expiresAtMs: null,
    availableFromMs: null,
    needsLimit: false,
    unknown: false,
  };
  if (input.tank.status !== 'success') return base;

  if (input.provider === 'claude') {
    const state = input.quota as {
      resetsUnknown?: boolean;
      resetGrants?: {
        expiresAt?: string | null;
        cooldownUntil?: string | null;
        needsLimit?: boolean;
      } | null;
    };
    const wait = parseMs(state.resetGrants?.cooldownUntil);
    return {
      ...base,
      expiresAtMs: parseMs(state.resetGrants?.expiresAt),
      availableFromMs: wait !== null && wait > nowMs ? wait : null,
      needsLimit: state.resetGrants?.needsLimit === true,
      unknown: state.resetsUnknown === true,
    };
  }
  if (input.provider === 'codex') {
    const credits =
      (input.quota as { rateLimitResetCredits?: { expiresAt?: string }[] }).rateLimitResetCredits ??
      [];
    const expiries = credits
      .map((credit) => parseMs(credit.expiresAt))
      .filter((ms): ms is number => ms !== null && ms > nowMs);
    return { ...base, expiresAtMs: expiries.length ? Math.min(...expiries) : null };
  }
  return base;
}

const KIND_ORDER: RescueKind[] = ['notice', 'locked', 'partly_locked', 'empty', 'login', 'low'];

const kindOf = (
  input: RescueInput,
  locks: AccountLock[],
  limits: TightLimit[]
): Exclude<RescueKind, 'notice'> | null => {
  if (input.loginLost) return 'login';
  if (locks.some((lock) => lock.model === null)) return 'locked';
  if (locks.some((lock) => lock.clearable)) return 'partly_locked';
  if (limits.some((limit) => limit.remaining <= 0)) return 'empty';
  return limits.length > 0 ? 'low' : null;
};

export function buildRescueModel(
  inputs: readonly RescueInput[],
  entries: Record<string, ResetEntry>,
  nowMs: number
): RescueModel {
  const rows: RescueRow[] = [];
  const spare: RescueAccount[] = [];
  const otherLocks: RescueAccount[] = [];
  let locksUnknown = false;
  let pending = 0;

  for (const input of inputs) {
    if (input.file.cooldownSnapshot?.records === null) locksUnknown = true;
    if (input.tank.status === 'idle' || input.tank.status === 'loading') pending += 1;

    const locks = readLocks(input.file, nowMs);
    const limits = readTightLimits(input.provider, input.quota, input.tank);
    const resets = readFreeResets(input, nowMs);
    const account: RescueAccount = { key: input.key, tank: input.tank, locks, limits, resets };
    const entry = entries[input.key];
    const found = kindOf(input, locks, limits);
    const kind = found ?? (entry?.outcome ? 'notice' : null);

    if (!kind) {
      if (resets.count > 0) spare.push(account);
      if (locks.length > 0) otherLocks.push(account);
      continue;
    }

    const loaded = input.tank.status === 'success';
    const exhausted = limits.some((limit) => limit.remaining <= 0);
    const canUnlock = kind !== 'login' && locks.some((lock) => lock.clearable);
    const canSpend = kind !== 'login' && resets.spendable;
    const unlockIsEnough = canUnlock && loaded && !exhausted;
    rows.push({
      ...account,
      kind,
      canUnlock,
      canSpend,
      // Unlocking an exhausted account is possible but pointless, so it gets no emphasis.
      primary: unlockIsEnough
        ? 'unlock'
        : canSpend
          ? 'spend'
          : canUnlock && !exhausted
            ? 'unlock'
            : null,
      hint: unlockIsEnough
        ? 'unlock_is_enough'
        : canUnlock && exhausted
          ? 'unlock_wont_hold'
          : null,
    });
  }

  const tightest = (row: RescueRow) => row.limits[0]?.remaining ?? 100;
  rows.sort(
    (a, b) =>
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      tightest(a) - tightest(b) ||
      a.key.localeCompare(b.key)
  );
  spare.sort(
    (a, b) =>
      (a.resets.expiresAtMs ?? Infinity) - (b.resets.expiresAtMs ?? Infinity) ||
      a.key.localeCompare(b.key)
  );
  return { rows, spare, otherLocks, locksUnknown, pending };
}

export interface LockGroup {
  /** null = the whole account. */
  models: string[] | null;
  untilMs: number;
  reason: string;
}

/** Locks that end in the same minute for the same cause read as one line. */
export function groupLocks(locks: readonly AccountLock[]): LockGroup[] {
  const groups = new Map<string, LockGroup>();
  for (const lock of locks) {
    if (lock.model === null) {
      groups.set('account', { models: null, untilMs: lock.untilMs, reason: lock.reason });
      continue;
    }
    // A model lock that ends no later than the account's own adds nothing.
    const whole = groups.get('account');
    if (whole && lock.untilMs <= whole.untilMs) continue;
    const id = `${Math.round(lock.untilMs / 60_000)}:${lock.reason}`;
    const group = groups.get(id);
    if (group?.models) group.models.push(lock.model);
    else groups.set(id, { models: [lock.model], untilMs: lock.untilMs, reason: lock.reason });
  }
  return [...groups.values()];
}
