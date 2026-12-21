import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import i18n from '@/i18n';
import { QUOTA_ADAPTERS, getQuotaSetter, recordKeyOf } from '@/features/quota/providers';
import { canSpendReset, quotaOf, readAccount, runReset } from '@/features/quota/resetActions';
import { resetKeyOf, useResetStore } from '@/features/quota/resetFlow';
import {
  IN_FLIGHT_MS,
  spendGuard,
  spendNoteOf,
  useSpendGuard,
  type AccountRead,
  type SpendRecord,
} from '@/features/quota/spendGuard';
import { apiClient } from '@/services/api/client';
import { useAuthStore, useQuotaStore } from '@/stores';
import type { AuthFileItem } from '@/types';
import { installMemoryIndexedDb } from './helpers/memoryIndexedDb';

/* A proxy with one Claude account, driven through the real provider code. */

const adapter = QUOTA_ADAPTERS.claude;
const database = installMemoryIndexedDb();
/** The auth store saves itself on every change; the guard does not use this. */
const localStorageBefore = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  configurable: true,
});
const reply = (body: unknown, status = 200) => ({
  status_code: status,
  header: {},
  body: JSON.stringify(body),
});
type Call = { method: string; url: string; data?: string };

let serial = 0;
let file: AuthFileItem;
let spends: { id: string; base: string }[];
let unlocks: number;
let resetsLeft: number;
let proxy: {
  spend: () => unknown;
  usage: () => unknown;
  profile: () => unknown;
  unlock: () => unknown;
  list: () => unknown;
};
let restore: () => void;

const usage = () =>
  reply({
    five_hour: { utilization: spends.length ? 0 : 100, resets_at: null },
    cedar_ember: {
      eligible: true,
      next_grant_id: 'g1',
      grants: [{ id: 'g1', resets_left: resetsLeft }],
    },
  });
const listed = (cooldowns: unknown) => ({
  files: [{ name: file.name, auth_index: file['auth_index'], type: 'claude', cooldowns }],
});
const key = () => recordKeyOf(useAuthStore.getState().apiBase, adapter, file);
const entry = () => useResetStore.getState().entries[resetKeyOf('claude', file)];
const spend = () => runReset(file, adapter, 'spend', i18n.t);
const quotaLock = [
  {
    scope: 'credential',
    reason: 'quota',
    remaining_seconds: 60,
    retry_at: '2030-01-01T00:00:00Z',
  },
];
const unlock = () => runReset(file, adapter, 'unlock', i18n.t);
const check = () => runReset(file, adapter, 'check', i18n.t);
const canSpend = () => canSpendReset(adapter, file);
const readQuota = async () => {
  const state = adapter.buildSuccessState(await adapter.fetchQuota(file, i18n.t));
  getQuotaSetter(adapter)((prev) => ({ ...prev, [file.name]: state }));
};
const stored = () => database.rows.get(key()) as SpendRecord | undefined;
/** Forgets everything on both sides of the browser's storage. */
const wipe = () => {
  database.rows.clear();
  useSpendGuard.setState({ records: {} });
};
/** What a fresh page load has: an empty memory and the browser's storage. */
const reloadPage = async () => {
  useQuotaStore.getState().clearQuotaCache();
  useSpendGuard.setState({ records: {} });
  await spendGuard.load();
};
/** The guard as another tab has it: a module instance with a memory of its own. */
const secondTab = async () => {
  const path: string = '@/features/quota/spendGuard?second-tab';
  return (await import(path)) as {
    spendGuard: typeof spendGuard;
    useSpendGuard: typeof useSpendGuard;
  };
};

/* The in-flight window is too long to wait for, so its timers fire on demand. The
   wait for a silent IndexedDB is cut short. */
let windows: (() => void)[] = [];
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((run: () => void, ms?: number) =>
  ms === IN_FLIGHT_MS
    ? windows.push(run)
    : realSetTimeout(run, ms === 3_000 ? 200 : ms)) as typeof setTimeout;
