// ============================================================================
// LUMIERE V12.2 — BROADCAST COORDINATOR (SQLite Durable Object + Alarm Engine)
// ============================================================================

import { DurableObject } from 'cloudflare:workers';
import {
  CONFIG,
  computeAdaptiveWaveUserCap,
  computeNextPacingMps,
  computeWaveDelayMs,
  escapeHtml,
  logEvent,
} from '../config';
import { getCreds, type Env } from '../env';
import { Repository, type MirrorDeliveryStatus } from '../db/repository';
import { TelegramAPI } from '../telegram/client';
import {
  broadcastToAdmins,
  buildBroadcastCompletionText,
  sendInitialQueuePanels,
  syncQueuePanelsAcrossAdmins,
  type ActiveJobSnapshot,
  type PanelMessageRef,
  type QueueStatusSnapshot,
} from '../telegram/ui';
import { buildAlbumAwareChunks } from './chunker';
import { ensureDoSchema } from './schema';

type QueueMetaRow = {
  source_id: string;
  source_title: string;
  active: number;
  opened_at: number;
  expires_at: number;
  drift_count: number;
  max_drifts: number;
  panel_messages_json: string;
};

type BroadcastJobRow = {
  id: number;
  source_id: string;
  source_title: string;
  chunks_json: string;
  total_items: number;
  total_subscribers: number;
  cursor_subscriber_id: number;
  reached_subscribers: number;
  sent_count: number;
  failed_count: number;
  blocked_count: number;
  mirror_chat_id: string;
  mirror_chat_title: string;
  mirror_status: string;
  mirror_next_chunk_idx: number;
  mirror_attempts: number;
  mirror_sent_count: number;
  mirror_failed_count: number;
  mirror_error: string;
  prefetched_ids_json: string;
  mirror_retry_after_at: number;
  pacing_mps: number;
  status: string;
  panel_messages_json: string;
  started_at: number;
  created_at: number;
  error_reason: string | null;
};

type PendingD1CommitRow = {
  id: number;
  deliveries_json: string;
  blocked_ids_json: string;
  last_broadcast_msg_id: number;
};

interface WaveTask {
  userId: number;
  nextChunkIdx: number;
  endChunkIdx: number;
  attempts: number;
}

interface MirrorWaveTask {
  chatId: number;
  nextChunkIdx: number;
  endChunkIdx: number;
  attempts: number;
}

interface MirrorWaveUpdate {
  sentDelta: number;
  failedDelta: number;
  nextChunkIdx: number;
  attempts: number;
  status: MirrorDeliveryStatus | 'PENDING';
  error: string;
  retryAfterAt: number;
}

interface RetryCheckpoint {
  userId: number;
  nextChunkIdx: number;
  attempts: number;
}

interface WaveExecutionResult {
  waveSent: number;
  waveFailed: number;
  waveReachedSubscribers: number;
  subrequestsMade: number;
  rateLimitRetryAfterSec: number | null;
  fatalSourceError: string | null;
  deliveryUpdates: Array<{ userId: number; count: number }>;
  blockedUserIds: number[];
  requeueList: RetryCheckpoint[];
  mirrorUpdate: MirrorWaveUpdate | null;
}

export interface FullStatusResult {
  queue: QueueStatusSnapshot;
  activeJob: ActiveJobSnapshot | null;
}

function parsePanelMessages(rawJson: string | null | undefined): PanelMessageRef[] {
  try {
    return JSON.parse(rawJson || '[]') as PanelMessageRef[];
  } catch {
    return [];
  }
}

function parseNumberArray(rawJson: string | null | undefined): number[] {
  try {
    const parsed = JSON.parse(rawJson || '[]') as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((n) => Number(n))
      .filter((n) => Number.isSafeInteger(n) && n > 0);
  } catch {
    return [];
  }
}

function mergeDeliveryUpdates(
  existing: Array<{ userId: number; count: number }>,
  incoming: Array<{ userId: number; count: number }>
): Array<{ userId: number; count: number }> {
  const byUser = new Map<number, number>();
  for (const d of existing) {
    byUser.set(d.userId, (byUser.get(d.userId) || 0) + d.count);
  }
  for (const d of incoming) {
    byUser.set(d.userId, (byUser.get(d.userId) || 0) + d.count);
  }
  return Array.from(byUser.entries()).map(([userId, count]) => ({ userId, count }));
}

function countRemainingItems(chunks: number[][], startChunkIdx: number): number {
  let total = 0;
  for (let i = startChunkIdx; i < chunks.length; i++) {
    total += chunks[i]?.length || 0;
  }
  return total;
}

