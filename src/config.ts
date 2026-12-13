// ============================================================================
// LUMIERE V12.1 — CONFIGURATION & FORMATTING UTILITIES
// ============================================================================

export const VERSION = '12.2.0';

export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // UTC+05:30 (no DST)

export const CONFIG = {
  // Hard capacity ceiling tuned for Cloudflare Workers Free Tier
  MAX_APPROVED_SUBSCRIBERS: 1_000,          // Hard cap on active (APPROVED) members
  CAPACITY_WARN_RATIO: 0.9,                 // 90% warning threshold (900 / 1,000)
  CAPACITY_ALERT_MILESTONES: [900, 950, 1_000] as readonly number[],

  // Smart collection drift window
  BASE_WINDOW_MS: 5 * 60 * 1000,            // 5 min initial collection window
  DRIFT_STEP_MS: 5 * 60 * 1000,             // +5 min per extension
  AUTO_DRIFT_THRESHOLD_MS: 2 * 60 * 1000,   // auto-extend when <2 min left
  MAX_DRIFTS: 3,                            // 5m + (3 * 5m) = 20m hard ceiling
  MAX_WINDOW_MS: 20 * 60 * 1000,            // 20 min absolute max

  // Telegram & Cloudflare Free Tier dispatch tuning
  MAX_MESSAGES_PER_COPY_CALL: 100,          // Telegram copyMessages ceiling
  MAX_SUBREQUESTS_PER_ALARM: 46,            // Hard safety ceiling beneath 50 Free Tier cap
  MAX_COPY_SUBREQUESTS_PER_WAVE: 35,        // Fast & safe wave cap for up to 1,000 members
  TARGET_ITEMS_PER_WAVE: 120,               // Smooths multi-item drops beneath Telegram flood wall
  HEAVY_BATCH_SINGLE_USER_THRESHOLD: 150,   // Drop to 1 user/wave on 150+ item drops to prevent 400-msg bursts
  USER_CONCURRENCY: 5,                      // Safe under Cloudflare's 6-socket simultaneous cap
  API_TIMEOUT_MS: 12_000,                   // Base Telegram API timeout
  COPY_TIMEOUT_PER_MSG_MS: 130,             // Extra timeout headroom per message in copyMessages
  COPY_TIMEOUT_MAX_MS: 25_000,              // Prevents false-timeout duplicate retries on 100-msg chunks
  MAX_RETRY_ATTEMPTS: 3,                    // Transient network/5xx retry cap per target

  // Balanced AIMD adaptive pacing (auto-tunes beneath Telegram's ~30 msg/s flood wall)
  MIN_TARGET_MSGS_PER_SECOND: 10,
  TARGET_MSGS_PER_SECOND: 20,
  MAX_TARGET_MSGS_PER_SECOND: 24,
  PACING_DECAY_FACTOR: 0.75,                // Multiplicative step-down on subscriber 429
  PACING_RECOVERY_STEP: 0.5,                // Gradual additive recovery per clean wave
  MIN_WAVE_DELAY_MS: 1_200,
  MAX_WAVE_DELAY_MS: 25_000,

  // D1 Write Hygiene, Prefetching & Retention
  SUBSCRIBER_PREFETCH_BATCH_SIZE: 100,      // Prefetch 100 subscriber IDs per D1 query (10 queries/1,000)
  D1_COMMIT_FLUSH_THRESHOLD: 40,            // Coalesce small wave commits up to 40 D1 statements
  MAX_D1_BATCH_STATEMENTS: 50,              // Keeps D1 batch commits lean and reliable
  ACTIVITY_DEBOUNCE_MS: 5 * 60 * 1000,      // Max 1 last_active_at write per user per 5 min
  REQUEST_COOLDOWN_MS: 5 * 60 * 1000,       // Cooldown between access requests from same user
  TELEMETRY_RETENTION_DAYS: 90,             // Pruned monthly by cron
  MAX_PENDING_PREVIEW: 25,                  // Prevents 4096-char Telegram text overflow
  MAX_BACKUP_ROWS_PER_TABLE: 25_000,        // Memory safety bound for monthly .sql dump
  MAX_RETAINED_DO_JOBS: 20,                 // Keep DO SQLite lean
} as const;

