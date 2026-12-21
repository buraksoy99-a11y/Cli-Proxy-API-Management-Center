import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import i18n from '@/i18n';
import { CLAUDE_CONFIG } from '@/features/quota/providers/claude/data';
import { CODEX_CONFIG } from '@/features/quota/providers/codex/data';
import { useResetStore, type ResetSteps } from '@/features/quota/resetFlow';
import { useSpendGuard, type AccountRead } from '@/features/quota/spendGuard';
import {
  ResetOutcomeUnknownError,
  ResetRefusedError,
  type SpendRequest,
} from '@/features/quota/spendRequest';
import { authFilesApi } from '@/services/api/authFiles';
import { apiClient } from '@/services/api/client';
import { useQuotaStore } from '@/stores';
import type { AuthFileItem } from '@/types';
import { installMemoryIndexedDb } from './helpers/memoryIndexedDb';

const KEY = 'claude:a.json';
const RECORD = 'test|claude:a.json';
const database = installMemoryIndexedDb();
afterAll(database.restore);
const store = () => useResetStore.getState();
const entry = () => store().entries[KEY];
/** An account whose quota was read just now, so earlier attempts are counted. */
const freshRead = (): AccountRead => ({
  after: useSpendGuard.getState().records[RECORD]?.id ?? null,
  resetsLeft: 2,
});
const steps = (overrides: Partial<ResetSteps> = {}) => {
  const calls: string[] = [];
  const step = (name: string) =>
    mock(async () => {
      calls.push(name);
    });
  const all: ResetSteps = {
    recordKey: RECORD,
    read: freshRead,
    spend: mock(async ({ claimSpend }: SpendRequest) => {
      await claimSpend();
      calls.push('spend');
    }),
    unlock: step('unlock'),
    lockHeld: async () => false,
    refreshList: async () => {},
    dropReads: () => {},
    reread: async () => {
      calls.push('reread');
    },
    isCurrent: () => true,
    ...overrides,
  };
  return { ...all, calls };
};

beforeEach(() => {
  store().clear();
  database.rows.clear();
  useSpendGuard.setState({ records: {} });
});

