import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import { RescuePanel } from '@/features/quota/components/RescuePanel';
import { ResetConfirmBody } from '@/features/quota/components/ResetConfirmBody';
import { buildRescueModel, groupLocks, type RescueInput } from '@/features/quota/rescueModel';
import type { ResetEntry } from '@/features/quota/resetFlow';
import { buildFarmSummary, buildTankModel } from '@/features/quota/tankModel';
import type { AuthFileCooldown, AuthFileItem } from '@/types';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const H = 3_600_000;

const lock = (model: string | null, reason = 'quota', seconds = 4320): AuthFileCooldown => ({
  scope: model ? 'model' : 'credential',
  ...(model ? { modelKey: model } : {}),
  reason,
  retryAt: new Date(NOW + seconds * 1000).toISOString(),
  remainingSeconds: seconds,
});

const claude = (
  name: string,
  { five = 10, week = 10, grants = 0, locks = [] as AuthFileCooldown[] | null, lost = false } = {}
): RescueInput => {
  const quota = {
    status: 'success',
    windows: [
      { id: 'five-hour', label: '5 saatlik limit', usedPercent: five, resetAtMs: NOW + 2 * H },
      { id: 'seven-day', label: '7 günlük limit', usedPercent: week, resetAtMs: NOW + 50 * H },
    ],
    resetGrants: grants
      ? {
          availableCount: grants,
          nextGrantId: 'g',
          expiresAt: new Date(NOW + 72 * H).toISOString(),
          cooldownUntil: null,
        }
      : null,
  };
  const file: AuthFileItem = {
    name,
    cooldownSnapshot: { receivedAtMs: NOW, records: locks },
  };
  return {
    key: name,
    file,
    provider: 'claude',
    quota,
    tank: buildTankModel({ key: name, name, provider: 'claude', quota }),
    loginLost: lost,
    canSpend: grants > 0,
  };
};
const build = (inputs: RescueInput[], entries: Record<string, ResetEntry> = {}) =>
  buildRescueModel(inputs, entries, NOW);

describe('rescue model', () => {
  test('orders held-back accounts by how badly they are stuck', () => {
    const model = build([
      claude('healthy'),
      claude('low', { week: 92 }),
      claude('empty', { five: 100 }),
      claude('models', { locks: [lock('claude-opus-5-6')] }),
      claude('locked', { locks: [lock(null, 'credential_quota')] }),
    ]);
    expect(model.rows.map((row) => [row.key, row.kind])).toEqual([
      ['locked', 'locked'],
      ['models', 'partly_locked'],
      ['empty', 'empty'],
      ['low', 'low'],
    ]);
  });

  test('a stale lock on an account with room left calls for unlocking, not a reset', () => {
    const [row] = build([claude('a', { grants: 2, locks: [lock(null)] })]).rows;
    expect(row).toMatchObject({ primary: 'unlock', hint: 'unlock_is_enough', canSpend: true });
  });

  test('a used-up limit calls for a reset, and warns that unlocking alone will not hold', () => {
    const [row] = build([claude('a', { five: 100, grants: 1, locks: [lock(null)] })]).rows;
    expect(row).toMatchObject({ primary: 'spend', hint: 'unlock_wont_hold', canUnlock: true });
  });

  test('does not push an unlock that cannot hold when there is no reset to spend', () => {
    const [row] = build([claude('a', { five: 100, locks: [lock(null)] })]).rows;
    expect(row).toMatchObject({ primary: null, canUnlock: true, hint: 'unlock_wont_hold' });
  });

  test('offers nothing that cannot work: lost logins and locks unrelated to quota', () => {
    const model = build([
      claude('lost', { grants: 1, locks: [lock(null, 'unauthorized')], lost: true }),
      claude('unsupported', { locks: [lock('x', 'model_not_supported')] }),
    ]);
    expect(model.rows[0]).toMatchObject({
      kind: 'login',
      primary: null,
      canSpend: false,
      canUnlock: false,
    });
    expect(model.rows).toHaveLength(1);
    expect(model.otherLocks.map((account) => account.key)).toEqual(['unsupported']);
  });

  test('drops locks that have run out and says when the proxy hides them', () => {
    const ended = claude('a', { locks: [lock(null, 'quota', 30)] });
    expect(buildRescueModel([ended], {}, NOW + 31_000).rows).toEqual([]);
    expect(build([claude('b', { locks: null })]).locksUnknown).toBe(true);
  });

  test('keeps an account listed while a finished action still needs attention', () => {
    const entries: Record<string, ResetEntry> = {
      a: { phase: null, outcome: { kind: 'lock_failed', spent: true, message: '502' } },
    };
    expect(build([claude('a')], entries).rows[0].kind).toBe('notice');
  });

  test('groups model locks that end together and folds them into an account lock', () => {
    const rows = build([
      claude('a', { locks: [lock('m1'), lock('m2'), lock('m3', 'quota', 60)] }),
    ]).rows;
    expect(groupLocks(rows[0].locks).map((group) => group.models)).toEqual([['m1', 'm2'], ['m3']]);
    const whole = build([claude('a', { locks: [lock('m1'), lock(null)] })]).rows;
    expect(groupLocks(whole[0].locks).map((group) => group.models)).toEqual([null]);
  });

  test('a locked account with a full tank is not counted as working', () => {
    const tank = { ...claude('a').tank, lockedUntilMs: NOW + H };
    expect(buildFarmSummary([tank, claude('b').tank], ['claude'], NOW)).toMatchObject({
      working: 1,
      blocked: 1,
      resting: 0,
    });
  });
});

