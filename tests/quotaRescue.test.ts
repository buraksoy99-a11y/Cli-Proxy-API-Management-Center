import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import { RescuePanel } from '@/features/quota/components/RescuePanel';
import { ResetConfirmBody } from '@/features/quota/components/ResetConfirmBody';
import { ResetNotice } from '@/features/quota/components/ResetNotice';
import { TankFarm } from '@/features/quota/components/TankFarm';
import { groupLocks, readLocks } from '@/features/quota/locks';
import { buildRescueModel, isStoppedKind, type RescueInput } from '@/features/quota/rescueModel';
import type { ResetEntry } from '@/features/quota/resetFlow';
import type { SpendNote } from '@/features/quota/spendGuard';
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
  {
    five = 10,
    week = 10,
    fable = null as number | null,
    fiveResetMs = NOW + 2 * H,
    grants = 0,
    locks = [] as AuthFileCooldown[] | null,
    lost = false,
    status = 'success',
    blocked = false,
    note = null as SpendNote | null,
  } = {}
): RescueInput => {
  const quota = {
    status,
    windows: [
      { id: 'five-hour', label: '5 saatlik limit', usedPercent: five, resetAtMs: fiveResetMs },
      { id: 'seven-day', label: '7 günlük limit', usedPercent: week, resetAtMs: NOW + 50 * H },
      ...(fable === null
        ? []
        : [
            {
              id: 'seven-day-fable',
              label: '7 günlük Fable 5 limiti',
              usedPercent: fable,
              resetAtMs: NOW + 27 * H,
            },
          ]),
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
    tank: buildTankModel({
      key: name,
      name,
      provider: 'claude',
      quota,
      locks: readLocks(file, NOW),
      loginLost: lost,
      nowMs: NOW,
    }),
    canSpend: grants > 0,
    spendBlocked: blocked,
    note,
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
      ['empty', 'empty'],
      ['models', 'partly_locked'],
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
    const later = NOW + 31_000;
    const tank = buildTankModel({ ...ended, name: 'a', locks: readLocks(ended.file, later) });
    expect(buildRescueModel([{ ...ended, tank }], {}, later).rows).toEqual([]);
    expect(build([claude('b', { locks: null })]).locksUnknown).toBe(true);
  });

  test('keeps an account listed while a finished action still needs attention', () => {
    const entries: Record<string, ResetEntry> = {
      a: { run: 1, phase: null, outcome: { kind: 'lock_failed', spent: true, message: '502' } },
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

  test('a block no reset lifts offers neither a reset nor an unlock', () => {
    for (const reason of ['payment_required', 'unknown', 'transient_error']) {
      // A quota lock next to it changes nothing: the other one stays.
      for (const locks of [[lock(null, reason)], [lock(null, reason), lock('m1')]]) {
        const [row] = build([claude('a', { five: 100, grants: 2, locks })]).rows;
        expect(row).toMatchObject({
          kind: 'blocked',
          primary: null,
          hint: null,
          canSpend: false,
          canUnlock: false,
        });
      }
    }
    // The proxy says so itself when a login is dead, even if its status text does not.
    expect(build([claude('b', { locks: [lock(null, 'invalid_grant')] })]).rows[0].kind).toBe(
      'login'
    );
    // On a single model the rest of the account still works.
    const model = build([claude('c', { grants: 1, locks: [lock('m1', 'unknown')] })]);
    expect(model.rows).toEqual([]);
    expect(model.otherLocks).toHaveLength(1);
  });

  test('a limit whose refill time has passed is not used up any more', () => {
    const input = claude('a', {
      five: 100,
      fiveResetMs: NOW - 1000,
      grants: 2,
      locks: [lock(null)],
    });
    expect(input.tank).toMatchObject({ level: 100, stopped: 'lock' });
    expect(build([input]).rows[0]).toMatchObject({
      primary: 'unlock',
      hint: 'unlock_is_enough',
      limits: [],
    });
  });

  test('only the limit of the locked model speaks for a reset', () => {
    const advice = (models: string[]) => {
      const locks = models.map((model) => lock(model));
      const [row] = build([claude('a', { fable: 100, grants: 1, locks })]).rows;
      return [row.primary, row.hint];
    };
    expect(advice(['claude-sonnet-5-6'])).toEqual(['unlock', 'unlock_is_enough']);
    expect(advice(['claude-fable-5-2'])).toEqual(['spend', 'unlock_wont_hold_models']);
    expect(advice(['claude-fable-5-2', 'claude-sonnet-5-6'])).toEqual([
      'unlock',
      'unlock_helps_some',
    ]);
    // Without a lock the other models still work, so a reset is possible but not urged.
    expect(build([claude('b', { fable: 100, grants: 1 })]).rows[0]).toMatchObject({
      kind: 'partly_empty',
      primary: null,
      canSpend: true,
    });
  });

  test('an open attempt takes the spend away and keeps the account listed', () => {
    const note: SpendNote = { kind: 'waiting', spent: false, readableFrom: NOW };
    const [row] = build([claude('a', { grants: 2, blocked: true, note })]).rows;
    expect(row).toMatchObject({ kind: 'notice', canSpend: false });
    const [owed] = build([
      claude('b', {
        five: 100,
        grants: 2,
        locks: [lock(null)],
        blocked: true,
        note: { kind: 'unlock_owed', seen: true },
      }),
    ]).rows;
    expect(owed).toMatchObject({ canSpend: false, primary: 'unlock', hint: 'only_unlock_left' });
  });

  test('with the lock state unknown, an unfinished reset can still be unlocked', () => {
    const unknown = (note: SpendNote | null, options = {}) => {
      const input = claude('a', { grants: 2, blocked: note !== null, note, ...options });
      input.file.cooldownSnapshot = { receivedAtMs: NOW, records: null } as never;
      return build([input]).rows[0];
    };
    // Closing the message must not take the only way forward with it.
    expect(unknown({ kind: 'unlock_owed', seen: true })).toMatchObject({
      canUnlock: true,
      primary: 'unlock',
      hint: 'only_unlock_left',
    });
    // Nobody knows whether there is a lock, so nothing claims that unlocking is enough.
    expect(unknown({ kind: 'waiting', spent: false, readableFrom: NOW })).toMatchObject({
      canUnlock: true,
      primary: null,
      hint: null,
    });
    expect(unknown(null, { five: 100 })).toMatchObject({ canUnlock: false, primary: 'spend' });
  });

  test('headline, panel and tanks count the same accounts', () => {
    const inputs = [
      claude('fine'),
      claude('low', { week: 90 }),
      claude('models', { locks: [lock('m1')] }),
      claude('fable', { fable: 100 }),
      claude('five', { five: 100 }),
      claude('week', { week: 100 }),
      claude('locked', { locks: [lock(null)] }),
      claude('shut', { locks: [lock(null, 'payment_required')] }),
      claude('lost', { status: 'error', lost: true }),
      claude('unread', { status: 'error' }),
    ];
    const model = build(inputs);
    const summary = buildFarmSummary(
      inputs.map((input) => input.tank),
      ['claude'],
      NOW
    );
    expect(summary).toMatchObject({ working: 4, stopped: 5, failed: 1, pending: 0 });
    expect(model).toMatchObject({ stopped: 5, attention: 3 });
    expect(model.rows).toHaveLength(8);
    for (const row of model.rows) {
      expect(isStoppedKind(row.kind)).toBe(row.tank.stopped !== null);
    }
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
        onRecheck: () => {},
        onDismiss: () => {},
        onJump: () => {},
      })
    );

  test('names the locked models, the end time and the way out', () => {
    const markup = render([
      claude('ana', { five: 100, grants: 2, locks: [lock('claude-opus-5-6')] }),
    ]);
    expect(markup).toContain('1 hesap duruyor');
    expect(markup).toContain('claude-opus-5-6');
    expect(markup).toContain('1\u00a0sa\u00a012\u00a0dk\u00a0sonra');
    expect(markup).toContain('2 bedava reset, son kullanma');
    expect(markup).toContain('Claude ana');
    expect(markup).toContain('1 reset kullan');
    expect(markup).toContain('Sadece kilidi kaldır');
  });

  test('after a spent reset with a stuck lock, only the unlock retry is offered', () => {
    const markup = render([claude('ana', { grants: 1, locks: [lock(null)], blocked: true })], {
      ana: { run: 1, phase: null, outcome: { kind: 'lock_failed', spent: true, message: '502' } },
    });
    expect(markup).toContain('Reset kullanıldı ama hesabın kilidi kaldırılamadı');
    expect(markup).toContain('Kilidi tekrar kaldırmayı dene');
    expect(markup).toContain('Teknik ayrıntı: 502');
    expect(markup).not.toContain('1 reset kullan<');
    expect(markup).not.toContain('Sadece kilidi kaldır');
  });

  test('lists resets on healthy accounts and says when nothing is stuck', () => {
    const markup = render([claude('yedek', { grants: 1 })]);
    expect(markup).toContain('Duran hesap yok');
    expect(markup).toContain('Bekleyen bedava resetler');
    expect(markup).toContain('yedek');
  });

  test('the confirmation says what is spent, that it is final, and what follows', () => {
    const markup = renderToStaticMarkup(
      createElement(ResetConfirmBody, { name: 'ana@example.com', available: 2, headroom: 72 })
    );
    expect(markup).toContain('2 bedava resetten 1 tanesi kullanılır.');
    expect(markup).toContain('Geri alınamaz.');
    expect(markup).toContain('Hesabın kilidi kalkar');
    expect(markup).toContain('%72');
  });

  const renderNotice = (note: SpendNote | null, entry?: ResetEntry) =>
    renderToStaticMarkup(
      createElement(ResetNotice, {
        entry,
        note,
        disabled: false,
        onUnlock: () => {},
        onRecheck: () => {},
        onDismiss: () => {},
      })
    );

  test('an unclear attempt can be checked again but not closed', () => {
    const waiting = renderNotice({
      kind: 'waiting',
      spent: false,
      readableFrom: NOW,
      detail: '503 upstream unavailable',
    });
    expect(waiting).toContain('kullanılıp kullanılmadığı belli değil');
    expect(waiting).toContain('Teknik ayrıntı: 503 upstream unavailable');
    expect(waiting).toContain('Tekrar kontrol et');
    expect(waiting).not.toContain('Kapat');
    expect(renderNotice({ kind: 'resolved', before: 2, left: 1 })).toContain(
      'kullanılmış görünüyor'
    );
    expect(renderNotice({ kind: 'resolved', before: 2, left: 2 })).toContain(
      'kullanılmamış görünüyor'
    );
    expect(renderNotice({ kind: 'unlock_owed', seen: true })).toBe('');
  });

  test('a refusal gives its reason; raw errors come second to a sentence', () => {
    const refused = renderNotice(null, {
      run: 1,
      phase: null,
      outcome: { kind: 'not_spent', reason: 'refused', message: 'Bir süre bekle.' },
    });
    expect(refused).toContain('Reset kullanılmadı. Bir süre bekle.');
    expect(refused).not.toContain('Teknik ayrıntı');
    const failed = renderNotice(null, {
      run: 1,
      phase: null,
      outcome: { kind: 'not_spent', reason: 'failed', message: 'HTTP 403' },
    });
    expect(failed).toMatch(/Reset kullanılmadı\..*Teknik ayrıntı: HTTP 403/s);
  });

  test('the small tank and the farm tank show the same state', () => {
    const farmOf = (input: RescueInput) =>
      renderToStaticMarkup(
        createElement(TankFarm, {
          tanks: [input.tank],
          nowMs: NOW,
          selectedKey: null,
          resolvedTheme: 'light',
          onSelect: () => {},
        })
      );
    const weekOut = claude('a', { five: 35, week: 100, locks: [lock('m1')] });
    expect(farmOf(weekOut)).toContain('<small>%</small>0');
    expect(farmOf(weekOut)).toContain('Haftalık limit doldu');
    expect(render([weekOut])).toContain('height:0%');

    const lost = claude('b', { status: 'error', lost: true });
    expect(farmOf(lost)).toContain('Girişi düşmüş');
    expect(farmOf(lost)).toContain('-hatch)');
    expect(render([lost])).toContain('data-failed="true"');
  });

  test('plain words only: no proxy, no quota jargon, no "spend"', () => {
    const texts = JSON.stringify(i18n.getResourceBundle('tr', 'translation').quota_reset);
    expect(texts).not.toMatch(/proxy|kota dışı|harca/i);
  });
});
