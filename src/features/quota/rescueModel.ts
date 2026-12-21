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
import { readLocks, type AccountLock } from './locks';
import type { QuotaProviderType } from './providers/types';
import type { ResetEntry } from './resetFlow';
import type { SpendNote } from './spendGuard';
import type { TankModel, TankStop } from './tankModel';

/** Below this much left, an account counts as near its limit. */
export const NEAR_LIMIT_PERCENT = 20;

export interface TightLimit {
  id: string;
  label: string | null;
  labelKey?: string;
  labelParams?: Record<string, string | number>;
  remaining: number;
  resetMs: number | null;
  /** Models this limit is for, by a pattern on their name; null = the whole account. */
  models: RegExp | null;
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
  /** An account-wide limit is used up. */
  | 'empty'
  /** Shut for a reason no reset or unlock fixes. */
  | 'blocked'
  /** The login is gone; no reset helps. */
  | 'login'
  /** Some models are locked in the proxy; the rest work. */
  | 'partly_locked'
  /** The limit of one model family is used up; the rest work. */
  | 'partly_empty'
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
  /** What an earlier attempt still has to say. */
  note: SpendNote | null;
}

export interface RescueRow extends RescueAccount {
  kind: RescueKind;
  canUnlock: boolean;
  canSpend: boolean;
  /** The action worth the emphasis, or null when nothing here helps. */
  primary: 'spend' | 'unlock' | null;
  hint: RescueHint | null;
}

export type RescueHint =
  /** The locked models have room; clearing the lock is all it takes. */
  | 'unlock_is_enough'
  /** The account's limit is used up, so the lock would come right back. */
  | 'unlock_wont_hold'
  /** Only the locked models' own limit is used up. */
  | 'unlock_wont_hold_models'
  /** Some of the locked models have room, some do not. */
  | 'unlock_helps_some'
  /** The reset is already spent; only the lock is left. */
  | 'only_unlock_left';

/** Kinds that mean the account does no work at all, in step with TankStop. */
const STOP_KINDS: Record<TankStop, RescueKind> = {
  lock: 'locked',
  limit: 'empty',
  blocked: 'blocked',
  login: 'login',
};
export const isStoppedKind = (kind: RescueKind) => Object.values(STOP_KINDS).includes(kind);

export interface RescueModel {
  rows: RescueRow[];
  /** Rows of accounts that do no work, and rows that only need a look. */
  stopped: number;
  attention: number;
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
  /** Built with the same locks and login state, see buildTankModel. */
  tank: TankModel;
  /** The provider would accept a reset now. */
  canSpend: boolean;
  /** An earlier attempt keeps spending off (spendGuard). */
  spendBlocked: boolean;
  note: SpendNote | null;
}

interface WindowLike {
  id?: string;
  label?: string;
  labelKey?: string;
  labelParams?: Record<string, string | number>;
  usedPercent?: number | null;
  resetAtMs?: number | null;
}

const ACCOUNT_WINDOWS = new Set(['five-hour', 'seven-day', 'weekly', 'monthly']);

/**
 * Claude's per-family weekly limits. Mythos counts towards the Fable limit: the
 * proxy treats the two as one family, though Anthropic does not document it.
 */
const FAMILY_WINDOWS: Record<string, RegExp> = {
  'seven-day-opus': /opus/i,
  'seven-day-sonnet': /sonnet/i,
  'seven-day-fable': /fable|mythos/i,
};

