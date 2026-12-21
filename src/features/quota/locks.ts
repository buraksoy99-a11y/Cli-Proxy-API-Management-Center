/**
 * The proxy's own locks on an account, read from the account list. A lock is
 * set after a 429 and kept until its deadline even when the provider's limit
 * has long been refilled. Pure: `nowMs` is passed in.
 */

import type { AuthFileItem } from '@/types';

/**
 * Lock causes POST /reset-quota clears; the proxy keeps every other deadline.
 * `unknown` is not one of them: the proxy uses it for causes it could not tie to quota.
 */
const CLEARABLE_REASONS = new Set(['quota', 'credential_quota']);
const LOGIN_REASONS = new Set(['unauthorized', 'invalid_grant']);

export interface AccountLock {
  /** null = the whole account. */
  model: string | null;
  reason: string;
  untilMs: number;
  clearable: boolean;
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

/**
 * Whether a lock an unlock should have cleared is still there. Null when the
 * proxy did not say. Locks on single models with another cause do not count.
 */
export function isLockHeld(file: AuthFileItem | undefined, nowMs: number): boolean | null {
  if (!file?.cooldownSnapshot?.records) return null;
  return readLocks(file, nowMs).some((lock) => lock.clearable || lock.model === null);
}

/** What keeps the whole account from working, as far as locks tell. */
export function wholeLockKind(locks: readonly AccountLock[]): 'login' | 'blocked' | 'lock' | null {
  const whole = locks.filter((lock) => lock.model === null);
  if (whole.some((lock) => LOGIN_REASONS.has(lock.reason))) return 'login';
  // Clearing the quota lock changes nothing while another one stays.
  if (whole.some((lock) => !lock.clearable)) return 'blocked';
  return whole.length > 0 ? 'lock' : null;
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
  let wholeUntilMs = 0;
  for (const lock of locks) {
    if (lock.model === null) {
      wholeUntilMs = Math.max(wholeUntilMs, lock.untilMs);
      const id = `account:${lock.reason}`;
      if (!groups.has(id)) {
        groups.set(id, { models: null, untilMs: lock.untilMs, reason: lock.reason });
      }
      continue;
    }
    // A model lock that ends no later than the account's own adds nothing.
    if (lock.untilMs <= wholeUntilMs) continue;
    const id = `${Math.round(lock.untilMs / 60_000)}:${lock.reason}`;
    const group = groups.get(id);
    if (group?.models) group.models.push(lock.model);
    else groups.set(id, { models: [lock.model], untilMs: lock.untilMs, reason: lock.reason });
  }
  return [...groups.values()];
}
