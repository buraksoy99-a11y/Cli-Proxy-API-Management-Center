/**
 * The few parts of IndexedDB that spendLease uses, for bun:test, which has none.
 * Read-write transactions run strictly one after another, as in a browser.
 * `broken` makes opening fail, `silent` never answers.
 */
export function installMemoryIndexedDb() {
  const data = new Map<string, unknown>();
  const control = { broken: false, silent: false, clear: () => data.clear() };
  let queue: Promise<unknown> = Promise.resolve();
  const later = () => new Promise((resolve) => setTimeout(resolve, 0));

  const transaction = () => {
    const steps: (() => void)[] = [];
    const tx = {
      oncomplete: null as (() => void) | null,
      onabort: null as (() => void) | null,
      onerror: null as (() => void) | null,
      error: null,
      objectStore: () => ({
        get(key: string) {
          const request = { result: undefined as unknown, onsuccess: null as (() => void) | null };
          steps.push(() => {
            request.result = structuredClone(data.get(key));
            request.onsuccess?.();
          });
          return request;
        },
        put: (value: unknown, key: string) =>
          steps.push(() => void data.set(key, structuredClone(value))),
        delete: (key: string) => steps.push(() => void data.delete(key)),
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
      result: { createObjectStore: () => {}, transaction, close: () => {} },
      error: new Error('IndexedDB is off'),
      onupgradeneeded: null as (() => void) | null,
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
    control,
    restore: () => {
      if (before) Object.defineProperty(globalThis, 'indexedDB', before);
      else delete (globalThis as { indexedDB?: unknown }).indexedDB;
    },
  };
}