export function readTightLimits(
  provider: QuotaProviderType,
  quota: unknown,
  tank: TankModel,
  nowMs: number
): TightLimit[] {
  if (tank.status !== 'success') return [];
  let limits: TightLimit[];
  if (provider === 'claude' || provider === 'codex') {
    limits = ((quota as { windows?: WindowLike[] }).windows ?? []).flatMap((window) => {
      if (!window.id || typeof window.usedPercent !== 'number') return [];
      // Side limits (code review, cowork, single Codex features) stop no ordinary work.
      const models = FAMILY_WINDOWS[window.id] ?? null;
      if (!models && !ACCOUNT_WINDOWS.has(window.id)) return [];
      // Past its refill time the window has started over since it was read.
      if (typeof window.resetAtMs === 'number' && window.resetAtMs <= nowMs) return [];
      return [
        {
          id: window.id,
          label: window.label ?? null,
          labelKey: window.labelKey,
          labelParams: window.labelParams,
          remaining: Math.min(100, Math.max(0, 100 - window.usedPercent)),
          resetMs: window.resetAtMs ?? null,
          models,
        },
      ];
    });
  } else {
    limits = [
      { id: 'level', remaining: tank.level, resetMs: tank.levelResetMs },
      { id: 'weekly', remaining: tank.weekly, resetMs: tank.weeklyResetMs },
    ].flatMap(({ id, remaining, resetMs }) =>
      remaining === null ? [] : [{ id, label: null, remaining, resetMs, models: null }]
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

const KIND_ORDER: RescueKind[] = [
  'notice',
  'locked',
  'empty',
  'blocked',
  'login',
  'partly_locked',
  'partly_empty',
  'low',
];

const isUsedUp = (limit: TightLimit) => limit.remaining <= 0;

/** The lock would come back at once, because the limit behind it is used up. */
const isCovered = (lock: AccountLock, limits: readonly TightLimit[]) =>
  limits.some(
    (limit) =>
      isUsedUp(limit) &&
      (limit.models === null || (lock.model !== null && limit.models.test(lock.model)))
  );

const kindOf = (
  tank: TankModel,
  limits: readonly TightLimit[]
): Exclude<RescueKind, 'notice'> | null => {
  if (tank.stopped) return STOP_KINDS[tank.stopped] as Exclude<RescueKind, 'notice'>;
  if (tank.partlyLocked) return 'partly_locked';
  if (limits.some(isUsedUp)) return 'partly_empty';
  return limits.length > 0 ? 'low' : null;
};

function adviceFor(
  locks: readonly AccountLock[],
  limits: readonly TightLimit[],
  { loaded, canUnlock, canSpend }: { loaded: boolean; canUnlock: boolean; canSpend: boolean }
): Pick<RescueRow, 'primary' | 'hint'> {
  const accountUsedUp = limits.some((limit) => limit.models === null && isUsedUp(limit));
  const spend = canSpend ? 'spend' : null;
  if (!canUnlock) return { primary: accountUsedUp ? spend : null, hint: null };
  // Limits unknown: unlocking is free, so it is the thing to try.
  if (!loaded) return { primary: 'unlock', hint: null };

  const clearable = locks.filter((lock) => lock.clearable);
  const covered = clearable.filter((lock) => isCovered(lock, limits)).length;
  if (covered === 0) return { primary: 'unlock', hint: 'unlock_is_enough' };
  if (covered < clearable.length) return { primary: 'unlock', hint: 'unlock_helps_some' };
  // Unlocking is still possible here but pointless, so it gets no emphasis.
  return {
    primary: spend,
    hint: accountUsedUp ? 'unlock_wont_hold' : 'unlock_wont_hold_models',
  };
}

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
    const limits = readTightLimits(input.provider, input.quota, input.tank, nowMs);
    const resets = readFreeResets(input, nowMs);
    const { note } = input;
    const account: RescueAccount = {
      key: input.key,
      tank: input.tank,
      locks,
      limits,
      resets,
      note,
    };
    const entry = entries[input.key];
    const busy = Boolean(entry?.phase);
    const kind = kindOf(input.tank, limits) ?? (note || entry?.outcome || busy ? 'notice' : null);

    if (!kind) {
      if (resets.count > 0) spare.push(account);
      if (locks.length > 0) otherLocks.push(account);
      continue;
    }

    const beyondReset = kind === 'login' || kind === 'blocked';
    const clearable = !beyondReset && locks.some((lock) => lock.clearable);
    const owed = note?.kind === 'unlock_owed';
    // An unfinished reset can be unlocked even if the proxy does not say whether
    // there is a lock; otherwise nothing could be done for the account.
    const canUnlock =
      clearable || owed || (!beyondReset && note !== null && !input.file.cooldownSnapshot?.records);
    const canSpend = !beyondReset && resets.spendable && !input.spendBlocked;
    rows.push({
      ...account,
      kind,
      canUnlock,
      canSpend,
      ...(owed
        ? { primary: 'unlock', hint: 'only_unlock_left' }
        : adviceFor(locks, limits, {
            loaded: input.tank.status === 'success',
            canUnlock: clearable,
            canSpend,
          })),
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
  const stopped = rows.filter((row) => isStoppedKind(row.kind)).length;
  const attention = rows.filter((row) => row.kind !== 'notice').length - stopped;
  return { rows, stopped, attention, spare, otherLocks, locksUnknown, pending };
}
