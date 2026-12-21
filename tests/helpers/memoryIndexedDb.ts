/**
 * The few parts of IndexedDB that spendGuard uses, for bun:test, which has none.
 * Transactions run strictly one after another, as read-write ones do in a browser.
 * `broken` makes opening fail, `silent` never answers.
 */
type Row = { key: string };

export function installMemoryIndexedDb() {
  const rows = new Map<string, Row>();
  const control = { broken: false, silent: false };
  let queue: Promise<unknown> = Promise.resolve();
  const later = () => new Promise((resolve) => setTimeout(resolve, 0));

  const transaction = () => {
    const steps: (() => void)[] = [];
    const ask = (answer: () => unknown) => {
      const request = { result: undefined as unknown, onsuccess: null as (() => void) | null };
      steps.push(() => {
        request.result = structuredClone(answer());
        request.onsuccess?.();
      });
      return request;
    };
    const tx = {
      oncomplete: null as (() => void) | null,
      objectStore: () => ({
        get: (key: string) => ask(() => rows.get(key)),
        getAll: () => ask(() => [...rows.values()]),
        put: (row: Row) => ask(() => void rows.set(row.key, structuredClone(row))),
        delete: (key: string) => ask(() => void rows.delete(key)),
      }),
    };
    queue = queue.then(async () => {
      await later();
      while (steps.length > 0) {
        steps.shift()!();
        await later();
      }
      tx.oncomplete?.();
    });
    return tx;
  };

  const open = () => {
    const request = {
      result: { transaction, close: () => {} },
      error: new Error('IndexedDB is off'),
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };
    if (!control.silent) {
      setTimeout(() => (control.broken ? request.onerror?.() : request.onsuccess?.()), 0);
    }
    return request;
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', { value: { open }, configurable: true });
  return {
    rows,
    control,
    restore: () => {
      if (before) Object.defineProperty(globalThis, 'indexedDB', before);
      else delete (globalThis as { indexedDB?: unknown }).indexedDB;
    },
  };
}
