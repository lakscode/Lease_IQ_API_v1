// API rate limiting: fixed-window counters in Postgres (migration 0600, rate_limit_hit()), so limits hold across
// every Edge Function isolate and the local Node server alike.
//
// Signed-in requests are counted per user (not per organization: X-Org-Id is only checked later by withOrg, so a
// forged header must not spend another organization's budget). Public requests are counted per client IP.
// Every request counts against the general limit plus the limits of the first RULES entry it matches, all in one
// database call. Over a limit → 429 { error, code: 'rate_limited' } with a Retry-After header.
//
// Settings: RATE_LIMIT=off turns limiting off; RATE_LIMIT_SCALE (e.g. 2 or 0.5) multiplies every limit.
// If the database call fails (e.g. migration 0600 not applied yet) the request is let through and a warning logged.
import type { Context, MiddlewareHandler } from 'hono';
import type { AppEnv } from './types.ts';
import { db } from './supabase.ts';
import { getEnv } from './runtime.ts';
import { clientIp } from './account-logins.ts';
import { log } from './log.ts';

interface Limit { window: number; max: number }   // window in seconds
interface Rule { name: string; label: string; method: string; path: RegExp; limits: Limit[] }

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86_400;

/** Paths are relative to /api. The first matching rule applies. */
export const RULES: Rule[] = [
  // Lease Assistant: each message is a Claude call over the lease text.
  { name: 'chat', label: 'Lease Assistant', method: 'POST', path: /^\/chat\/conversations\/[^/]+\/messages$/,
    limits: [{ window: MINUTE, max: 10 }, { window: HOUR, max: 100 }, { window: DAY, max: 500 }] },
  // Runs that send whole documents to the AI again.
  { name: 'ai', label: 'AI', method: 'POST',
    path: /^\/(files\/[^/]+\/(retry|reanalyze|signatures)|leases\/[^/]+\/(insights|review\/ai-check|documents\/[^/]+\/signature)|attachments\/[^/]+\/review|clauses\/documents\/[^/]+\/classify)$/,
    limits: [{ window: MINUTE, max: 20 }, { window: HOUR, max: 200 }] },
  // New files: each upload starts AI abstraction (lease files) or an AI review (attachments).
  { name: 'upload', label: 'upload', method: 'POST', path: /^\/(files|leases\/[^/]+\/attachments)$/,
    limits: [{ window: MINUTE, max: 100 }, { window: HOUR, max: 1000 }] },
  // Outgoing email and Jira tickets.
  { name: 'email', label: 'email', method: 'POST',
    path: /^\/(leases\/[^/]+\/report\/email|reports\/leases\/email|support\/tickets|admin\/settings\/email\/test|(orgs\/current|admin\/orgs\/[^/]+)\/(members|members\/import|invites\/[^/]+\/resend))$/,
    limits: [{ window: MINUTE, max: 10 }, { window: HOUR, max: 100 }] },
  // Local SVM classifier: no AI cost, but CPU-heavy on long texts.
  { name: 'svm', label: 'clause classifier', method: 'POST', path: /^\/clauses\/(predict|abstract)$/,
    limits: [{ window: MINUTE, max: 60 }] },
  // Public endpoints that write or look up tokens.
  { name: 'client-errors', label: 'error report', method: 'POST', path: /^\/client-errors$/,
    limits: [{ window: MINUTE, max: 20 }] },
  { name: 'invite-preview', label: 'invitation', method: 'GET', path: /^\/invites\/preview\//,
    limits: [{ window: MINUTE, max: 30 }] },
];

/** Applies to every counted request: per user when signed in, per IP otherwise. */
const GENERAL_USER: Limit[] = [{ window: MINUTE, max: 600 }];
const GENERAL_IP: Limit[] = [{ window: MINUTE, max: 300 }];

/** Uptime checks and the landing page aren't counted. */
const SKIP = [/^\/?$/, /^\/health$/, /^\/status$/];

interface Hit { bucket: string; window: number; max: number; rule: Rule | null }

function scale(): number {
  const s = Number(getEnv('RATE_LIMIT_SCALE'));
  return Number.isFinite(s) && s > 0 ? s : 1;
}

function enabled(): boolean {
  return !/^(off|false|0|no)$/i.test(getEnv('RATE_LIMIT') ?? '');
}

/** The counters one request is checked against. */
export function hitsFor(method: string, path: string, who: string): Hit[] {
  const k = scale();
  const signedIn = who.startsWith('user:');
  const hits: Hit[] = (signedIn ? GENERAL_USER : GENERAL_IP).map((l) => ({
    bucket: `${who}:all:${l.window}`, window: l.window, max: Math.max(1, Math.round(l.max * k)), rule: null,
  }));
  const rule = RULES.find((r) => r.method === method && r.path.test(path));
  if (rule) {
    for (const l of rule.limits) {
      hits.push({ bucket: `${who}:${rule.name}:${l.window}`, window: l.window, max: Math.max(1, Math.round(l.max * k)), rule });
    }
  }
  return hits;
}

function waitText(seconds: number): string {
  if (seconds < 90) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 90) return `${minutes} minutes`;
  return `${Math.ceil(minutes / 60)} hours`;
}

let lastWarning = 0;
function warnOnce(message: string) {
  if (Date.now() - lastWarning < 60_000) return;
  lastWarning = Date.now();
  log.warn('rate-limit', `Rate limiting skipped: ${message}`);
}

type Exceeded = { limit_bucket: string; hits: number; max_hits: number; retry_after: number };

/** Use after authenticate (so signed-in callers are counted per user). */
export const rateLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.method === 'OPTIONS' || !enabled()) return next();
  const path = c.req.path.replace(/^\/api/, '') || '/';
  if (SKIP.some((re) => re.test(path))) return next();

  const userId = (c.get('user') as { id?: string } | undefined)?.id;
  const who = userId ? `user:${userId}` : `ip:${clientIp(c as Context<AppEnv>) ?? 'unknown'}`;
  const hits = hitsFor(c.req.method, path, who);

  let exceeded: Exceeded[];
  try {
    const { data, error } = await db().rpc('rate_limit_hit', {
      p_buckets: hits.map((h) => h.bucket),
      p_windows: hits.map((h) => h.window),
      p_limits: hits.map((h) => h.max),
    });
    if (error) {
      warnOnce(error.message);
      return next();
    }
    exceeded = (data ?? []) as Exceeded[];
  } catch (err) {
    warnOnce((err as Error)?.message || String(err));
    return next();
  }
  if (!exceeded.length) return next();

  // Report the limit that frees up last, so retrying after Retry-After succeeds.
  const worst = exceeded.reduce((a, b) => (b.retry_after > a.retry_after ? b : a));
  const rule = hits.find((h) => h.bucket === worst.limit_bucket)?.rule ?? null;
  const what = rule ? `${rule.label} requests` : 'requests';
  log.info('rate-limit', `${c.req.method} ${path} limited (${worst.limit_bucket}: ${worst.hits}/${worst.max_hits})`, {
    userId: userId ?? null, bucket: worst.limit_bucket, retryAfter: worst.retry_after,
  });
  c.header('Retry-After', String(worst.retry_after));
  return c.json({ error: `Too many ${what}. Please try again in ${waitText(worst.retry_after)}.`, code: 'rate_limited' }, 429);
};