export class BroadcastCoordinator extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      ensureDoSchema(this.sql);
    });
  }

  private readQueueMeta(): QueueMetaRow {
    return this.sql.exec<QueueMetaRow>('SELECT * FROM queue_meta WHERE id = 1').one();
  }

  private countPending(sourceId: string): number {
    if (!sourceId) return 0;
    const row = this.sql
      .exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM pending_items WHERE source_id = ?', sourceId)
      .one();
    return Number(row.cnt || 0);
  }

  private countPendingD1Commits(): number {
    const row = this.sql
      .exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM pending_d1_commits')
      .one();
    return Number(row.cnt || 0);
  }

  private buildQueueSnapshot(meta: QueueMetaRow, itemCount?: number): QueueStatusSnapshot {
    return {
      sourceId: meta.source_id,
      sourceTitle: meta.source_title,
      active: Boolean(meta.active),
      openedAt: Number(meta.opened_at),
      expiresAt: Number(meta.expires_at),
      driftCount: Number(meta.drift_count),
      maxDrifts: Number(meta.max_drifts || CONFIG.MAX_DRIFTS),
      itemCount: itemCount ?? this.countPending(meta.source_id),
      panelMessages: parsePanelMessages(meta.panel_messages_json),
    };
  }

  private async scheduleNextAlarm(jobDelayMs?: number): Promise<void> {
    const now = Date.now();
    const activeJob = this.sql
      .exec<{ id: number }>(
        "SELECT id FROM broadcast_jobs WHERE status IN ('RUNNING', 'QUEUED') ORDER BY id ASC LIMIT 1"
      )
      .toArray()[0];

    const hasPendingCommits = this.countPendingD1Commits() > 0;
    const meta = this.readQueueMeta();
    const queueActive = Boolean(meta.active) && meta.expires_at > 0;

    let nextFireAt: number | null = null;
    if (activeJob || hasPendingCommits) {
      nextFireAt = now + Math.max(100, jobDelayMs ?? CONFIG.MIN_WAVE_DELAY_MS);
    }
    if (queueActive) {
      const queueFireAt = Math.max(now + 100, Number(meta.expires_at));
      nextFireAt = nextFireAt === null ? queueFireAt : Math.min(nextFireAt, queueFireAt);
    }

    if (nextFireAt !== null) {
      await this.ctx.storage.setAlarm(nextFireAt);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  /**
   * Flushes buffered D1 wave outcomes stored in DO SQLite, returning actual
   * D1 subrequests consumed so alarm() stays strictly under the 50-subrequest limit.
   */
  private async flushPendingD1Commits(maxSubrequests = 15): Promise<number> {
    if (maxSubrequests <= 0) return 0;

    const rows = this.sql
      .exec<PendingD1CommitRow>(
        'SELECT id, deliveries_json, blocked_ids_json, last_broadcast_msg_id FROM pending_d1_commits ORDER BY id ASC LIMIT ?',
        maxSubrequests
      )
      .toArray();

    let subrequestsUsed = 0;
    for (const row of rows) {
      const deliveries = JSON.parse(row.deliveries_json) as Array<{ userId: number; count: number }>;
      const blockedIds = JSON.parse(row.blocked_ids_json) as number[];
      const stmtCount = deliveries.length + blockedIds.length * 2;
      const neededSubrequests = Math.max(1, Math.ceil(stmtCount / CONFIG.MAX_D1_BATCH_STATEMENTS));

      if (subrequestsUsed > 0 && subrequestsUsed + neededSubrequests > maxSubrequests) {
        break;
      }

      await Repository.commitWaveOutcomes(
        this.env,
        deliveries,
        blockedIds,
        Number(row.last_broadcast_msg_id)
      );
      this.sql.exec('DELETE FROM pending_d1_commits WHERE id = ?', row.id);
      subrequestsUsed += neededSubrequests;
    }
    return subrequestsUsed;
  }

  private resetQueueMetaSync(): void {
    this.sql.exec(
      `UPDATE queue_meta SET
         active = 0,
         opened_at = 0,
         expires_at = 0,
         drift_count = 0,
         panel_messages_json = '[]'
       WHERE id = 1`
    );
  }

  private freezeQueueIntoJobSync(): { jobId: number; itemCount: number } | null {
    return this.ctx.storage.transactionSync(() => this.freezeQueueIntoJobInternal());
  }

  private freezeQueueIntoJobInternal(): { jobId: number; itemCount: number } | null {
    const meta = this.readQueueMeta();
    if (!meta.source_id) {
      this.resetQueueMetaSync();
      return null;
    }

    const rows = this.sql
      .exec<{ message_id: number; media_group_id: string | null }>(
        'SELECT message_id, media_group_id FROM pending_items WHERE source_id = ? ORDER BY message_id ASC',
        meta.source_id
      )
      .toArray();

    if (rows.length === 0) {
      this.resetQueueMetaSync();
      return null;
    }

    const chunks = buildAlbumAwareChunks(
      rows.map((r) => ({
        messageId: Number(r.message_id),
        mediaGroupId: r.media_group_id ? String(r.media_group_id) : null,
      })),
      CONFIG.MAX_MESSAGES_PER_COPY_CALL
    );

    const maxMsgId = Number(rows[rows.length - 1]!.message_id);
    const now = Date.now();

    this.sql.exec(
      `INSERT INTO broadcast_jobs
         (source_id, source_title, chunks_json, total_items, status, panel_messages_json, created_at)
       VALUES (?, ?, ?, ?, 'QUEUED', ?, ?)`,
      meta.source_id,
      meta.source_title || 'Source',
      JSON.stringify(chunks),
      rows.length,
      meta.panel_messages_json || '[]',
      now
    );

    const inserted = this.sql.exec<{ id: number }>('SELECT last_insert_rowid() AS id').one();
    this.sql.exec(
      'DELETE FROM pending_items WHERE source_id = ? AND message_id <= ?',
      meta.source_id,
      maxMsgId
    );

    this.resetQueueMetaSync();
    return { jobId: Number(inserted.id), itemCount: rows.length };
  }

  async enqueuePost(
    sourceId: string,
    sourceTitle: string,
    messageId: number,
    mediaGroupId: string | null
  ): Promise<{ duplicate: boolean; firstMessage: boolean; itemCount: number }> {
    const now = Date.now();

    const { duplicate, firstMessage, itemCount, openedAt, frozenPrevPanels } =
      this.ctx.storage.transactionSync(() => {
        const meta = this.readQueueMeta();
        let prevPanels: PanelMessageRef[] = [];

        if (meta.source_id && meta.source_id !== sourceId) {
          if (meta.active) {
            prevPanels = parsePanelMessages(meta.panel_messages_json);
            this.freezeQueueIntoJobInternal();
          } else {
            this.sql.exec('DELETE FROM pending_items WHERE source_id != ?', sourceId);
            this.resetQueueMetaSync();
          }
        }

        const insertCursor = this.sql.exec(
          'INSERT OR IGNORE INTO pending_items (source_id, message_id, media_group_id, enqueued_at) VALUES (?, ?, ?, ?)',
          sourceId,
          messageId,
          mediaGroupId,
          now
        );

        if (insertCursor.rowsWritten === 0) {
          return {
            duplicate: true,
            firstMessage: false,
            itemCount: this.countPending(sourceId),
            openedAt: Number(meta.opened_at),
            frozenPrevPanels: prevPanels,
          };
        }

        const freshMeta = this.readQueueMeta();
        const count = this.countPending(sourceId);
        let isFirst = false;
        let currentOpenedAt = Number(freshMeta.opened_at);

        if (!freshMeta.active) {
          isFirst = true;
          currentOpenedAt = now;
          this.sql.exec(
            `UPDATE queue_meta SET
               source_id = ?,
               source_title = ?,
               active = 1,
               opened_at = ?,
               expires_at = ?,
               drift_count = 0,
               max_drifts = ?,
               panel_messages_json = '[]'
             WHERE id = 1`,
            sourceId,
            sourceTitle || 'Source',
            now,
            now + CONFIG.BASE_WINDOW_MS,
            CONFIG.MAX_DRIFTS
          );
        } else {
          const remainingMs = Number(freshMeta.expires_at) - now;
          const hardCeiling = Number(freshMeta.opened_at) + CONFIG.MAX_WINDOW_MS;
          let nextExpires = Number(freshMeta.expires_at);
          let nextDrifts = Number(freshMeta.drift_count);

          if (
            remainingMs < CONFIG.AUTO_DRIFT_THRESHOLD_MS &&
            nextDrifts < Number(freshMeta.max_drifts || CONFIG.MAX_DRIFTS) &&
            nextExpires < hardCeiling
          ) {
            nextDrifts += 1;
            nextExpires = Math.min(hardCeiling, nextExpires + CONFIG.DRIFT_STEP_MS);
          }

          this.sql.exec(
            'UPDATE queue_meta SET source_title = ?, expires_at = ?, drift_count = ? WHERE id = 1',
            sourceTitle || freshMeta.source_title,
            nextExpires,
            nextDrifts
          );
        }

        return {
          duplicate: false,
          firstMessage: isFirst,
          itemCount: count,
          openedAt: currentOpenedAt,
          frozenPrevPanels: prevPanels,
        };
      });

    if (frozenPrevPanels.length > 0) {
      await syncQueuePanelsAcrossAdmins(
        this.env,
        frozenPrevPanels,
        `📦 <b>Previous Queue Queued for Dispatch</b>\n\nA new broadcast source started; this batch is locked in and will dispatch automatically.`,
        null
      );
    }

    if (duplicate) {
      return { duplicate: true, firstMessage: false, itemCount };
    }

    await this.scheduleNextAlarm();

    if (firstMessage) {
      const snapshot = this.buildQueueSnapshot(this.readQueueMeta(), itemCount);
      const panels = await sendInitialQueuePanels(this.env, snapshot);
      const latestMeta = this.readQueueMeta();
      // Guard against saving panel refs onto a newer queue if a source switch raced mid-flight
      if (
        panels.length > 0 &&
        latestMeta.active &&
        latestMeta.source_id === sourceId &&
        Number(latestMeta.opened_at) === openedAt
      ) {
        this.sql.exec(
          'UPDATE queue_meta SET panel_messages_json = ? WHERE id = 1',
          JSON.stringify(panels)
        );
      }
    }

    return { duplicate: false, firstMessage, itemCount };
  }

  async getStatus(): Promise<FullStatusResult> {
    const queue = this.buildQueueSnapshot(this.readQueueMeta());
    const runningJob = this.sql
      .exec<BroadcastJobRow>(
        "SELECT * FROM broadcast_jobs WHERE status = 'RUNNING' ORDER BY id ASC LIMIT 1"
      )
      .toArray()[0];

    const queuedCount = Number(
      this.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM broadcast_jobs WHERE status = 'QUEUED'")
        .one().cnt || 0
    );

    let activeJob: ActiveJobSnapshot | null = null;
    if (runningJob) {
      const retryPending = Number(
        this.sql
          .exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM retry_queue WHERE job_id = ?', runningJob.id)
          .one().cnt || 0
      );
      activeJob = {
        id: Number(runningJob.id),
        sourceTitle: runningJob.source_title,
        totalItems: Number(runningJob.total_items),
        totalSubscribers: Number(runningJob.total_subscribers),
        reachedSubscribers: Number(runningJob.reached_subscribers || 0),
        sentCount: Number(runningJob.sent_count),
        failedCount: Number(runningJob.failed_count),
        blockedCount: Number(runningJob.blocked_count),
        retryPending,
        status: runningJob.status,
        startedAt: Number(runningJob.started_at),
        queuedJobsCount: queuedCount,
        mirrorChatTitle: runningJob.mirror_chat_title || undefined,
        mirrorStatus: (runningJob.mirror_status || 'NONE') as MirrorDeliveryStatus | 'PENDING',
        mirrorSentCount: Number(runningJob.mirror_sent_count || 0),
      };
    } else if (queuedCount > 0) {
      const nextQueued = this.sql
        .exec<BroadcastJobRow>(
          "SELECT * FROM broadcast_jobs WHERE status = 'QUEUED' ORDER BY id ASC LIMIT 1"
        )
        .toArray()[0];
      if (nextQueued) {
        activeJob = {
          id: Number(nextQueued.id),
          sourceTitle: nextQueued.source_title,
          totalItems: Number(nextQueued.total_items),
          totalSubscribers: Number(nextQueued.total_subscribers),
          reachedSubscribers: 0,
          sentCount: 0,
          failedCount: 0,
          blockedCount: 0,
          retryPending: 0,
          status: 'QUEUED',
          startedAt: 0,
          queuedJobsCount: Math.max(0, queuedCount - 1),
        };
      }
    }

    return { queue, activeJob };
  }

  async extendWindowManually(): Promise<
    { ok: true; snapshot: QueueStatusSnapshot } | { ok: false; reason: string }
  > {
    const meta = this.readQueueMeta();
    if (!meta.active || this.countPending(meta.source_id) === 0) {
      return { ok: false, reason: 'Queue is no longer active.' };
    }

    const hardCeiling = Number(meta.opened_at) + CONFIG.MAX_WINDOW_MS;
    const maxDrifts = Number(meta.max_drifts || CONFIG.MAX_DRIFTS);
    if (Number(meta.drift_count) >= maxDrifts || Number(meta.expires_at) >= hardCeiling) {
      return {
        ok: false,
        reason: `Maximum 20-minute window limit reached (${maxDrifts}/${maxDrifts} extensions used).`,
      };
    }

    const nextDrift = Number(meta.drift_count) + 1;
    const nextExpires = Math.min(hardCeiling, Number(meta.expires_at) + CONFIG.DRIFT_STEP_MS);

    this.sql.exec(
      'UPDATE queue_meta SET drift_count = ?, expires_at = ? WHERE id = 1',
      nextDrift,
      nextExpires
    );

    await this.scheduleNextAlarm();
    return { ok: true, snapshot: this.buildQueueSnapshot(this.readQueueMeta()) };
  }

  async dispatchNow(): Promise<{ ok: boolean; jobId?: number; itemCount?: number }> {
    const frozen = this.freezeQueueIntoJobSync();
    if (!frozen) return { ok: false };
    await this.scheduleNextAlarm(100);
    return { ok: true, jobId: frozen.jobId, itemCount: frozen.itemCount };
  }

  async cancelPendingQueue(): Promise<{ panelMessages: PanelMessageRef[]; hadActive: boolean }> {
    const snapshot = this.ctx.storage.transactionSync(() => {
      const snap = this.buildQueueSnapshot(this.readQueueMeta());
      this.sql.exec('DELETE FROM pending_items');
      this.resetQueueMetaSync();
      return snap;
    });
    await this.scheduleNextAlarm();
    return { panelMessages: snapshot.panelMessages, hadActive: snapshot.active };
  }

  async abortRunningJobs(): Promise<{ abortedCount: number }> {
    const abortedCount = this.ctx.storage.transactionSync(() => {
      const cursor = this.sql.exec(
        "UPDATE broadcast_jobs SET status = 'ABORTED', error_reason = 'Cancelled by admin', prefetched_ids_json = '[]' WHERE status IN ('RUNNING', 'QUEUED')"
      );
      this.sql.exec('DELETE FROM retry_queue');
      return Number(cursor.rowsWritten || 0);
    });
    await this.scheduleNextAlarm();
    return { abortedCount };
  }

  override async alarm(): Promise<void> {
    const meta = this.readQueueMeta();
    if (meta.active && meta.expires_at > 0 && Date.now() >= Number(meta.expires_at)) {
      this.freezeQueueIntoJobSync();
    }

    let job = this.sql
      .exec<BroadcastJobRow>(
        "SELECT * FROM broadcast_jobs WHERE status = 'RUNNING' ORDER BY id ASC LIMIT 1"
      )
      .toArray()[0];

    // Only drain pending D1 commits at alarm entry when idle or when multiple coalesced
    // batches have queued up; otherwise let small wave stats coalesce across waves.
    let subrequestsUsed = 0;
    const pendingCommitRows = this.countPendingD1Commits();
    if ((!job && pendingCommitRows > 0) || pendingCommitRows >= 2) {
      subrequestsUsed = await this.flushPendingD1Commits(15);
      if (subrequestsUsed >= 15) {
        await this.scheduleNextAlarm(400);
        return;
      }
    }

    if (!job) {
      const promoted = await this.promoteNextQueuedJob(subrequestsUsed);
      subrequestsUsed = promoted.subrequestsUsed;
      job = promoted.job ?? undefined;
      if (!job) return;
    }

    // Strictly reserve headroom for 1 D1 prefetch query + up to 2 D1 flush batches (< 50 Free Tier cap)
    const remainingHeadroom = CONFIG.MAX_SUBREQUESTS_PER_ALARM - subrequestsUsed - 3;
    const waveBudget = Math.min(CONFIG.MAX_COPY_SUBREQUESTS_PER_WAVE, remainingHeadroom);
    if (waveBudget < 1) {
      await this.scheduleNextAlarm(300);
      return;
    }

    await this.processSingleWave(job, waveBudget, subrequestsUsed);
  }

  private async promoteNextQueuedJob(
    subrequestsUsed: number
  ): Promise<{ job: BroadcastJobRow | null; subrequestsUsed: number }> {
    const queued = this.sql
      .exec<BroadcastJobRow>(
        "SELECT * FROM broadcast_jobs WHERE status = 'QUEUED' ORDER BY id ASC LIMIT 1"
      )
      .toArray()[0];

    if (!queued) {
      await this.scheduleNextAlarm();
      return { job: null, subrequestsUsed };
    }

    const { approvedCount, destination } = await Repository.getBroadcastTargetsSummary(this.env);
    let used = subrequestsUsed + 1;
    const panels = parsePanelMessages(queued.panel_messages_json);

    const parsedDestId =
      destination && destination.chatId !== queued.source_id ? Number(destination.chatId) : 0;
    const hasMirrorDest = Number.isSafeInteger(parsedDestId) && parsedDestId < 0;
    const mirrorActive = hasMirrorDest && Boolean(destination?.isEnabled);
    const mirrorPaused = hasMirrorDest && !destination?.isEnabled;

    if (approvedCount === 0 && !mirrorActive) {
      this.sql.exec("UPDATE broadcast_jobs SET status = 'DONE' WHERE id = ?", queued.id);
      const pausedHint = mirrorPaused
        ? ` (mirror <code>${escapeHtml(destination?.chatTitle)}</code> is paused)`
        : '';
      const abortText = `<b>Broadcast Aborted</b>\n\nThe queue (${queued.total_items} items) was cleared because there are currently 0 approved subscribers and no active mirror destination${pausedHint}.`;
      if (panels.length > 0) {
        await syncQueuePanelsAcrossAdmins(this.env, panels, abortText, null);
        used += panels.length;
      } else {
        const sent = await broadcastToAdmins(this.env, abortText, null, 10);
        used += sent.length;
      }
      await this.scheduleNextAlarm(500);
      return { job: null, subrequestsUsed: used };
    }

    const initialMirrorStatus: MirrorDeliveryStatus | 'PENDING' = mirrorActive
      ? 'PENDING'
      : mirrorPaused
        ? 'PAUSED'
        : 'NONE';

    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `UPDATE broadcast_jobs SET
           status            = 'RUNNING',
           total_subscribers = ?,
           mirror_chat_id    = ?,
           mirror_chat_title = ?,
           mirror_status     = ?,
           started_at        = ?
         WHERE id = ?`,
        approvedCount,
        hasMirrorDest ? String(parsedDestId) : '',
        hasMirrorDest && destination ? destination.chatTitle : '',
        initialMirrorStatus,
        Date.now(),
        queued.id
      );
    });

    logEvent('info', 'broadcast_job_started', {
      jobId: Number(queued.id),
      totalItems: Number(queued.total_items),
      approvedCount,
      mirrorStatus: initialMirrorStatus,
    });

    const mirrorSuffix =
      mirrorActive && destination
        ? ` + mirror (<code>${escapeHtml(destination.chatTitle)}</code>)`
        : mirrorPaused && destination
          ? ` (mirror <code>${escapeHtml(destination.chatTitle)}</code> paused)`
          : '';
    await syncQueuePanelsAcrossAdmins(
      this.env,
      panels,
      `🚀 <b>Broadcast Dispatched</b>\n\nProcessing <code>${queued.total_items}</code> queued item(s) for delivery to <code>${approvedCount}</code> active subscriber(s)${mirrorSuffix}...`,
      null
    );
    used += panels.length;

    const running = this.sql
      .exec<BroadcastJobRow>('SELECT * FROM broadcast_jobs WHERE id = ?', queued.id)
      .one();
    return { job: running, subrequestsUsed: used };
  }

  private async processSingleWave(
    job: BroadcastJobRow,
    waveBudget: number,
    subrequestsUsedBeforeWave: number
  ): Promise<void> {
    const chunks = JSON.parse(job.chunks_json) as number[][];
    if (chunks.length === 0) {
      await this.completeJobOrDefer(job, subrequestsUsedBeforeWave);
      return;
    }

    const {
      mirrorTask,
      mirrorWaitingUntilMs,
      waveTasks,
      retryIdsPulled,
      highestNewCursorId,
      remainingPrefetchedIds,
      d1QueriesMade,
    } = await this.planWaveTasks(job, chunks, waveBudget);

    let totalSubrequestsUsed = subrequestsUsedBeforeWave + d1QueriesMade;

    if (!mirrorTask && waveTasks.length === 0) {
      for (const uid of retryIdsPulled) {
        this.sql.exec('DELETE FROM retry_queue WHERE job_id = ? AND user_id = ?', job.id, uid);
      }
      if (mirrorWaitingUntilMs !== null) {
        const waitMs = Math.max(500, mirrorWaitingUntilMs - Date.now());
        await this.scheduleNextAlarm(waitMs);
        return;
      }
      await this.completeJobOrDefer(job, totalSubrequestsUsed);
      return;
    }

    const exec = await this.executeWavePool(job, chunks, mirrorTask, waveTasks);
    totalSubrequestsUsed += exec.subrequestsMade;

    const lastChunk = chunks[chunks.length - 1]!;
    const lastBroadcastMsgId = lastChunk[lastChunk.length - 1] || 0;

    if (exec.fatalSourceError !== null) {
      await this.handleFatalSourceError(
        job,
        highestNewCursorId,
        lastBroadcastMsgId,
        exec,
        exec.fatalSourceError
      );
      return;
    }

    const currentPacingMps = Number(job.pacing_mps || CONFIG.TARGET_MSGS_PER_SECOND);
    const nextPacingMps =
      waveTasks.length > 0
        ? computeNextPacingMps(currentPacingMps, exec.rateLimitRetryAfterSec !== null)
        : currentPacingMps;

    const { status: latestStatus, shouldFlushD1 } = this.commitWaveStateSync(
      job.id,
      highestNewCursorId,
      remainingPrefetchedIds,
      nextPacingMps,
      lastBroadcastMsgId,
      retryIdsPulled,
      exec
    );

    if (shouldFlushD1 || latestStatus !== 'RUNNING') {
      const flushBudget = Math.max(0, Math.min(2, CONFIG.MAX_SUBREQUESTS_PER_ALARM - totalSubrequestsUsed));
      if (flushBudget > 0) {
        await this.flushPendingD1Commits(flushBudget);
      }
    }

    if (latestStatus !== 'RUNNING') {
      await this.scheduleNextAlarm(500);
      return;
    }

    const totalMsgsSent = exec.waveSent + (exec.mirrorUpdate?.sentDelta || 0);
    if (exec.rateLimitRetryAfterSec !== null) {
      logEvent('warn', 'broadcast_rate_limited', {
        jobId: Number(job.id),
        retryAfterSec: exec.rateLimitRetryAfterSec,
        nextPacingMps,
      });
    }

    const nextDelayMs = computeWaveDelayMs(
      totalMsgsSent,
      exec.rateLimitRetryAfterSec,
      nextPacingMps
    );
    await this.scheduleNextAlarm(nextDelayMs);
  }

  private async planWaveTasks(
    job: BroadcastJobRow,
    chunks: number[][],
    waveBudget: number
  ): Promise<{
    mirrorTask: MirrorWaveTask | null;
    mirrorWaitingUntilMs: number | null;
    waveTasks: WaveTask[];
    retryIdsPulled: number[];
    highestNewCursorId: number;
    remainingPrefetchedIds: number[];
    d1QueriesMade: number;
  }> {
    const now = Date.now();
    let remainingBudget = waveBudget;
    let mirrorTask: MirrorWaveTask | null = null;
    let mirrorWaitingUntilMs: number | null = null;
    const waveTasks: WaveTask[] = [];
    const retryIdsPulled: number[] = [];
    let d1QueriesMade = 0;

    // 1. Schedule isolated Mirror Destination delivery only when its own cooldown is clear
    if (job.mirror_status === 'PENDING' && job.mirror_chat_id && remainingBudget > 0) {
      const mirrorChatId = Number(job.mirror_chat_id);
      const startIdx = Math.max(0, Number(job.mirror_next_chunk_idx || 0));
      const mirrorRetryAfterAt = Number(job.mirror_retry_after_at || 0);
      if (Number.isSafeInteger(mirrorChatId) && mirrorChatId < 0 && startIdx < chunks.length) {
        if (mirrorRetryAfterAt > now) {
          mirrorWaitingUntilMs = mirrorRetryAfterAt;
        } else {
          const takeChunks = Math.min(chunks.length - startIdx, remainingBudget);
          remainingBudget -= takeChunks;
          mirrorTask = {
            chatId: mirrorChatId,
            nextChunkIdx: startIdx,
            endChunkIdx: startIdx + takeChunks,
            attempts: Number(job.mirror_attempts || 0),
          };
        }
      }
    }

    // 2. Pull pending subscriber retries from DO SQLite
    const retryRows = this.sql
      .exec<{ user_id: number; next_chunk_idx: number; attempts: number }>(
        'SELECT user_id, next_chunk_idx, attempts FROM retry_queue WHERE job_id = ? ORDER BY user_id ASC LIMIT 35',
        job.id
      )
      .toArray();

    for (const r of retryRows) {
      if (remainingBudget <= 0) break;
      const startIdx = Math.max(0, Number(r.next_chunk_idx));
      retryIdsPulled.push(Number(r.user_id));

      if (startIdx >= chunks.length) continue;

      const takeChunks = Math.min(chunks.length - startIdx, remainingBudget);
      remainingBudget -= takeChunks;
      waveTasks.push({
        userId: Number(r.user_id),
        nextChunkIdx: startIdx,
        endChunkIdx: startIdx + takeChunks,
        attempts: Number(r.attempts),
      });
    }

    // 3. Consume from 100-ID prefetch buffer (only hitting D1 when buffer needs refill)
    let highestNewCursorId = Number(job.cursor_subscriber_id);
    let prefetchedIds = parseNumberArray(job.prefetched_ids_json);

    if (remainingBudget > 0) {
      const canFitFullBatch = chunks.length <= remainingBudget;
      const adaptiveMaxNewUsers = canFitFullBatch
        ? computeAdaptiveWaveUserCap(Number(job.total_items), remainingBudget, chunks.length)
        : waveTasks.length === 0 && !mirrorTask
          ? 1
          : 0;

      if (adaptiveMaxNewUsers > 0) {
        if (prefetchedIds.length < adaptiveMaxNewUsers) {
          d1QueriesMade += 1;
          const fetchSize = Math.max(adaptiveMaxNewUsers, CONFIG.SUBSCRIBER_PREFETCH_BATCH_SIZE);
          const fetchedIds = await Repository.getApprovedUserIdsAfterCursor(
            this.env,
            highestNewCursorId,
            fetchSize
          );
          for (const uid of fetchedIds) {
            if (uid > highestNewCursorId) highestNewCursorId = uid;
          }
          if (fetchedIds.length > 0) {
            prefetchedIds = [...prefetchedIds, ...fetchedIds];
          }
        }

        let consumedCount = 0;
        const maxToPull = Math.min(adaptiveMaxNewUsers, prefetchedIds.length);
        for (let i = 0; i < maxToPull; i++) {
          const uid = prefetchedIds[i]!;
          const takeChunks = canFitFullBatch ? chunks.length : remainingBudget;
          if (takeChunks <= 0) break;
          remainingBudget -= takeChunks;
          consumedCount += 1;
          waveTasks.push({
            userId: uid,
            nextChunkIdx: 0,
            endChunkIdx: takeChunks,
            attempts: 0,
          });
          if (remainingBudget <= 0) break;
        }
        prefetchedIds = prefetchedIds.slice(consumedCount);
      }
    }

    return {
      mirrorTask,
      mirrorWaitingUntilMs,
      waveTasks,
      retryIdsPulled,
      highestNewCursorId,
      remainingPrefetchedIds: prefetchedIds,
      d1QueriesMade,
    };
  }

  private async executeMirrorTask(
    job: BroadcastJobRow,
    chunks: number[][],
    mirrorTask: MirrorWaveTask,
    result: WaveExecutionResult
  ): Promise<void> {
    let sentDelta = 0;
    let failedDelta = 0;
    let nextChunkIdx = mirrorTask.nextChunkIdx;
    let attempts = mirrorTask.attempts;
    let status: MirrorDeliveryStatus | 'PENDING' = 'PENDING';
    let error = job.mirror_error || '';
    let retryAfterAt = 0;
    let stoppedEarly = false;

    for (let c = mirrorTask.nextChunkIdx; c < mirrorTask.endChunkIdx; c++) {
      if (result.fatalSourceError !== null) {
        nextChunkIdx = c;
        stoppedEarly = true;
        break;
      }

      result.subrequestsMade += 1;
      const outcome = await TelegramAPI.copyMessages(
        this.env,
        mirrorTask.chatId,
        job.source_id,
        chunks[c]!
      );

      if (outcome.kind === 'ok') {
        sentDelta += outcome.copiedCount;
        nextChunkIdx = c + 1;
        continue;
      }

      stoppedEarly = true;
      nextChunkIdx = c;

      if (outcome.kind === 'rate_limited') {
        // Isolate mirror group/channel 429 cooldown so subscriber delivery never stalls
        retryAfterAt = Date.now() + Math.max(2_000, (outcome.retryAfterSec + 1) * 1_000);
        status = 'PENDING';
        logEvent('warn', 'mirror_destination_rate_limited', {
          jobId: Number(job.id),
          chatId: job.mirror_chat_id,
          retryAfterSec: outcome.retryAfterSec,
        });
      } else if (outcome.kind === 'source_fatal') {
        result.fatalSourceError = outcome.description;
        status = 'FAILED';
        error = outcome.description;
      } else if (
        outcome.kind === 'transient' &&
        mirrorTask.attempts + 1 < CONFIG.MAX_RETRY_ATTEMPTS
      ) {
        attempts = mirrorTask.attempts + 1;
        status = 'PENDING';
        error = outcome.description;
      } else {
        failedDelta += countRemainingItems(chunks, c);
        error = outcome.description;
        const totalMirrorSent = Number(job.mirror_sent_count || 0) + sentDelta;
        status = totalMirrorSent > 0 ? 'PARTIAL' : 'FAILED';
        logEvent('warn', 'mirror_destination_delivery_failed', {
          jobId: Number(job.id),
          chatId: job.mirror_chat_id,
          status,
          description: outcome.description,
        });
      }
      break;
    }

    if (!stoppedEarly) {
      if (nextChunkIdx >= chunks.length) {
        const totalMirrorFailed = Number(job.mirror_failed_count || 0) + failedDelta;
        status = totalMirrorFailed > 0 ? 'PARTIAL' : 'DELIVERED';
        if (status === 'DELIVERED') {
          error = '';
        }
      } else {
        // Oversized (>35 chunk) mirror batch continues seamlessly on the next wave
        status = 'PENDING';
      }
    }

    result.mirrorUpdate = {
      sentDelta,
      failedDelta,
      nextChunkIdx,
      attempts,
      status,
      error,
      retryAfterAt,
    };
  }

  private async executeWavePool(
    job: BroadcastJobRow,
    chunks: number[][],
    mirrorTask: MirrorWaveTask | null,
    waveTasks: WaveTask[]
  ): Promise<WaveExecutionResult> {
    const result: WaveExecutionResult = {
      waveSent: 0,
      waveFailed: 0,
      waveReachedSubscribers: 0,
      subrequestsMade: 0,
      rateLimitRetryAfterSec: null,
      fatalSourceError: null,
      deliveryUpdates: [],
      blockedUserIds: [],
      requeueList: [],
      mirrorUpdate: null,
    };

    let taskIndex = 0;
    const runSubscriberWorker = async (): Promise<void> => {
      while (true) {
        const idx = taskIndex++;
        if (idx >= waveTasks.length) return;
        const task = waveTasks[idx]!;

        if (result.rateLimitRetryAfterSec !== null || result.fatalSourceError !== null) {
          result.requeueList.push({
            userId: task.userId,
            nextChunkIdx: task.nextChunkIdx,
            attempts: task.attempts,
          });
          continue;
        }

        let userDelivered = 0;
        let stoppedEarly = false;

        for (let c = task.nextChunkIdx; c < task.endChunkIdx; c++) {
          if (result.rateLimitRetryAfterSec !== null || result.fatalSourceError !== null) {
            result.requeueList.push({
              userId: task.userId,
              nextChunkIdx: c,
              attempts: task.attempts,
            });
            stoppedEarly = true;
            break;
          }

          result.subrequestsMade += 1;
          const outcome = await TelegramAPI.copyMessages(
            this.env,
            task.userId,
            job.source_id,
            chunks[c]!
          );

          if (outcome.kind === 'ok') {
            userDelivered += outcome.copiedCount;
            result.waveSent += outcome.copiedCount;
            continue;
          }

          stoppedEarly = true;

          if (outcome.kind === 'blocked') {
            result.blockedUserIds.push(task.userId);
            result.waveFailed += countRemainingItems(chunks, c);
          } else if (outcome.kind === 'rate_limited') {
            result.rateLimitRetryAfterSec = Math.max(
              result.rateLimitRetryAfterSec ?? 0,
              outcome.retryAfterSec
            );
            result.requeueList.push({
              userId: task.userId,
              nextChunkIdx: c,
              attempts: task.attempts,
            });
          } else if (outcome.kind === 'source_fatal') {
            result.fatalSourceError = outcome.description;
          } else if (
            outcome.kind === 'transient' &&
            task.attempts + 1 < CONFIG.MAX_RETRY_ATTEMPTS
          ) {
            result.requeueList.push({
              userId: task.userId,
              nextChunkIdx: c,
              attempts: task.attempts + 1,
            });
          } else {
            result.waveFailed += countRemainingItems(chunks, c);
          }
          break;
        }

        // Giant-batch wave splitting (>35 chunks): checkpoint remaining chunks without incrementing attempts
        if (!stoppedEarly && task.endChunkIdx < chunks.length) {
          result.requeueList.push({
            userId: task.userId,
            nextChunkIdx: task.endChunkIdx,
            attempts: task.attempts,
          });
        }

        if (userDelivered > 0) {
          if (task.nextChunkIdx === 0) {
            result.waveReachedSubscribers += 1;
          }
          result.deliveryUpdates.push({ userId: task.userId, count: userDelivered });
        }
      }
    };

    const workers: Promise<void>[] = [];
    const subPoolLimit = mirrorTask
      ? Math.max(1, CONFIG.USER_CONCURRENCY - 1)
      : CONFIG.USER_CONCURRENCY;
    const subPoolSize = Math.min(subPoolLimit, waveTasks.length);

    if (mirrorTask) {
      workers.push(this.executeMirrorTask(job, chunks, mirrorTask, result));
    }
    for (let i = 0; i < subPoolSize; i++) {
      workers.push(runSubscriberWorker());
    }

    await Promise.all(workers);
    return result;
  }

  private async handleFatalSourceError(
    job: BroadcastJobRow,
    highestNewCursorId: number,
    lastBroadcastMsgId: number,
    exec: WaveExecutionResult,
    fatalError: string
  ): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `UPDATE broadcast_jobs SET
           status               = 'ABORTED',
           error_reason         = ?,
           cursor_subscriber_id = ?,
           prefetched_ids_json  = '[]',
           reached_subscribers  = reached_subscribers + ?,
           sent_count           = sent_count + ?,
           failed_count         = failed_count + ?,
           blocked_count        = blocked_count + ?
         WHERE id = ?`,
        fatalError,
        highestNewCursorId,
        exec.waveReachedSubscribers,
        exec.waveSent,
        exec.waveFailed,
        exec.blockedUserIds.length,
        job.id
      );
      this.sql.exec('DELETE FROM retry_queue WHERE job_id = ?', job.id);
      if (exec.deliveryUpdates.length > 0 || exec.blockedUserIds.length > 0) {
        this.sql.exec(
          'INSERT INTO pending_d1_commits (deliveries_json, blocked_ids_json, last_broadcast_msg_id, created_at) VALUES (?, ?, ?, ?)',
          JSON.stringify(exec.deliveryUpdates),
          JSON.stringify(exec.blockedUserIds),
          lastBroadcastMsgId,
          Date.now()
        );
      }
    });

    logEvent('error', 'broadcast_source_fatal', { jobId: Number(job.id), error: fatalError });
    await this.flushPendingD1Commits(3).catch(() => {});

    const errMsg =
      `⚠️ <b>Broadcast Aborted — Source Error</b>\n\n` +
      `Telegram rejected copying from the source channel:\n` +
      `<code>${escapeHtml(fatalError)}</code>\n\n` +
      `Check that the source channel allows forwarding/copying and the messages were not deleted.`;
    await broadcastToAdmins(this.env, errMsg, null, 5);
    await this.scheduleNextAlarm(1000);
  }

  /**
   * Atomically commits cursor advancement, prefetch buffer tail, adaptive pacing,
   * exact subscriber reach, isolated mirror progress/cooldown, retry checkpoints,
   * and coalesced D1 delivery stats BEFORE D1 network I/O.
   */
  private commitWaveStateSync(
    jobId: number,
    highestNewCursorId: number,
    remainingPrefetchedIds: number[],
    nextPacingMps: number,
    lastBroadcastMsgId: number,
    retryIdsPulled: number[],
    exec: WaveExecutionResult
  ): { status: string; shouldFlushD1: boolean } {
    return this.ctx.storage.transactionSync(() => {
      const currentRow = this.sql
        .exec<{ status: string }>('SELECT status FROM broadcast_jobs WHERE id = ?', jobId)
        .toArray()[0];
      const status = currentRow?.status || 'ABORTED';

      this.sql.exec(
        `UPDATE broadcast_jobs SET
           cursor_subscriber_id = ?,
           prefetched_ids_json  = ?,
           pacing_mps           = ?,
           reached_subscribers  = reached_subscribers + ?,
           sent_count           = sent_count + ?,
           failed_count         = failed_count + ?,
           blocked_count        = blocked_count + ?
         WHERE id = ?`,
        highestNewCursorId,
        JSON.stringify(remainingPrefetchedIds),
        nextPacingMps,
        exec.waveReachedSubscribers,
        exec.waveSent,
        exec.waveFailed,
        exec.blockedUserIds.length,
        jobId
      );

      if (exec.mirrorUpdate) {
        this.sql.exec(
          `UPDATE broadcast_jobs SET
             mirror_status         = ?,
             mirror_next_chunk_idx = ?,
             mirror_attempts       = ?,
             mirror_sent_count     = mirror_sent_count + ?,
             mirror_failed_count   = mirror_failed_count + ?,
             mirror_error          = ?,
             mirror_retry_after_at = ?
           WHERE id = ?`,
          exec.mirrorUpdate.status,
          exec.mirrorUpdate.nextChunkIdx,
          exec.mirrorUpdate.attempts,
          exec.mirrorUpdate.sentDelta,
          exec.mirrorUpdate.failedDelta,
          exec.mirrorUpdate.error,
          exec.mirrorUpdate.retryAfterAt,
          jobId
        );
      }

      let bufferedStmtCount = 0;
      if (exec.deliveryUpdates.length > 0 || exec.blockedUserIds.length > 0) {
        const latestCommit = this.sql
          .exec<PendingD1CommitRow>(
            'SELECT id, deliveries_json, blocked_ids_json, last_broadcast_msg_id FROM pending_d1_commits ORDER BY id DESC LIMIT 1'
          )
          .toArray()[0];

        let coalesced = false;
        if (latestCommit) {
          const prevDeliveries = JSON.parse(latestCommit.deliveries_json) as Array<{
            userId: number;
            count: number;
          }>;
          const prevBlocked = JSON.parse(latestCommit.blocked_ids_json) as number[];
          const mergedDeliveries = mergeDeliveryUpdates(prevDeliveries, exec.deliveryUpdates);
          const mergedBlocked = Array.from(new Set([...prevBlocked, ...exec.blockedUserIds]));
          const mergedStmtCount = mergedDeliveries.length + mergedBlocked.length * 2;

          if (mergedStmtCount <= CONFIG.MAX_D1_BATCH_STATEMENTS) {
            this.sql.exec(
              'UPDATE pending_d1_commits SET deliveries_json = ?, blocked_ids_json = ?, last_broadcast_msg_id = ? WHERE id = ?',
              JSON.stringify(mergedDeliveries),
              JSON.stringify(mergedBlocked),
              lastBroadcastMsgId,
              latestCommit.id
            );
            bufferedStmtCount = mergedStmtCount;
            coalesced = true;
          }
        }

        if (!coalesced) {
          this.sql.exec(
            'INSERT INTO pending_d1_commits (deliveries_json, blocked_ids_json, last_broadcast_msg_id, created_at) VALUES (?, ?, ?, ?)',
            JSON.stringify(exec.deliveryUpdates),
            JSON.stringify(exec.blockedUserIds),
            lastBroadcastMsgId,
            Date.now()
          );
          bufferedStmtCount = exec.deliveryUpdates.length + exec.blockedUserIds.length * 2;
        }
      }

      if (status === 'RUNNING') {
        for (const pulledUid of retryIdsPulled) {
          this.sql.exec('DELETE FROM retry_queue WHERE job_id = ? AND user_id = ?', jobId, pulledUid);
        }
        for (const rq of exec.requeueList) {
          this.sql.exec(
            'INSERT OR REPLACE INTO retry_queue (job_id, user_id, next_chunk_idx, attempts) VALUES (?, ?, ?, ?)',
            jobId,
            rq.userId,
            rq.nextChunkIdx,
            rq.attempts
          );
        }
      } else {
        this.sql.exec('DELETE FROM retry_queue WHERE job_id = ?', jobId);
      }

      const pendingRows = this.countPendingD1Commits();
      const shouldFlushD1 =
        exec.blockedUserIds.length > 0 ||
        pendingRows >= 2 ||
        bufferedStmtCount >= CONFIG.D1_COMMIT_FLUSH_THRESHOLD;

      return { status, shouldFlushD1 };
    });
  }

  /**
   * Ensures job completion always executes with sufficient Free Tier subrequest headroom.
   */
  private async completeJobOrDefer(
    job: BroadcastJobRow,
    subrequestsUsedSoFar: number
  ): Promise<void> {
    const { ADMIN_IDS } = getCreds(this.env);
    const pendingFlushes = Math.min(10, this.countPendingD1Commits());
    const estimatedNeeded = pendingFlushes + 1 + ADMIN_IDS.length;

    if (
      subrequestsUsedSoFar > 0 &&
      subrequestsUsedSoFar + estimatedNeeded > CONFIG.MAX_SUBREQUESTS_PER_ALARM
    ) {
      await this.scheduleNextAlarm(250);
      return;
    }

    await this.completeJob(job, subrequestsUsedSoFar);
  }

  private async completeJob(job: BroadcastJobRow, subrequestsUsedSoFar: number): Promise<void> {
    const maxFlush = Math.max(1, Math.min(10, CONFIG.MAX_SUBREQUESTS_PER_ALARM - subrequestsUsedSoFar - 2));
    await this.flushPendingD1Commits(maxFlush);

    const freshJob = this.sql
      .exec<BroadcastJobRow>('SELECT * FROM broadcast_jobs WHERE id = ?', job.id)
      .one();
    const elapsed = Math.max(0, Date.now() - Number(freshJob.started_at || Date.now()));

    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE broadcast_jobs SET status = 'DONE', prefetched_ids_json = '[]' WHERE id = ?",
        freshJob.id
      );
      this.sql.exec('DELETE FROM retry_queue WHERE job_id = ?', freshJob.id);
      this.sql.exec(
        `DELETE FROM broadcast_jobs
         WHERE status IN ('DONE', 'ABORTED')
           AND id NOT IN (
             SELECT id FROM broadcast_jobs
             WHERE status IN ('DONE', 'ABORTED')
             ORDER BY id DESC
             LIMIT ?
           )`,
        CONFIG.MAX_RETAINED_DO_JOBS
      );
    });

    const mirrorStatus = (freshJob.mirror_status || 'NONE') as MirrorDeliveryStatus;
    const mirrorSummary =
      freshJob.mirror_chat_id && mirrorStatus !== 'NONE'
        ? {
            chatId: freshJob.mirror_chat_id,
            chatTitle: freshJob.mirror_chat_title || 'Mirror Destination',
            status: mirrorStatus,
            deliveredCount: Number(freshJob.mirror_sent_count || 0),
            failedCount: Number(freshJob.mirror_failed_count || 0),
            error: freshJob.mirror_error || '',
          }
        : null;

    await Repository.logCompletedBroadcast(this.env, {
      sourceId: freshJob.source_id,
      sourceTitle: freshJob.source_title,
      itemCount: Number(freshJob.total_items),
      subscriberCount: Number(freshJob.total_subscribers),
      reachedSubscribers: Number(freshJob.reached_subscribers || 0),
      deliveredCount: Number(freshJob.sent_count),
      failedCount: Number(freshJob.failed_count),
      blockedCount: Number(freshJob.blocked_count),
      elapsed,
      mirror: mirrorSummary,
    });

    logEvent('info', 'broadcast_job_completed', {
      jobId: Number(freshJob.id),
      reachedSubscribers: Number(freshJob.reached_subscribers || 0),
      deliveredCount: Number(freshJob.sent_count),
      failedCount: Number(freshJob.failed_count),
      blockedCount: Number(freshJob.blocked_count),
      mirrorStatus: mirrorSummary?.status || 'NONE',
      mirrorDeliveredCount: mirrorSummary?.deliveredCount || 0,
      elapsedMs: elapsed,
    });

    const summary = buildBroadcastCompletionText({
      totalItems: Number(freshJob.total_items),
      totalSubscribers: Number(freshJob.total_subscribers),
      reachedSubscribers: Number(freshJob.reached_subscribers || 0),
      sentCount: Number(freshJob.sent_count),
      failedCount: Number(freshJob.failed_count),
      blockedCount: Number(freshJob.blocked_count),
      elapsedMs: elapsed,
      mirror: mirrorSummary,
    });

    await broadcastToAdmins(this.env, summary);
    await this.scheduleNextAlarm(500);
  }
}
