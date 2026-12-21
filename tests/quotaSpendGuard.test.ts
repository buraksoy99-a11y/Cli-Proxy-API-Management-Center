import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import i18n from '@/i18n';
import { QUOTA_ADAPTERS, getQuotaSetter } from '@/features/quota/providers';
import { canSpendReset, quotaOf, recordKeyOf, runReset } from '@/features/quota/resetActions';
import { resetKeyOf, useResetStore } from '@/features/quota/resetFlow';
import {
  IN_FLIGHT_MS,
  UNKNOWN_LOCK_MS,
  isSpendBlocked,
  spendGuard,
  spendNoteOf,
  useSpendGuard,
  type AccountRead,
  type SpendRecord,
} from '@/features/quota/spendGuard';
import { spendLease } from '@/features/quota/spendLease';
import { apiClient } from '@/services/api/client';
import { useAuthStore, useQuotaStore } from '@/stores';
import type { AuthFileItem } from '@/types';
import { installMemoryIndexedDb } from './helpers/memoryIndexedDb';
import { installMemoryStorage } from './helpers/memoryStorage';

/* A proxy with one Claude account, driven through the real provider code. */

const adapter = QUOTA_ADAPTERS.claude;
const memory = installMemoryStorage();
const database = installMemoryIndexedDb();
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
const check = () => runReset(file, adapter, 'check', i18n.t);
const canSpend = () => canSpendReset(adapter, file);
const readQuota = async () => {
  const state = adapter.buildSuccessState(await adapter.fetchQuota(file, i18n.t));
  getQuotaSetter(adapter)((prev) => ({ ...prev, [file.name]: state }));
};
/** Moves the stored attempt into the past, as if its in-flight window were over. */
const letTimePass = () => {
  const record = JSON.parse(memory.storage.getItem(key())!) as SpendRecord;
  const moved = { ...record, readableFrom: record.readableFrom - IN_FLIGHT_MS - 1000 };
  memory.storage.setItem(key(), JSON.stringify(moved));
  useSpendGuard.setState({ records: { [key()]: moved } });
};
/** What a fresh page load has: an empty memory and the browser's storage. */
const reloadPage = () => {
  useQuotaStore.getState().clearQuotaCache();
  const stored = memory.storage.getItem(key());
  useSpendGuard.setState({ records: stored ? { [key()]: JSON.parse(stored) } : {} });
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
  memory.restore();
  database.restore();
});

