// ============================================================================
// LUMIERE BOT — CONFIGURATION & UTILITIES
// ============================================================================

export const CONFIG = {
  BASE_WINDOW_MS: 5 * 60 * 1000,               // 5 minutes initial collection window
  DRIFT_STEP_MS: 5 * 60 * 1000,                // +5 minutes per extension
  AUTO_DRIFT_THRESHOLD_MS: 2 * 60 * 1000,      // auto-extend if < 2 min left when new file arrives
  MAX_DRIFTS: 3,                               // 5m base + (3 × 5m) = 20 minutes hard ceiling
  MAX_WINDOW_MS: 20 * 60 * 1000,               // 20 minutes absolute maximum
  USER_CONCURRENCY: 20,                        // parallel subscribers per dispatch batch
  WAVE_WINDOW_MS: 1000,                        // dynamic pacing window per batch (ms)

  // Two-Way Micro-Pulse Settings (zero-spam milestone gating)
  PULSE_DELIVERY_STEP: 25,                     // trigger check-in every 25th delivered item
  PULSE_SILENT_WINDOW_MS: 30 * 24 * 60 * 60 * 1000,   // skip if user reacted/interacted within 30d
  PULSE_FATIGUE_COOLDOWN_MS: 60 * 24 * 60 * 60 * 1000,// 60d mute if user taps "Too frequent"
  MAX_PULSES_PER_WAVE: 3                       // hard cap per wave to protect 50-subrequest limit
};

// Maximum Cloudflare subrequests consumed per wave (free tier limit: 50 total).
// Set to 30 to leave ample headroom for D1 queries, up to 3 pulses, retries, and admin notices.
export const MAX_SUBREQUEST_BUDGET_PER_WAVE = 30;

export function getCreds(env) {
  const adminList = String(env.ADMIN_IDS || '')
    .split(',')
    .map(s => Number(s.trim()))
    .filter(n => !isNaN(n) && n > 0);
  const rawSourceId = env.SOURCE_ID || env.SOURCE_CHANNEL_ID || '';
  return {
    BOT_TOKEN: String(env.BOT_TOKEN || '').trim(),
    ADMIN_IDS: adminList,
    SOURCE_ID: String(rawSourceId).trim()
  };
}

export function getFormattedIST(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  }).formatToParts(dateObj);
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const dayPeriod = (map.dayPeriod || '').toUpperCase();
  return `${map.day} ${map.month} ${map.year}, ${map.hour}:${map.minute} ${dayPeriod} IST`;
}

export function formatRemainingTime(expiresAt) {
  const diffMs = Math.max(0, expiresAt - Date.now());
  const mins = Math.floor(diffMs / 60000);
  const secs = Math.floor((diffMs % 60000) / 1000);
  return `${mins}m ${secs}s`;
}

export function formatTimeAgo(timestamp) {
  if (!timestamp) return 'Never';
  const diffMs = Math.max(0, Date.now() - Number(timestamp));
  const mins = Math.floor(diffMs / 60000);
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

export function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export const sleep = (ms) => new Promise(res => setTimeout(res, ms));