describe('reset flow', () => {
  test('spends exactly once, clears the lock, then reads the account again', async () => {
    const s = steps();
    expect(await store().run(KEY, 'spend', s)).toEqual({
      kind: 'done',
      spent: true,
      lock: 'clear',
    });
    expect(s.calls).toEqual(['spend', 'unlock', 'reread']);
    expect(entry()).toBeUndefined();
  });

  test('never touches the lock after a failed or unanswered spend', async () => {
    for (const [error, expected] of [
      [new Error('no'), { kind: 'not_spent', reason: 'failed', message: 'no' }],
      [new ResetRefusedError('wait'), { kind: 'not_spent', reason: 'refused', message: 'wait' }],
      [new ResetOutcomeUnknownError('timeout', false), { kind: 'unclear' }],
    ] as const) {
      store().clear();
      database.rows.clear();
      useSpendGuard.setState({ records: {} });
      const s = steps({ spend: () => Promise.reject(error) });
      expect(await store().run(KEY, 'spend', s)).toEqual(expected);
      expect(s.unlock).not.toHaveBeenCalled();
      // Whatever the answer, the numbers on screen are read again.
      expect(s.calls).toEqual(['reread']);
    }
  });

  test('reports a spent reset whose lock did not clear, and retries only the lock', async () => {
    const failing = steps({
      unlock: () => Promise.reject(new Error('502')),
      lockHeld: async () => true,
    });
    expect(await store().run(KEY, 'spend', failing)).toEqual({
      kind: 'lock_failed',
      spent: true,
      message: '502',
    });
    expect(failing.spend).toHaveBeenCalledTimes(1);

    // A second spend is refused outright while the lock is outstanding.
    const again = steps();
    expect(await store().run(KEY, 'spend', again)).toMatchObject({ reason: 'changed' });
    expect(again.calls).not.toContain('spend');

    // A retry that fails again still remembers that the reset was spent.
    const retry = steps({
      unlock: () => Promise.reject(new Error('still')),
      lockHeld: async () => true,
    });
    expect(await store().run(KEY, 'unlock', retry)).toMatchObject({
      kind: 'lock_failed',
      spent: true,
    });
    expect(retry.spend).not.toHaveBeenCalled();

    const last = steps();
    expect(await store().run(KEY, 'unlock', last)).toMatchObject({ kind: 'done', spent: true });
    expect(last.calls).toEqual(['unlock']);
    expect(entry()).toBeUndefined();
  });

  test('an unlock that failed on paper but left no lock counts as done', async () => {
    const s = steps({ unlock: () => Promise.reject(new Error('timeout')) });
    expect(await store().run(KEY, 'spend', s)).toEqual({
      kind: 'done',
      spent: true,
      lock: 'clear',
    });
    expect(database.rows.get(RECORD)).toMatchObject({ state: 'spent', unlockOwed: false });
  });

  test('unlocking alone never spends', async () => {
    const s = steps();
    expect(await store().run(KEY, 'unlock', s)).toMatchObject({ kind: 'done', spent: false });
    expect(s.calls).toEqual(['unlock']);
  });

  test('a second press while one is running does nothing', async () => {
    let finish = () => {};
    const s = steps({ spend: mock(() => new Promise<void>((resolve) => (finish = resolve))) });
    const first = store().run(KEY, 'spend', s);
    expect(entry()?.phase).toBe('spending');
    expect(await store().run(KEY, 'spend', s)).toBeNull();
    expect(await store().run(KEY, 'unlock', s)).toBeNull();
    while (!(s.spend as ReturnType<typeof mock>).mock.calls.length) await Bun.sleep(5);
    finish();
    await first;
    expect(s.spend).toHaveBeenCalledTimes(1);
    expect(s.unlock).toHaveBeenCalledTimes(1);
  });

  test('does not send the unlock to another proxy after a reconnect', async () => {
    const s = steps({ isCurrent: () => false });
    expect(await store().run(KEY, 'spend', s)).toEqual({ kind: 'stale' });
    expect(s.unlock).not.toHaveBeenCalled();
  });

  test('forgets outcomes when the panel connects elsewhere', async () => {
    await store().run(
      KEY,
      'unlock',
      steps({ unlock: () => Promise.reject(new Error('x')), lockHeld: async () => null })
    );
    expect(entry()).toBeDefined();
    useQuotaStore.getState().clearQuotaCache();
    expect(entry()).toBeUndefined();
  });

  test('an old session finishing leaves the new session its own entry', async () => {
    let endOld = () => {};
    let endNew = () => {};
    let current = true;
    const old = store().run(
      KEY,
      'unlock',
      steps({
        unlock: () => new Promise<void>((resolve) => (endOld = resolve)),
        isCurrent: () => current,
      })
    );
    useQuotaStore.getState().clearQuotaCache();
    current = false;
    const fresh = store().run(
      KEY,
      'unlock',
      steps({ unlock: () => new Promise<void>((resolve) => (endNew = resolve)) })
    );
    endOld();
    expect(await old).toEqual({ kind: 'stale' });
    expect(entry()?.phase).toBe('unlocking');
    endNew();
    expect((await fresh)?.kind).toBe('done');
    expect(entry()).toBeUndefined();
  });
});

describe('proxy lock API', () => {
  let post: ReturnType<typeof spyOn>;
  beforeEach(() => {
    post = spyOn(apiClient, 'post');
  });
  afterEach(() => post.mockRestore());

  test('posts the auth index and checks the answer is about that account', async () => {
    post.mockResolvedValue({ status: 'ok', auth_index: 'ab12', models: ['m'] });
    await authFilesApi.clearQuotaLock('ab12');
    expect(post.mock.calls).toEqual([['/reset-quota', { auth_index: 'ab12' }]]);

    for (const answer of [undefined, '', { status: 'ok', auth_index: 'other' }]) {
      post.mockResolvedValue(answer);
      expect(authFilesApi.clearQuotaLock('ab12')).rejects.toThrow();
    }
  });
});

/* ------------------------------------------- what counts as a spent reset */

type Upstream = { method: string; url: string; data?: string };
const reply = (body: unknown, status = 200) => ({
  status_code: status,
  header: {},
  body: JSON.stringify(body),
});

