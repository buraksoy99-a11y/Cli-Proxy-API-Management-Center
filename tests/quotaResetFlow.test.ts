import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import i18n from '@/i18n';
import { CLAUDE_CONFIG } from '@/features/quota/providers/claude/data';
import { CODEX_CONFIG } from '@/features/quota/providers/codex/data';
import { isSpendBlocked, useResetStore, type ResetSteps } from '@/features/quota/resetFlow';
import {
  createSpendLedger,
  ResetOutcomeUnknownError,
  SPEND_REPLAY_MS,
} from '@/features/quota/spendRequest';
import { authFilesApi } from '@/services/api/authFiles';
import { apiClient } from '@/services/api/client';
import { useQuotaStore } from '@/stores';
import type { AuthFileItem } from '@/types';

const KEY = 'claude:a.json';
const store = () => useResetStore.getState();
const entry = () => store().entries[KEY];
const steps = (overrides: Partial<ResetSteps> = {}) => {
  const calls: string[] = [];
  const all = {
    spend: mock(async () => {
      calls.push('spend');
    }),
    unlock: mock(async () => {
      calls.push('unlock');
    }),
    isCurrent: () => true,
    ...overrides,
  };
  return { ...all, calls };
};

beforeEach(() => store().clear());

describe('reset flow', () => {
  test('spends exactly once, then clears the proxy lock', async () => {
    const s = steps();
    expect(await store().run(KEY, 'spend', s)).toEqual({ kind: 'done', spent: true });
    expect(s.calls).toEqual(['spend', 'unlock']);
    expect(entry()).toBeUndefined();
  });

  test('never touches the lock after a failed or unanswered spend', async () => {
    for (const [error, kind] of [
      [new Error('no'), 'spend_failed'],
      [new ResetOutcomeUnknownError('timeout'), 'spend_unknown'],
    ] as const) {
      store().clear();
      const s = steps({ spend: () => Promise.reject(error) });
      expect((await store().run(KEY, 'spend', s))?.kind).toBe(kind);
      expect(s.unlock).not.toHaveBeenCalled();
      expect(entry()?.outcome?.kind).toBe(kind);
      expect(isSpendBlocked(entry())).toBe(false);
    }
  });

  test('reports a spent reset whose lock did not clear, and retries only the lock', async () => {
    const failing = steps({ unlock: () => Promise.reject(new Error('502')) });
    expect(await store().run(KEY, 'spend', failing)).toEqual({
      kind: 'lock_failed',
      spent: true,
      message: '502',
    });
    expect(failing.spend).toHaveBeenCalledTimes(1);

    // A second spend is refused outright while the lock is outstanding.
    const again = steps();
    expect(isSpendBlocked(entry())).toBe(true);
    expect(await store().run(KEY, 'spend', again)).toBeNull();
    expect(again.calls).toEqual([]);

    // A retry that fails again still remembers that the reset was spent.
    const retry = steps({ unlock: () => Promise.reject(new Error('still')) });
    expect(await store().run(KEY, 'unlock', retry)).toMatchObject({
      kind: 'lock_failed',
      spent: true,
    });
    expect(retry.spend).not.toHaveBeenCalled();

    const last = steps();
    expect(await store().run(KEY, 'unlock', last)).toEqual({ kind: 'done', spent: true });
    expect(last.calls).toEqual(['unlock']);
    expect(entry()).toBeUndefined();
  });

  test('unlocking alone never spends', async () => {
    const s = steps();
    expect(await store().run(KEY, 'unlock', s)).toEqual({ kind: 'done', spent: false });
    expect(s.calls).toEqual(['unlock']);
  });

  test('a second press while one is running does nothing', async () => {
    let finish = () => {};
    const s = steps({ spend: mock(() => new Promise<void>((resolve) => (finish = resolve))) });
    const first = store().run(KEY, 'spend', s);
    expect(entry()?.phase).toBe('spending');
    expect(await store().run(KEY, 'spend', s)).toBeNull();
    expect(await store().run(KEY, 'unlock', s)).toBeNull();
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
    await store().run(KEY, 'unlock', steps({ unlock: () => Promise.reject(new Error('x')) }));
    expect(entry()).toBeDefined();
    useQuotaStore.getState().clearQuotaCache();
    expect(entry()).toBeUndefined();
  });
});

describe('spend ledger', () => {
  test('replays an unanswered request with the same id until it expires', () => {
    let now = 0;
    const ledger = createSpendLedger<object>(() => now);
    const { requestId } = ledger.open('a', {});
    expect(ledger.pending('a')?.requestId).toBe(requestId);
    now = SPEND_REPLAY_MS;
    expect(ledger.pending('a')).toBeUndefined();
    ledger.open('a', {});
    ledger.settle('a');
    expect(ledger.pending('a')).toBeUndefined();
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
    ] as const) {
      const upstream = mockUpstream(() => answer);
      try {
        expect(await outcomeOf(spend(freshFile(), i18n.t))).toBe(expected);
        expect(upstream.spends).toHaveLength(1);
      } finally {
        upstream.restore();
      }
    }
  });

  test('trying again after no answer replays the same request id', async () => {
    const answers: unknown[] = [new Error('timeout'), reply({ [field]: already })];
    const upstream = mockUpstream(() => answers.shift());
    const file = freshFile();
    try {
      expect(await outcomeOf(spend(file, i18n.t))).toBe('unknown');
      expect(await outcomeOf(spend(file, i18n.t))).toBe('spent');
      expect(upstream.spends[0][idField]).toBeString();
      expect(upstream.spends[1]).toEqual(upstream.spends[0]);
    } finally {
      upstream.restore();
    }
  });

  test('a refused replay stays unclear: the first request may have gone through', async () => {
    const answers: unknown[] = [new Error('timeout'), reply({ [field]: refusal })];
    const upstream = mockUpstream(() => answers.shift());
    const file = freshFile();
    try {
      await outcomeOf(spend(file, i18n.t));
      expect(await outcomeOf(spend(file, i18n.t))).toBe('unknown');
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
  await CLAUDE_CONFIG.spendReset!(file, i18n.t);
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