const letWindowPass = async () => {
  windows.splice(0).forEach((run) => run());
  while (stored()?.state === 'open') await Bun.sleep(1);
  await spendGuard.load();
};

beforeAll(() => {
  const post = spyOn(apiClient, 'post').mockImplementation((async (path: string, call: Call) => {
    if (path === '/reset-quota') {
      unlocks += 1;
      return proxy.unlock();
    }
    if (call.method === 'POST') {
      spends.push({
        id: JSON.parse(call.data!).request_id,
        base: useAuthStore.getState().apiBase,
      });
      return proxy.spend();
    }
    return call.url.includes('/profile') ? proxy.profile() : proxy.usage();
  }) as typeof apiClient.post);
  const get = spyOn(apiClient, 'get').mockImplementation((async () =>
    proxy.list()) as typeof apiClient.get);
  restore = () => {
    post.mockRestore();
    get.mockRestore();
  };
});
afterAll(() => {
  restore();
  useAuthStore.setState({ apiBase: '' });
  globalThis.setTimeout = realSetTimeout;
  database.restore();
  if (localStorageBefore) Object.defineProperty(globalThis, 'localStorage', localStorageBefore);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

beforeEach(async () => {
  Object.assign(database.control, { broken: false, silent: false });
  wipe();
  windows = [];
  useQuotaStore.getState().clearQuotaCache();
  useAuthStore.setState({ apiBase: 'http://proxy-a' });
  serial += 1;
  file = { name: `a${serial}.json`, auth_index: `idx-${serial}` };
  spends = [];
  unlocks = 0;
  resetsLeft = 2;
  proxy = {
    spend: () => {
      resetsLeft -= 1;
      return reply({ result: 'reset' });
    },
    usage,
    profile: () => reply({ organization: { uuid: 'org' } }),
    unlock: () => ({ status: 'ok', auth_index: file['auth_index'] }),
    list: () => listed([]),
  };
  await readQuota();
});

const lost = () => {
  throw new Error('timeout');
};

describe('an unclear answer', () => {
  test('is never followed by another spend request until the count was read again', async () => {
    proxy.spend = lost;
    expect(await spend()).toEqual({ kind: 'unclear' });
    proxy.spend = () => reply({ result: 'cooldown' });
    expect(await spend()).toMatchObject({ kind: 'not_spent', reason: 'changed' });
    proxy.spend = () => reply({ result: 'reset' });
    expect(await spend()).toMatchObject({ kind: 'not_spent', reason: 'changed' });
    expect(spends).toHaveLength(1);
    expect(unlocks).toBe(0);
  });

  test('stays blocked over a page reload and in every other tab', async () => {
    proxy.spend = lost;
    await spend();
    await reloadPage();
    // The new page reads the quota at once, while the request may still be running.
    await readQuota();
    expect(canSpend()).toBe(false);
    expect((await spend())?.kind).toBe('not_spent');
    expect(spends).toHaveLength(1);
  });

  test('a read that began too early, failed, or hid the count does not settle it', async () => {
    proxy.spend = lost;
    await spend();
    await check();
    expect(quotaOf(adapter, file)?.status).toBe('success');
    expect(canSpend()).toBe(false);

    await letWindowPass();
    proxy.usage = () => reply({ error: 'down' }, 500);
    await check();
    expect(canSpend()).toBe(false);

    // Limits rebuilt from headers come without a reset count.
    proxy.usage = () => reply({ error: 'slow down' }, 429);
    file = {
      ...file,
      quota: {
        observed_at: new Date().toISOString(),
        signals: { 'anthropic-ratelimit-unified-5h-utilization': '0.4' },
      },
    };
    await check();
    expect(quotaOf(adapter, file)?.status).toBe('success');
    expect(canSpend()).toBe(false);
    expect(spends).toHaveLength(1);
  });

  test('a server error or an unreadable answer is not the end of the request', async () => {
    for (const answer of [reply({}, 503), reply({}, 504), '', undefined]) {
      wipe();
      proxy.spend = () => answer;
      expect(await spend()).toEqual({ kind: 'unclear' });
      // The flow has already read the quota again by now; that was too early to tell.
      expect(canSpend()).toBe(false);
    }
  });

  test('a fresh count says what probably happened and hands the decision back', async () => {
    for (const [reallySpent, left] of [
      [true, 1],
      [false, 2],
    ] as const) {
      wipe();
      resetsLeft = 2;
      await readQuota();
      proxy.spend = () => {
        if (reallySpent) resetsLeft -= 1;
        return lost();
      };
      await spend();
      await letWindowPass();
      await check();
      const read = readAccount(adapter, quotaOf(adapter, file));
      expect(spendNoteOf(useSpendGuard.getState().records[key()], read)).toEqual({
        kind: 'resolved',
        before: 2,
        left,
      });
      expect(canSpend()).toBe(true);
    }
  });

  test('checking again never spends and never unlocks', async () => {
    expect(await check()).toEqual({ kind: 'checked' });
    expect(spends).toHaveLength(0);
    expect(unlocks).toBe(0);
  });

  test('unlocking stays possible and does not reopen spending', async () => {
    proxy.spend = lost;
    await spend();
    expect(await unlock()).toMatchObject({
      kind: 'done',
      spent: false,
    });
    expect(unlocks).toBe(1);
    expect(canSpend()).toBe(false);
  });
});

describe('after a confirmed spend', () => {
  test('closing the unlock-failed message does not allow a second spend', async () => {
    proxy.unlock = () => Promise.reject(new Error('disk full'));
    proxy.list = () => listed(quotaLock);
    expect(await spend()).toMatchObject({ kind: 'lock_failed', spent: true });
    useResetStore.getState().dismiss(resetKeyOf('claude', file));
    await spendGuard.markSeen(key());
    expect(entry()).toBeUndefined();
    expect(canSpend()).toBe(false);
    expect((await spend())?.kind).toBe('not_spent');
    expect(spends).toHaveLength(1);

    // Only the unlock reopens it, and it does not spend.
    proxy.unlock = () => ({ status: 'ok', auth_index: file['auth_index'] });
    expect(await unlock()).toMatchObject({ spent: true });
    expect(spends).toHaveLength(1);
    expect(canSpend()).toBe(true);
  });

  test('stays blocked while the limits are being read again', async () => {
    let finish = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    proxy.usage = () => (spends.length ? gate.then(usage) : usage());
    const running = spend();
    while (entry()?.phase !== 'checking') await Bun.sleep(5);
    // Still the old numbers: full limit, two resets.
    expect(canSpend()).toBe(false);
    expect(await spend()).toBeNull();
    finish();
    expect(await running).toEqual({ kind: 'done', spent: true, lock: 'clear' });
    expect(spends).toHaveLength(1);
    expect(adapter.countResets!(quotaOf(adapter, file)!)).toBe(1);
    expect(canSpend()).toBe(true);
  });

  test('stays blocked when that read fails', async () => {
    proxy.usage = () => (spends.length ? reply({ error: 'down' }, 500) : usage());
    expect((await spend())?.kind).toBe('done');
    expect(canSpend()).toBe(false);
    expect((await spend())?.kind).toBe('not_spent');
    expect(spends).toHaveLength(1);
  });

  test('quota reads begun before or during the spend are thrown away', async () => {
    const { captureQuotaCacheGeneration, commitIfQuotaCacheCurrent } = await import('@/stores');
    const before = captureQuotaCacheGeneration();
    let during = before;
    proxy.spend = () => {
      during = captureQuotaCacheGeneration();
      return reply({ result: 'reset' });
    };
    await spend();
    for (const generation of [before, during]) {
      expect(commitIfQuotaCacheCurrent(generation, () => {}, file.name)).toBe(false);
      // Other accounts in the same "refresh all" keep their results.
      expect(commitIfQuotaCacheCurrent(generation, () => {}, 'other.json')).toBe(true);
    }
  });
});

test('a late unlock from an old session leaves the guard of a newer spend alone', async () => {
  let answerOld = () => {};
  const old = new Promise<void>((resolve) => (answerOld = resolve));
  proxy.unlock = () => old.then(() => ({ status: 'ok', auth_index: file['auth_index'] }));
  const oldRun = runReset(file, adapter, 'unlock', i18n.t);
  while (!unlocks) await Bun.sleep(1);

  // Reconnected to the same proxy: same account, same record, new session.
  useQuotaStore.getState().clearQuotaCache();
  await readQuota();
  proxy.unlock = () => Promise.reject(new Error('disk full'));
  proxy.list = () => listed(null);
  expect(await spend()).toMatchObject({ kind: 'lock_failed', spent: true });
  expect(canSpend()).toBe(false);

  answerOld();
  expect(await oldRun).toEqual({ kind: 'stale' });
  expect(stored()?.unlockOwed).toBe(true);
  expect(canSpend()).toBe(false);
});

describe('an owed unlock', () => {
  beforeEach(() => {
    proxy.unlock = () => Promise.reject(new Error('404 not found'));
  });

  test('does not keep an account from spending forever when nobody knows its lock', async () => {
    proxy.list = () => listed(null);
    expect(await spend()).toMatchObject({ kind: 'lock_failed', spent: true });
    await check();
    expect(canSpend()).toBe(false);
    // The user tried again, and there is nothing else to wait for.
    expect(await unlock()).toMatchObject({ kind: 'lock_failed', spent: true });
    expect(canSpend()).toBe(true);
    expect(spends).toHaveLength(1);
  });

  test('stays owed while the proxy reports the lock, and ends once it does not', async () => {
    proxy.list = () => listed(quotaLock);
    await spend();
    expect(await unlock()).toMatchObject({ kind: 'lock_failed', spent: true });
    expect(canSpend()).toBe(false);
    proxy.list = () => listed([]);
    expect(await unlock()).toEqual({ kind: 'done', spent: true, lock: 'clear' });
    expect(canSpend()).toBe(true);
  });

  test('does not come back with an unrelated lock later', async () => {
    proxy.list = () => listed(null);
    await spend();
    await unlock();
    proxy.list = () => listed(quotaLock);
    file.cooldownSnapshot = {
      receivedAtMs: Date.now(),
      records: [{ scope: 'credential', reason: 'quota', retryAt: '', remainingSeconds: 3600 }],
    } as never;
    await reloadPage();
    await readQuota();
    expect(canSpend()).toBe(true);
    expect(await unlock()).toMatchObject({ kind: 'lock_failed', spent: false });
    expect(canSpend()).toBe(true);
  });
});

describe('changing the connection', () => {
  const switchProxy = () => {
    useQuotaStore.getState().clearQuotaCache();
    useAuthStore.setState({ apiBase: 'http://proxy-b' });
  };

  test.each(['usage', 'profile'] as const)(
    'during the %s read stops the spend request',
    async (step) => {
      const answer = proxy[step];
      proxy[step] = () => {
        switchProxy();
        return answer();
      };
      expect(await spend()).toEqual({ kind: 'stale' });
      expect(spends).toEqual([]);
      expect(unlocks).toBe(0);
      // Nothing was sent, so nothing stays blocked on the first proxy.
      useAuthStore.setState({ apiBase: 'http://proxy-a' });
      expect(stored()).toBeUndefined();
    }
  );

  test('during the spend keeps the record with the proxy it was sent to', async () => {
    proxy.spend = () => {
      switchProxy();
      return reply({ result: 'reset' });
    };
    expect(await spend()).toEqual({ kind: 'stale' });
    expect(unlocks).toBe(0);
    expect(stored()).toBeUndefined();
    useAuthStore.setState({ apiBase: 'http://proxy-a' });
    expect(stored()).toMatchObject({
      state: 'spent',
      unlockOwed: true,
    });
  });
});

describe('sharing one browser', () => {
  const free: AccountRead = { after: null, resetsLeft: 2 };
  let a: string, b: string, c: string;
  beforeEach(() => {
    [a, b, c] = ['a', 'b', 'c'].map((name) => `${name}-${serial}`);
  });

  test('of two tabs claiming at once only one may send', async () => {
    const tab = await secondTab();
    const claims = await Promise.all([
      spendGuard.claim(key(), a, free),
      tab.spendGuard.claim(key(), b, free),
    ]);
    expect(claims).toEqual([true, false]);
  });

  test('a tab with an old count cannot spend after an attempt elsewhere', async () => {
    const tab = await secondTab();
    // However the attempt ends, and even if this tab never heard of it.
    for (const end of [
      () => spendGuard.settleUnclear(key(), a, 'timeout', false),
      () => spendGuard.settleUnclear(key(), a, 'odd answer', true),
      () => letWindowPass(),
      () => spendGuard.settleSpent(key(), a),
    ]) {
      wipe();
      a += '+';
      await spendGuard.claim(key(), a, free);
      await end();
      tab.useSpendGuard.setState({ records: {} });
      expect(await tab.spendGuard.claim(key(), b, free)).toBe(false);
    }
  });

  test('other tabs learn of an attempt and end it when its own tab is gone', async () => {
    const tab = await secondTab();
    await spendGuard.claim(key(), a, free);
    while (!tab.useSpendGuard.getState().records[key()]) await Bun.sleep(1);
    expect(windows).toHaveLength(2);
    windows[1]();
    while (stored()?.state === 'open') await Bun.sleep(1);
    expect(stored()).toMatchObject({ id: a, state: 'unclear' });
    // An answer that comes even later still counts.
    await spendGuard.settleSpent(key(), a);
    expect(stored()).toMatchObject({ id: a, state: 'spent', unlockOwed: true });
  });

  test('a late answer from one tab leaves the newer attempt of another alone', async () => {
    const tab = await secondTab();
    await spendGuard.claim(key(), a, free);
    await spendGuard.settleSpent(key(), a);
    const old = useSpendGuard.getState().records;
    await spendGuard.noteUnlock(key(), a, null);
    expect(await spendGuard.claim(key(), b, { after: a, resetsLeft: 1 })).toBe(true);
    const newer = stored();
    tab.useSpendGuard.setState({ records: old });
    await tab.spendGuard.noteUnlock(key(), a, null);
    await tab.spendGuard.noteUnlock(key(), a, 'disk full');
    await tab.spendGuard.settleSpent(key(), a);
    await tab.spendGuard.settleUnclear(key(), a, 'timeout', true);
    await tab.spendGuard.release(key(), a);
    expect(stored()).toEqual(newer!);
  });

  test('no clock change makes an old quota read count as new', async () => {
    const now = spyOn(Date, 'now');
    const start = Date.now();
    try {
      proxy.spend = lost;
      for (const shift of [-120_000, 120_000, 30 * 24 * 3600_000]) {
        wipe();
        spends = [];
        now.mockImplementation(() => start);
        await readQuota();
        const old = quotaOf(adapter, file)!;
        now.mockImplementation(() => start + shift);
        expect(await spend()).toEqual({ kind: 'unclear' });
        await letWindowPass();
        getQuotaSetter(adapter)((prev) => ({ ...prev, [file.name]: old }));
        expect(canSpend()).toBe(false);
        expect(await spend()).toMatchObject({ kind: 'not_spent', reason: 'changed' });
        expect(spends).toHaveLength(1);
      }
    } finally {
      now.mockRestore();
    }
  });

  test('a read begun while an attempt is open counts only what was over before', async () => {
    await spendGuard.claim(key(), a, free);
    expect(await spendGuard.lastOver(key())).toBeNull();
    await spendGuard.settleSpent(key(), a);
    await spendGuard.noteUnlock(key(), a, null);
    expect(await spendGuard.lastOver(key())).toBe(a);
    await spendGuard.claim(key(), b, { after: a, resetsLeft: 1 });
    expect(await spendGuard.lastOver(key())).toBe(a);
    // Refused: the older attempt is the last one again, for reads old and new.
    await spendGuard.release(key(), b);
    expect(stored()).toMatchObject({ id: a, state: 'spent' });
    expect(await spendGuard.claim(key(), c, free)).toBe(false);
    expect(await spendGuard.claim(key(), c, { after: a, resetsLeft: 1 })).toBe(true);
  });

  test('a tab that was overtaken while preparing is stopped right before sending', async () => {
    const tab = await secondTab();
    const answer = proxy.profile;
    proxy.profile = async () => {
      await tab.spendGuard.claim(key(), 'other-tab', free);
      return answer();
    };
    expect(await spend()).toMatchObject({ kind: 'not_spent', reason: 'changed' });
    expect(spends).toEqual([]);
    expect(stored()?.id).toBe('other-tab');
  });

  test('a claim that took too long is not acted on', async () => {
    const now = spyOn(performance, 'now');
    let clock = 0;
    now.mockImplementation(() => (clock += 60_000));
    try {
      expect(await spend()).toMatchObject({ kind: 'not_spent', reason: 'no_storage' });
    } finally {
      now.mockRestore();
    }
    expect(spends).toEqual([]);
    expect(stored()).toBeUndefined();
  });

  test('without a place to write the record nothing is sent', async () => {
    for (const fault of ['broken', 'silent'] as const) {
      Object.assign(database.control, { broken: false, silent: false, [fault]: true });
      expect(await spend()).toMatchObject({ kind: 'not_spent', reason: 'no_storage' });
    }
    expect(spends).toEqual([]);
    // Nothing is left behind: once the browser cooperates, spending works.
    Object.assign(database.control, { broken: false, silent: false });
    expect(await spend()).toMatchObject({ kind: 'done', spent: true });
  });
});

test('a clear refusal leaves the reset and the button as they were', async () => {
  proxy.spend = () => reply({ result: 'cooldown' });
  expect(await spend()).toMatchObject({ kind: 'not_spent', reason: 'refused' });
  expect(unlocks).toBe(0);
  expect(stored()).toBeUndefined();
  expect(canSpend()).toBe(true);
});

describe('proof that the lock is gone', () => {
  test('is asked for, and its absence is not called success', async () => {
    for (const [list, lock] of [
      [() => listed([]), 'clear'],
      [() => listed(quotaLock), 'held'],
      [() => listed(null), 'unknown'],
      [() => ({ files: [] }), 'unknown'],
      [() => Promise.reject(new Error('502')), 'unknown'],
    ] as const) {
      proxy.list = list;
      expect(await unlock()).toMatchObject({ kind: 'done', lock });
    }
  });

  test('two accounts finishing together each get their own answer', async () => {
    const other: AuthFileItem = { name: 'b.json', auth_index: 'idx-b' };
    const answers = [file, other].map((each) => ({
      status: 'ok',
      auth_index: each['auth_index'],
    }));
    proxy.unlock = () => answers.shift();
    proxy.list = () => ({
      files: [file, other].map((each) => ({
        name: each.name,
        auth_index: each['auth_index'],
        type: 'claude',
        cooldowns: [],
      })),
    });
    const outcomes = await Promise.all(
      [file, other].map((each) => runReset(each, adapter, 'unlock', i18n.t))
    );
    expect(outcomes).toEqual([
      { kind: 'done', spent: false, lock: 'clear' },
      { kind: 'done', spent: false, lock: 'clear' },
    ]);
  });
});
