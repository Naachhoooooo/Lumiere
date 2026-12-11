// ============================================================================
// LUMIERE V12.1 — CONFIGURATION & FORMATTING UTILITIES
// ============================================================================

export const VERSION = '12.1.0';

export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // UTC+05:30 (no DST)

export const CONFIG = {
  // Smart collection drift window
  BASE_WINDOW_MS: 5 * 60 * 1000,            // 5 min initial collection window
  DRIFT_STEP_MS: 5 * 60 * 1000,             // +5 min per extension
  AUTO_DRIFT_THRESHOLD_MS: 2 * 60 * 1000,   // auto-extend when <2 min left
  MAX_DRIFTS: 3,                            // 5m + (3 * 5m) = 20m hard ceiling
  MAX_WINDOW_MS: 20 * 60 * 1000,            // 20 min absolute max

  // Telegram & Cloudflare Free Tier dispatch tuning
  MAX_MESSAGES_PER_COPY_CALL: 100,          // Telegram copyMessages ceiling
  MAX_COPY_SUBREQUESTS_PER_WAVE: 40,        // Leaves 10 of 50 subrequests for D1 + admin notices
  USER_CONCURRENCY: 5,                      // Safe under Cloudflare's 6-socket simultaneous cap
  API_TIMEOUT_MS: 12_000,                   // Fast timeout prevents stalled wave hangs
  MAX_RETRY_ATTEMPTS: 3,                    // Transient network/5xx retry cap per user

  // Adaptive wave pacing (stays smoothly beneath Telegram's ~30 msg/s flood wall)
  TARGET_MSGS_PER_SECOND: 22,
  MIN_WAVE_DELAY_MS: 1_200,
  MAX_WAVE_DELAY_MS: 8_000,

  // D1 Write Hygiene & Retention
  ACTIVITY_DEBOUNCE_MS: 5 * 60 * 1000,      // Max 1 last_active_at write per user per 5 min
  REQUEST_COOLDOWN_MS: 5 * 60 * 1000,       // Cooldown between access requests from same user
  TELEMETRY_RETENTION_DAYS: 90,             // Pruned monthly by cron
  MAX_PENDING_PREVIEW: 25,                  // Prevents 4096-char Telegram text overflow
  MAX_BACKUP_ROWS_PER_TABLE: 25_000,        // Memory safety bound for monthly .sql dump
  MAX_RETAINED_DO_JOBS: 20,                 // Keep DO SQLite lean
} as const;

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
