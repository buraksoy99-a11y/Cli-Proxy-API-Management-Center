/**
 * A localStorage for bun:test, which has none. `broken` makes every write fail.
 * `lagging` answers reads the way another browser process may: with what was
 * there before the latest writes reached it.
 */
export function installMemoryStorage() {
  const data = new Map<string, string>();
  const storage = {
    broken: false,
    lagging: null as Map<string, string> | null,
    snapshot: () => new Map(data),
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => (storage.lagging ?? data).get(key) ?? null,
    setItem(key: string, value: string) {
      if (storage.broken) throw new Error('QuotaExceededError');
      data.set(key, value);
    },
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  return {
    storage,
    restore: () => {
      if (before) Object.defineProperty(globalThis, 'localStorage', before);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    },
  };
}
