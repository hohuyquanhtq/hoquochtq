/**
 * Lightweight dev-only quota monitor (`[QUOTA-CHECK]`).
 * Strictly no-op in production builds (`import.meta.env.DEV === false`).
 */

export type QuotaOperationKind =
  | 'FS_READ_DOC'
  | 'FS_READ_QUERY'
  | 'FS_WRITE'
  | 'FS_BATCH_WRITE'
  | 'FS_DELETE'
  | 'FS_LISTENER_ATTACH'
  | 'FS_LISTENER_EVENT'
  | 'FS_LISTENER_DETACH'
  | 'AI_REQUEST'
  | 'AI_CACHE_HIT'
  | 'CACHE_HIT';

interface QuotaCounters {
  fsReads: number;
  fsWrites: number;
  activeListeners: number;
  aiRequests: number;
  cacheHits: number;
}

const isDevEnv = Boolean(
  typeof import.meta !== 'undefined' &&
    (import.meta as { env?: { DEV?: boolean } }).env?.DEV
);

const counters: QuotaCounters = {
  fsReads: 0,
  fsWrites: 0,
  activeListeners: 0,
  aiRequests: 0,
  cacheHits: 0,
};

if (isDevEnv && typeof window !== 'undefined') {
  (window as unknown as { __HQTEST_QUOTA__?: QuotaCounters }).__HQTEST_QUOTA__ = counters;
}

export function logQuotaCheck(
  kind: QuotaOperationKind,
  target: string,
  meta?: Record<string, unknown>
): void {
  if (!isDevEnv) return;

  const docCount =
    typeof meta?.docs === 'number' && Number.isFinite(meta.docs)
      ? Math.max(0, meta.docs)
      : 1;

  switch (kind) {
    case 'FS_READ_DOC':
    case 'FS_READ_QUERY':
    case 'FS_LISTENER_EVENT':
      counters.fsReads += Math.max(1, docCount);
      break;
    case 'FS_WRITE':
    case 'FS_BATCH_WRITE':
    case 'FS_DELETE':
      counters.fsWrites += Math.max(1, docCount);
      break;
    case 'FS_LISTENER_ATTACH':
      counters.activeListeners += 1;
      break;
    case 'FS_LISTENER_DETACH':
      counters.activeListeners = Math.max(0, counters.activeListeners - 1);
      break;
    case 'AI_REQUEST':
      counters.aiRequests += 1;
      break;
    case 'AI_CACHE_HIT':
    case 'CACHE_HIT':
      counters.cacheHits += 1;
      break;
  }

  const summary = `totals={reads:${counters.fsReads}, writes:${counters.fsWrites}, listeners:${counters.activeListeners}, ai:${counters.aiRequests}, cacheHits:${counters.cacheHits}}`;
  if (meta && Object.keys(meta).length > 0) {
    console.log(`[QUOTA-CHECK] ${kind} | ${target} |`, meta, `| ${summary}`);
  } else {
    console.log(`[QUOTA-CHECK] ${kind} | ${target} | ${summary}`);
  }
}