describe('rescue panel', () => {
  let previous = 'en';
  beforeAll(async () => {
    previous = i18n.language;
    await i18n.changeLanguage('tr');
  });
  afterAll(async () => {
    await i18n.changeLanguage(previous);
  });

  const render = (inputs: RescueInput[], entries: Record<string, ResetEntry> = {}) =>
    renderToStaticMarkup(
      createElement(RescuePanel, {
        model: build(inputs, entries),
        entries,
        nowMs: NOW,
        resolvedTheme: 'light',
        loading: false,
        disabled: false,
        onSpend: () => {},
        onUnlock: () => {},
        onDismiss: () => {},
        onJump: () => {},
      })
    );

  test('names the locked models, the end time and the way out', () => {
    const markup = render([
      claude('ana', { five: 100, grants: 2, locks: [lock('claude-opus-5-6')] }),
    ]);
    expect(markup).toContain('1 hesapta sorun var');
    expect(markup).toContain('claude-opus-5-6');
    expect(markup).toContain('1 sa 12 dk sonra');
    expect(markup).toContain('2 bedava reset, son kullanma');
    expect(markup).toContain('1 reset harca');
    expect(markup).toContain('Sadece kilidi kaldır');
  });

  test('after a spent reset with a stuck lock, only the unlock retry is offered', () => {
    const markup = render([claude('ana', { grants: 1, locks: [lock(null)] })], {
      ana: { phase: null, outcome: { kind: 'lock_failed', spent: true, message: '502' } },
    });
    expect(markup).toContain('Reset harcandı ama proxy kilidi kaldırılamadı');
    expect(markup).toContain('Kilidi tekrar kaldırmayı dene');
    expect(markup).not.toContain('1 reset harca<');
    expect(markup).not.toContain('Sadece kilidi kaldır');
  });

  test('lists resets on healthy accounts and says when nothing is stuck', () => {
    const markup = render([claude('yedek', { grants: 1 })]);
    expect(markup).toContain('Sorunlu hesap yok');
    expect(markup).toContain('Bekleyen bedava resetler');
    expect(markup).toContain('yedek');
  });

  test('the confirmation says what is spent, that it is final, and what follows', () => {
    const markup = renderToStaticMarkup(
      createElement(ResetConfirmBody, { name: 'ana@example.com', available: 2, headroom: 72 })
    );
    expect(markup).toContain('2 bedava resetten 1 tanesi harcanır.');
    expect(markup).toContain('Geri alınamaz.');
    expect(markup).toContain('Proxy kilidi kalkar');
    expect(markup).toContain('%72');
  });
});