beforeEach(async () => {
  memory.storage.clear();
  memory.storage.broken = false;
  database.control.clear();
  Object.assign(database.control, { broken: false, silent: false });
  useSpendGuard.setState({ records: {} });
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
    reloadPage();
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

    letTimePass();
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
      memory.storage.clear();
      useSpendGuard.setState({ records: {} });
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
      memory.storage.clear();
      useSpendGuard.setState({ records: {} });
      resetsLeft = 2;
      await readQuota();
      proxy.spend = () => {
        if (reallySpent) resetsLeft -= 1;
        return lost();
      };
      await spend();
      letTimePass();
      await check();
      const quota = quotaOf(adapter, file);
      const read: AccountRead = {
        startedAt: quota?.readStartedAt ?? null,
        resetsLeft: adapter.countResets!(quota!),
        lock: { at: 0, held: null },
      };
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
    expect(await runReset(file, adapter, 'unlock', i18n.t)).toMatchObject({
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
    file.cooldownSnapshot = {
      receivedAtMs: Date.now(),
      records: [{ scope: 'credential', reason: 'quota', retryAt: '', remainingSeconds: 3600 }],
    } as never;
    expect(await spend()).toMatchObject({ kind: 'lock_failed', spent: true });
    useResetStore.getState().dismiss(resetKeyOf('claude', file));
    spendGuard.markSeen(key());
    expect(entry()).toBeUndefined();
    expect(canSpend()).toBe(false);
    expect((await spend())?.kind).toBe('not_spent');
    expect(spends).toHaveLength(1);

    // Only the unlock reopens it, and it does not spend.
    proxy.unlock = () => ({ status: 'ok', auth_index: file['auth_index'] });
    expect(await runReset(file, adapter, 'unlock', i18n.t)).toMatchObject({ spent: true });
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
  expect(JSON.parse(memory.storage.getItem(key())!).unlockOwed).toBe(true);
  expect(canSpend()).toBe(false);
});

describe('an account whose lock the proxy does not report', () => {
  /** The attempt and its record, `ms` older than they are. */
  const age = (ms: number) => {
    const record = JSON.parse(memory.storage.getItem(key())!) as SpendRecord;
    const moved = { ...record, readableFrom: record.readableFrom - ms };
    memory.storage.setItem(key(), JSON.stringify(moved));
    useSpendGuard.setState({ records: { [key()]: moved } });
  };

  test('is not kept from spending forever when unlocking never works', async () => {
    proxy.list = () => listed(null);
    proxy.unlock = () => Promise.reject(new Error('404 not found'));
    expect(await spend()).toMatchObject({ kind: 'lock_failed', spent: true });
    expect(canSpend()).toBe(false);
    await check();
    expect(canSpend()).toBe(false);

    age(UNKNOWN_LOCK_MS);
    // Time alone is no proof; the count has to be read again as well.
    getQuotaSetter(adapter)((prev) => ({
      ...prev,
      [file.name]: { ...prev[file.name], readStartedAt: Date.now() - UNKNOWN_LOCK_MS },
    }));
    expect(canSpend()).toBe(false);
    await check();
    expect(canSpend()).toBe(true);
    expect(spends).toHaveLength(1);
  });

  test('stays guarded that long when the proxy does report the lock', () => {
    const record: SpendRecord = {
      id: 'x',
      state: 'spent',
      readableFrom: 100,
      before: 2,
      unlockOwed: true,
    };
    const startedAt = 100 + UNKNOWN_LOCK_MS;
    const read = (at: number, held: boolean | null): AccountRead => ({
      startedAt,
      resetsLeft: 1,
      lock: { at, held },
    });
    expect(isSpendBlocked(record, read(startedAt, true))).toBe(true);
    expect(isSpendBlocked(record, read(startedAt, null))).toBe(false);
  });

  test('a record from a clock that ran ahead does not outlast its window', async () => {
    const ahead = Date.now() + 30 * 24 * 3600_000;
    const record = { id: 'x', state: 'unclear', readableFrom: ahead, before: 2, unlockOwed: false };
    memory.storage.setItem(key(), JSON.stringify(record));
    expect(canSpend()).toBe(false);
    letTimePass();
    await check();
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
      expect(memory.storage.getItem(key())).toBeNull();
    }
  );

  test('during the spend keeps the record with the proxy it was sent to', async () => {
    proxy.spend = () => {
      switchProxy();
      return reply({ result: 'reset' });
    };
    expect(await spend()).toEqual({ kind: 'stale' });
    expect(unlocks).toBe(0);
    expect(memory.storage.getItem(key())).toBeNull();
    useAuthStore.setState({ apiBase: 'http://proxy-a' });
    expect(JSON.parse(memory.storage.getItem(key())!)).toMatchObject({
      state: 'spent',
      unlockOwed: true,
    });
  });
});

describe('sharing one browser', () => {
  const free: AccountRead = { startedAt: 1, resetsLeft: 2, lock: { at: 0, held: null } };

  test('of two tabs claiming at once only one may send', async () => {
    const claims = await Promise.all([
      spendGuard.claim('cpamc-reset:v1:t|a', free),
      spendGuard.claim('cpamc-reset:v1:t|a', free),
    ]);
    expect(claims.map((claim) => claim.status).sort()).toEqual(['blocked', 'ok']);
  });

  test('a second tab that does not see the first record yet still cannot send', async () => {
    // A module instance of its own is what another tab has.
    const otherTab: string = '@/features/quota/spendGuard?second-tab';
    const { spendGuard: second } = (await import(otherTab)) as { spendGuard: typeof spendGuard };
    const before = memory.storage.snapshot();
    const first = spendGuard.claim(key(), free);
    await Bun.sleep(61);
    memory.storage.lagging = before;
    const late = second.claim(key(), free);
    memory.storage.lagging = null;
    expect([(await first).status, (await late).status]).toEqual(['ok', 'blocked']);
  });

  test('a tab that lost its slot is stopped right before sending', async () => {
    proxy.profile = () => {
      const other = { id: 'other-tab', state: 'sending', readableFrom: Date.now() + 1000 };
      memory.storage.setItem(key(), JSON.stringify(other));
      return reply({ organization: { uuid: 'org' } });
    };
    expect(await spend()).toMatchObject({ kind: 'not_spent', reason: 'changed' });
    expect(spends).toEqual([]);
    expect(JSON.parse(memory.storage.getItem(key())!).id).toBe('other-tab');
  });

  test('without a place to write the record nothing is sent', async () => {
    memory.storage.broken = true;
    expect(await spend()).toMatchObject({ kind: 'not_spent', reason: 'no_storage' });
    expect(spends).toEqual([]);
  });

  test('without a way to exclude other tabs nothing is sent', async () => {
    for (const fault of ['broken', 'silent'] as const) {
      Object.assign(database.control, { broken: false, silent: false, [fault]: true });
      expect(await spend()).toMatchObject({ kind: 'not_spent', reason: 'no_storage' });
      expect(memory.storage.getItem(key())).toBeNull();
    }
    expect(spends).toEqual([]);
    // Nothing is left behind: once the browser cooperates, spending works.
    Object.assign(database.control, { broken: false, silent: false });
    expect(await spend()).toMatchObject({ kind: 'done', spent: true });
  }, 10_000);

  test('a tab that died with the lease blocks the account for one window only', async () => {
    const now = spyOn(Date, 'now');
    const start = Date.now();
    try {
      expect(await spendLease.take(key(), 'dead-tab', IN_FLIGHT_MS)).toBe(true);
      expect(await spend()).toMatchObject({ kind: 'not_spent', reason: 'changed' });
      now.mockImplementation(() => start + IN_FLIGHT_MS + 1000);
      expect(await spendLease.renew(key(), 'someone-else', IN_FLIGHT_MS)).toBe(false);
      expect((await spendGuard.claim(key(), free)).status).toBe('ok');
      // The first tab wakes up again: too late.
      expect(await spendLease.renew(key(), 'dead-tab', IN_FLIGHT_MS)).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  test('a damaged record blocks until a fresh count, it does not vanish', async () => {
    memory.storage.setItem(key(), '{oops');
    expect(canSpend()).toBe(false);
    await Bun.sleep(3);
    await check();
    expect(canSpend()).toBe(true);
  });
});

test('a clear refusal leaves the reset and the button as they were', async () => {
  proxy.spend = () => reply({ result: 'cooldown' });
  expect(await spend()).toMatchObject({ kind: 'not_spent', reason: 'refused' });
  expect(unlocks).toBe(0);
  expect(memory.storage.getItem(key())).toBeNull();
  expect(canSpend()).toBe(true);
});

describe('proof that the lock is gone', () => {
  const quotaLock = [
    {
      scope: 'credential',
      reason: 'quota',
      remaining_seconds: 60,
      retry_at: '2030-01-01T00:00:00Z',
    },
  ];

  test('is asked for, and its absence is not called success', async () => {
    for (const [list, lock] of [
      [() => listed([]), 'clear'],
      [() => listed(quotaLock), 'held'],
      [() => listed(null), 'unknown'],
      [() => ({ files: [] }), 'unknown'],
      [() => Promise.reject(new Error('502')), 'unknown'],
    ] as const) {
      proxy.list = list;
      expect(await runReset(file, adapter, 'unlock', i18n.t)).toMatchObject({ kind: 'done', lock });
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

test('an owed unlock ends when a newer account list shows no lock', () => {
  const record: SpendRecord = {
    id: 'x',
    state: 'spent',
    readableFrom: 100,
    before: 2,
    unlockOwed: true,
  };
  const read = (at: number, held: boolean | null): AccountRead => ({
    startedAt: 200,
    resetsLeft: 1,
    lock: { at, held },
  });
  expect(isSpendBlocked(record, read(200, false))).toBe(false);
  expect(isSpendBlocked(record, read(50, false))).toBe(true);
  expect(isSpendBlocked(record, read(200, true))).toBe(true);
  expect(isSpendBlocked(record, read(200, null))).toBe(true);
});
