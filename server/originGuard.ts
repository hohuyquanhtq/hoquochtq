import type { IncomingHttpHeaders, ServerResponse } from 'node:http';

const BLOCKED_EXTERNAL_HOST_PATTERNS: RegExp[] = [
  /htq[-_]?chem[-_]?hub/i,
  /htq[-_]?chemistry[-_]?hub/i,
  /long-factor-lk4jk/i,
];

function normalizeOrigin(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return null;
  }
}

function getHeaderSingle(headers: IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name.toLowerCase()];
  if (typeof raw === 'string') return raw.trim() || undefined;
  if (Array.isArray(raw) && raw.length > 0) return String(raw[0] || '').trim() || undefined;
  return undefined;
}

function isLocalDevOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return (
      u.hostname === 'localhost' ||
      u.hostname === '127.0.0.1' ||
      u.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

function isExplicitlyBlockedOrigin(origin: string): boolean {
  return BLOCKED_EXTERNAL_HOST_PATTERNS.some((pattern) => pattern.test(origin));
}

function buildAllowedOrigins(headers: IncomingHttpHeaders): Set<string> {
  const allowed = new Set<string>();

  // 1. Same-origin host from the incoming request (Vercel / reverse proxy / direct host)
  const forwardedHost = getHeaderSingle(headers, 'x-forwarded-host');
  const host = (forwardedHost || getHeaderSingle(headers, 'host') || '').split(',')[0]?.trim();
  const forwardedProto = (getHeaderSingle(headers, 'x-forwarded-proto') || 'https').split(',')[0]?.trim();
  if (host) {
    const sameOrigin = normalizeOrigin(`${forwardedProto}://${host}`);
    if (sameOrigin && !isExplicitlyBlockedOrigin(sameOrigin)) {
      allowed.add(sameOrigin);
    }
    const httpsOrigin = normalizeOrigin(`https://${host}`);
    if (httpsOrigin && !isExplicitlyBlockedOrigin(httpsOrigin)) {
      allowed.add(httpsOrigin);
    }
    if (host.startsWith('localhost') || host.startsWith('127.0.0.1')) {
      const httpOrigin = normalizeOrigin(`http://${host}`);
      if (httpOrigin) allowed.add(httpOrigin);
    }
  }

  // 2. Explicit env-configured official HQTest domains
  const envSingleOrigins = [
    process.env.VITE_PUBLIC_APP_URL,
    process.env.APP_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
    process.env.VERCEL_URL,
  ];
  for (const candidate of envSingleOrigins) {
    if (!candidate || candidate === 'MY_APP_URL') continue;
    const norm = normalizeOrigin(candidate);
    if (norm && !isExplicitlyBlockedOrigin(norm)) {
      allowed.add(norm);
    }
  }

  // 3. Comma-separated ALLOWED_ORIGINS env var
  const envList = (process.env.ALLOWED_ORIGINS || '').split(',');
  for (const item of envList) {
    const norm = normalizeOrigin(item);
    if (norm && !isExplicitlyBlockedOrigin(norm)) {
      allowed.add(norm);
    }
  }

  return allowed;
}

export interface OriginGuardResult {
  allowed: boolean;
  origin: string | null;
  reason?: string;
}

/**
 * Enforces strict same-origin / allowlisted CORS policy for HQTest API routes.
 * Rejects any cross-origin request from external websites (including htq-chem-hub*).
 */
export function evaluateOriginPolicy(headers: IncomingHttpHeaders): OriginGuardResult {
  const rawOrigin = getHeaderSingle(headers, 'origin');
  const rawReferer = getHeaderSingle(headers, 'referer');
  const isDev = process.env.NODE_ENV !== 'production';

  const normalizedOrigin = normalizeOrigin(rawOrigin);
  const normalizedReferer = normalizeOrigin(rawReferer);
  const effectiveOrigin = normalizedOrigin || normalizedReferer;

  // Non-browser server-to-server or direct navigation without Origin/Referer:
  // still block if explicit malformed/blocked Origin header was sent.
  if (!effectiveOrigin) {
    if (rawOrigin && rawOrigin.toLowerCase() === 'null') {
      return { allowed: false, origin: null, reason: 'null_origin_blocked' };
    }
    return { allowed: true, origin: null };
  }

  if (isExplicitlyBlockedOrigin(effectiveOrigin)) {
    return {
      allowed: false,
      origin: effectiveOrigin,
      reason: 'external_hub_origin_blocked',
    };
  }

  if (isDev && isLocalDevOrigin(effectiveOrigin)) {
    return { allowed: true, origin: effectiveOrigin };
  }

  const allowedSet = buildAllowedOrigins(headers);
  if (allowedSet.has(effectiveOrigin)) {
    return { allowed: true, origin: effectiveOrigin };
  }

  return {
    allowed: false,
    origin: effectiveOrigin,
    reason: 'untrusted_cross_origin',
  };
}

/**
 * Applies strict CORS headers and terminates blocked cross-origin requests with HTTP 403.
 * Returns `true` if the request was already handled (blocked with 403 or answered as OPTIONS 204).
 */
export function enforceApiOriginGuard(
  req: { method?: string; headers: IncomingHttpHeaders },
  res: ServerResponse & { status?: (code: number) => unknown; json?: (body: unknown) => void }
): boolean {
  const verdict = evaluateOriginPolicy(req.headers || {});
  res.setHeader('Vary', 'Origin');

  if (!verdict.allowed) {
    const payload = {
      error: 'Truy cập bị từ chối: nguồn gọi không nằm trong danh sách tên miền chính thức của HQTest.',
      code: 'CORS_ORIGIN_BLOCKED',
      reason: verdict.reason || 'untrusted_cross_origin',
    };
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    if (typeof res.status === 'function' && typeof res.json === 'function') {
      res.status(403);
      res.json(payload);
    } else {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(payload));
    }
    return true;
  }

  if (verdict.origin) {
    res.setHeader('Access-Control-Allow-Origin', verdict.origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Max-Age', '600');
  }

  if ((req.method || '').toUpperCase() === 'OPTIONS') {
    res.setHeader('Allow', 'GET, POST, HEAD, OPTIONS');
    res.statusCode = 204;
    res.end();
    return true;
  }

  return false;
}
