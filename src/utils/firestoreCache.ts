/**
 * Lightweight sessionStorage + in-memory TTL cache for Firestore read optimization.
 * Prevents redundant Firestore read units on F5 reloads, tab switches, and duplicate mounts.
 */

interface CacheEnvelope<T> {
  v: T;
  exp: number;
}

const MEMORY_CACHE = new Map<string, CacheEnvelope<unknown>>();
const CACHE_PREFIX = 'hqtest_fs_cache_v1:';

export const EXAM_LOOKUP_CACHE_TTL_MS = 20 * 60 * 1000; // 20 minutes
export const USER_PROFILE_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const WORKSPACE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const DIRECTORY_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

function hasSessionStorage(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.sessionStorage !== 'undefined';
  } catch {
    return false;
  }
}

export function getCachedValue<T>(key: string): T | null {
  const fullKey = `${CACHE_PREFIX}${key}`;
  const now = Date.now();

  const memHit = MEMORY_CACHE.get(fullKey);
  if (memHit) {
    if (memHit.exp > now) {
      return memHit.v as T;
    }
    MEMORY_CACHE.delete(fullKey);
  }

  if (!hasSessionStorage()) return null;

  try {
    const raw = window.sessionStorage.getItem(fullKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CacheEnvelope<T>;
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp <= now) {
      window.sessionStorage.removeItem(fullKey);
      return null;
    }
    MEMORY_CACHE.set(fullKey, parsed);
    return parsed.v;
  } catch {
    return null;
  }
}

export function setCachedValue<T>(
  key: string,
  value: T,
  ttlMs: number,
  options?: { memoryOnly?: boolean }
): void {
  const fullKey = `${CACHE_PREFIX}${key}`;
  const envelope: CacheEnvelope<T> = {
    v: value,
    exp: Date.now() + Math.max(1000, ttlMs),
  };

  MEMORY_CACHE.set(fullKey, envelope);

  if (options?.memoryOnly || !hasSessionStorage()) return;

  try {
    const serialized = JSON.stringify(envelope);
    // Avoid blowing up sessionStorage quota (> 1.5 MB per entry stays memory-only)
    if (serialized.length > 1_500_000) return;
    window.sessionStorage.setItem(fullKey, serialized);
  } catch {
    // Evict expired entries once if sessionStorage is full, then retry
    try {
      const now = Date.now();
      for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
        const k = window.sessionStorage.key(i);
        if (!k || !k.startsWith(CACHE_PREFIX)) continue;
        const raw = window.sessionStorage.getItem(k);
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw) as CacheEnvelope<unknown>;
          if (!parsed || parsed.exp <= now) {
            window.sessionStorage.removeItem(k);
          }
        } catch {
          window.sessionStorage.removeItem(k);
        }
      }
      window.sessionStorage.setItem(fullKey, JSON.stringify(envelope));
    } catch {
      // Fall back silently to memory cache
    }
  }
}

export function removeCachedValue(key: string): void {
  const fullKey = `${CACHE_PREFIX}${key}`;
  MEMORY_CACHE.delete(fullKey);
  if (!hasSessionStorage()) return;
  try {
    window.sessionStorage.removeItem(fullKey);
  } catch {
    // ignore
  }
}

export function invalidateCacheByPrefix(prefix: string): void {
  const fullPrefix = `${CACHE_PREFIX}${prefix}`;
  for (const k of Array.from(MEMORY_CACHE.keys())) {
    if (k.startsWith(fullPrefix)) {
      MEMORY_CACHE.delete(k);
    }
  }
  if (!hasSessionStorage()) return;
  try {
    for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
      const k = window.sessionStorage.key(i);
      if (k && k.startsWith(fullPrefix)) {
        window.sessionStorage.removeItem(k);
      }
    }
  } catch {
    // ignore
  }
}
