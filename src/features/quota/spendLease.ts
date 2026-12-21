/**
 * One spender per account across all tabs of a browser.
 *
 * localStorage cannot decide that: reading and then writing it is two steps,
 * and another tab's write may not be visible yet. IndexedDB runs overlapping
 * read-write transactions strictly one after another, whichever tab they come
 * from. Unlike the Web Locks API it also works on a plain-http address, where
 * the panel may be opened from a phone.
 *
 * A lease ends by itself, so a tab that dies while holding one blocks nobody
 * for long. (tests/quotaSpendGuard.test.ts)
 */

const DATABASE = 'cpamc-reset';
const STORE = 'leases';
/** A browser that does not answer by then counts as having no IndexedDB. */
const PATIENCE_MS = 3_000;

interface Lease {
  id: string;
  until: number;
}

const openDatabase = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/** Reads and replaces a lease in one step. `undefined` leaves it, `null` removes it. */
async function change(
  key: string,
  next: (held: Lease | undefined) => Lease | null | undefined
): Promise<void> {
  const database = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE, 'readwrite');
      const store = transaction.objectStore(STORE);
      const request = store.get(key);
      request.onsuccess = () => {
        const lease = next(request.result as Lease | undefined);
        if (lease) store.put(lease, key);
        else if (lease === null) store.delete(key);
      };
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

const withPatience = <T>(work: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('IndexedDB does not answer')), PATIENCE_MS);
    }),
  ]).finally(() => clearTimeout(timer));
};

export const spendLease = {
  /** False when another attempt holds the account. Rejects when the browser cannot tell. */
  async take(key: string, id: string, ms: number): Promise<boolean> {
    let taken = false;
    const work = change(key, (held) => {
      const now = Date.now();
      if (held && held.until > now) {
        // Longer than any lease lasts: the clock was set back since.
        return held.until > now + ms ? { ...held, until: now + ms } : undefined;
      }
      taken = true;
      return { id, until: now + ms };
    });
    await withPatience(work);
    return taken;
  },

  /** Starts the time over. False when the lease ran out or went to someone else. */
  async renew(key: string, id: string, ms: number): Promise<boolean> {
    let until = 0;
    const work = change(key, (held) => {
      if (held?.id !== id) return undefined;
      until = Date.now() + ms;
      return { id, until };
    });
    await withPatience(work).catch(() => {
      until = 0;
    });
    return Date.now() < until;
  },

  /** Best effort: a lease that cannot be handed back runs out. */
  async end(key: string, id: string): Promise<void> {
    const work = change(key, (held) => (held?.id === id ? null : undefined));
    await withPatience(work).catch(() => {});
  },
};