/**
 * Computes the optimal maximum number of full-batch subscribers to include in a
 * single wave: blasts small drops (1-3 items) rapidly at up to 35 users/wave,
 * paces 60-149 item drops at 2 users/wave, and drops to 1 user/wave at 150+
 * items so 200-message batches never trigger 400-message bursts.
 */
export function computeAdaptiveWaveUserCap(
  totalItems: number,
  remainingSubrequestBudget: number,
  chunksPerUser: number
): number {
  if (remainingSubrequestBudget <= 0 || chunksPerUser <= 0) return 0;
  const subrequestCap = Math.floor(remainingSubrequestBudget / chunksPerUser);
  if (subrequestCap <= 0) return 0;

  const safeItems = Math.max(1, totalItems);
  if (safeItems >= CONFIG.HEAVY_BATCH_SINGLE_USER_THRESHOLD) {
    return 1;
  }

  const floodSafeCap = Math.max(2, Math.floor(CONFIG.TARGET_ITEMS_PER_WAVE / safeItems));
  return Math.max(1, Math.min(subrequestCap, floodSafeCap));
}

/**
 * Scales copyMessages HTTP timeout by chunk size so 50-100 message media copies
 * do not suffer premature timeouts that would cause duplicate retries.
 */
export function computeCopyTimeoutMs(messageCount: number): number {
  const safeCount = Math.max(0, Math.floor(messageCount));
  return Math.min(
    CONFIG.COPY_TIMEOUT_MAX_MS,
    CONFIG.API_TIMEOUT_MS + safeCount * CONFIG.COPY_TIMEOUT_PER_MSG_MS
  );
}

/**
 * Balanced AIMD rate controller: steps down multiplicatively on subscriber 429
 * responses and recovers gradually on clean waves.
 */
export function computeNextPacingMps(currentMps: number, hitRateLimit: boolean): number {
  const base =
    Number.isFinite(currentMps) && currentMps > 0 ? currentMps : CONFIG.TARGET_MSGS_PER_SECOND;
  const clamped = Math.min(
    CONFIG.MAX_TARGET_MSGS_PER_SECOND,
    Math.max(CONFIG.MIN_TARGET_MSGS_PER_SECOND, base)
  );

  if (hitRateLimit) {
    return Math.max(
      CONFIG.MIN_TARGET_MSGS_PER_SECOND,
      Math.round(clamped * CONFIG.PACING_DECAY_FACTOR * 10) / 10
    );
  }

  return Math.min(
    CONFIG.MAX_TARGET_MSGS_PER_SECOND,
    Math.round((clamped + CONFIG.PACING_RECOVERY_STEP) * 10) / 10
  );
}

/**
 * Computes the inter-wave alarm delay based on actual copied messages, adaptive
 * pacing rate, or Telegram rate-limit retry_after.
 */
export function computeWaveDelayMs(
  totalMessagesSentInWave: number,
  rateLimitRetryAfterSec: number | null,
  targetMsgsPerSec: number = CONFIG.TARGET_MSGS_PER_SECOND
): number {
  if (rateLimitRetryAfterSec !== null) {
    return Math.max(2_000, (rateLimitRetryAfterSec + 1) * 1_000);
  }
  const effectiveMps =
    Number.isFinite(targetMsgsPerSec) && targetMsgsPerSec > 0
      ? targetMsgsPerSec
      : CONFIG.TARGET_MSGS_PER_SECOND;
  const pacedMs = Math.ceil(Math.max(1, totalMessagesSentInWave) / effectiveMps) * 1_000;
  return Math.min(CONFIG.MAX_WAVE_DELAY_MS, Math.max(CONFIG.MIN_WAVE_DELAY_MS, pacedMs));
}