function mockUpstream(answerSpend: () => unknown) {
  const spends: Record<string, unknown>[] = [];
  const spy = spyOn(apiClient, 'post').mockImplementation((async (_: string, payload: Upstream) => {
    if (payload.method === 'POST') {
      spends.push(JSON.parse(payload.data ?? '{}'));
      const answer = answerSpend();
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (payload.url.includes('/profile')) return reply({ organization: { uuid: 'org-1' } });
    return reply({
      cedar_ember: {
        eligible: true,
        next_grant_id: 'grant_1',
        grants: [{ id: 'grant_1', resets_left: 2 }],
      },
    });
  }) as typeof apiClient.post);
  return { spends, restore: () => spy.mockRestore() };
}

let serial = 0;
const freshFile = (): AuthFileItem => ({ name: 'a.json', auth_index: `idx-${++serial}` });
const REQUEST = { requestId: 'id', claimSpend: async () => {} };
const outcomeOf = (run: Promise<void>) =>
  run.then(
    () => 'spent',
    (error) => (error instanceof ResetOutcomeUnknownError ? 'unknown' : 'refused')
  );

describe.each([
  ['Claude', CLAUDE_CONFIG.spendReset!, 'result', 'request_id', 'already_used', 'not_limited'],
  [
    'Codex',
    CODEX_CONFIG.spendReset!,
    'code',
    'redeem_request_id',
    'already_redeemed',
    'nothing_to_reset',
  ],
] as const)('%s spend request', (_name, spend, field, idField, already, refusal) => {
  test('sends one request and reads the answer, not just the 200', async () => {
    for (const [answer, expected] of [
      [reply({ [field]: 'reset' }), 'spent'],
      [reply({ [field]: already }), 'spent'],
      [reply({ [field]: refusal }), 'refused'],
      [reply({ error: 'no' }, 403), 'refused'],
      [reply({}), 'unknown'],
      [reply({}, 502), 'unknown'],
      [new Error('timeout'), 'unknown'],
      [Object.assign(new Error('bad request'), { status: 400 }), 'refused'],
      // Not proof: the request may have been carried out all the same.
      [Object.assign(new Error('conflict'), { status: 409 }), 'unknown'],
      [reply({}, 408), 'unknown'],
    ] as const) {
      const upstream = mockUpstream(() => answer);
      try {
        expect(await outcomeOf(spend(freshFile(), i18n.t, REQUEST))).toBe(expected);
        expect(upstream.spends).toHaveLength(1);
      } finally {
        upstream.restore();
      }
    }
  });

  test('sends the id it was given and asks for permission right before', async () => {
    const order: string[] = [];
    const upstream = mockUpstream(() => {
      order.push('sent');
      return reply({ [field]: 'reset' });
    });
    try {
      await spend(freshFile(), i18n.t, {
        requestId: 'id-1',
        claimSpend: async () => void order.push('asked'),
      });
      expect(upstream.spends[0][idField]).toBe('id-1');
      expect(order.slice(-2)).toEqual(['asked', 'sent']);
    } finally {
      upstream.restore();
    }
  });
});

test('after a Claude reset, header numbers from before it are not shown as current', async () => {
  const file = freshFile();
  const old = {
    observed_at: new Date(Date.now() - 60_000).toISOString(),
    signals: { 'anthropic-ratelimit-unified-5h-utilization': '1' },
  };
  const spent = mockUpstream(() => reply({ result: 'reset' }));
  await CLAUDE_CONFIG.spendReset!(file, i18n.t, REQUEST);
  spent.restore();

  const limited = spyOn(apiClient, 'post').mockResolvedValue(reply({ error: 'slow down' }, 429));
  try {
    expect(CLAUDE_CONFIG.fetchQuota({ ...file, quota: old }, i18n.t)).rejects.toThrow();
    const other = await CLAUDE_CONFIG.fetchQuota({ ...freshFile(), quota: old }, i18n.t);
    expect(other.windows[0].usedPercent).toBe(100);
    expect(other.resetsUnknown).toBe(true);
  } finally {
    limited.mockRestore();
  }
});
