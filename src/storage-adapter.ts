/**
 * Session persistence, abstracted so the same SDK works in a browser
 * (localStorage), React Native (no localStorage — pass AsyncStorage or
 * SecureStore), or Node (no persistent storage available by default).
 * Async throughout on purpose: localStorage is synchronous but
 * AsyncStorage/SecureStore aren't, and making everything a Promise means
 * one interface covers both without special-casing either.
 */
export interface StorageAdapter {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
}

/** Wraps the browser's window.localStorage to satisfy StorageAdapter. */
export function localStorageAdapter(ls: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }): StorageAdapter {
  return {
    async get(key) {
      return ls.getItem(key)
    },
    async set(key, value) {
      ls.setItem(key, value)
    },
    async remove(key) {
      ls.removeItem(key)
    },
  }
}

/**
 * A non-persistent fallback — keeps the SDK usable (and non-crashing) in
 * any environment with no storage configured, at the cost of not
 * surviving a reload/restart. Used automatically when no real storage is
 * detected and none was explicitly provided.
 */
export function memoryStorage(): StorageAdapter {
  const store = new Map<string, string>()
  return {
    async get(key) {
      return store.get(key) ?? null
    },
    async set(key, value) {
      store.set(key, value)
    },
    async remove(key) {
      store.delete(key)
    },
  }
}

/**
 * Picks a sane default at createClient() time: localStorage if it exists
 * (a real browser), otherwise the in-memory fallback. React Native/Node
 * callers who want persistence pass their own adapter explicitly via
 * createClient({ storage }).
 */
export function detectStorage(): StorageAdapter {
  if (typeof window !== "undefined" && typeof window.localStorage !== "undefined") {
    return localStorageAdapter(window.localStorage)
  }
  return memoryStorage()
}