export function logEvent(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, unknown> = {}
): void {
  const payload = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  });
  if (level === 'error') {
    console.error(payload);
  } else if (level === 'warn') {
    console.warn(payload);
  } else {
    console.log(payload);
  }
}

export function getFormattedIST(dateObj: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(dateObj);

  const map: Record<string, string> = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  const dayPeriod = (map.dayPeriod || '').toUpperCase();
  return `${map.day} ${map.month} ${map.year}, ${map.hour}:${map.minute} ${dayPeriod} IST`;
}

export interface PreviousMonthWindowIST {
  startMs: number;
  endMs: number;
  label: string;    // e.g. "Nov 2026"
  fileSlug: string; // e.g. "2026-11"
}

/**
 * Computes the exact [startMs, endMs) UTC millisecond boundaries for the
 * previous calendar month in IST (Asia/Kolkata, fixed UTC+05:30).
 */
export function getPreviousMonthWindowIST(nowMs: number = Date.now()): PreviousMonthWindowIST {
  const istNow = new Date(nowMs + IST_OFFSET_MS);
  const currYear = istNow.getUTCFullYear();
  const currMonth = istNow.getUTCMonth(); // 0..11

  const prevYear = currMonth === 0 ? currYear - 1 : currYear;
  const prevMonth = currMonth === 0 ? 11 : currMonth - 1;

  const startMs = Date.UTC(prevYear, prevMonth, 1, 0, 0, 0, 0) - IST_OFFSET_MS;
  const endMs = Date.UTC(currYear, currMonth, 1, 0, 0, 0, 0) - IST_OFFSET_MS;

  const monthNames = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];
  const label = `${monthNames[prevMonth]} ${prevYear}`;
  const fileSlug = `${prevYear}-${String(prevMonth + 1).padStart(2, '0')}`;

  return { startMs, endMs, label, fileSlug };
}

export function formatRemainingTime(expiresAt: number): string {
  const diffMs = expiresAt - Date.now();
  if (diffMs <= 0) return 'Dispatching...';
  const mins = Math.floor(diffMs / 60_000);
  const secs = Math.floor((diffMs % 60_000) / 1_000);
  return `${mins}m ${secs}s`;
}

export function formatTimeAgo(timestamp: number | null | undefined): string {
  if (!timestamp) return 'Never';
  const diffMs = Math.max(0, Date.now() - Number(timestamp));
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'Just now';
  if (mins === 1) return '1 minute ago';
  if (mins < 60) return `${mins} minutes ago`;
  const hours = Math.floor(mins / 60);
  if (hours === 1) return '1 hour ago';
  if (hours < 24) return `${hours} hours ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return '1 day ago';
  return `${days} days ago`;
}

export function escapeHtml(str: string | null | undefined): string {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatDisplayName(
  firstName: string | null | undefined,
  lastName?: string | null | undefined,
  fallback = 'User'
): string {
  return `${firstName || ''} ${lastName || ''}`.trim() || fallback;
}

export function formatTelegramHandle(username: string | null | undefined): string {
  if (!username) return '';
  const clean = username.trim().replace(/^@+/, '');
  return clean ? `@${clean}` : '';
}

const SUBSCRIBER_STATUS_LABELS: Record<string, string> = {
  APPROVED: 'Active',
  PENDING: 'Pending',
  REJECTED: 'Rejected',
  BLOCKED: 'Blocked',
};

export function formatSubscriberStatus(status: string | null | undefined): string {
  const key = String(status || '').toUpperCase();
  return SUBSCRIBER_STATUS_LABELS[key] ?? (status || 'Unknown');
}

/**
 * Constant-time string comparison using SHA-256 digests so differing lengths
 * never leak timing info or throw RangeError in crypto.subtle.timingSafeEqual.
 */
export async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(hashA, hashB);
}
