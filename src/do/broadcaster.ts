// ============================================================================
// LUMIERE V12.1 — BROADCAST COORDINATOR (SQLite Durable Object + Alarm Engine)
// ============================================================================

import { DurableObject } from 'cloudflare:workers';
import { CONFIG, escapeHtml, logEvent } from '../config';
import type { Env } from '../env';
import { Repository } from '../db/repository';
import { TelegramAPI } from '../telegram/client';
import {
  broadcastToAdmins,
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
  sent_count: number;
  failed_count: number;
  blocked_count: number;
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

interface RetryCheckpoint {
  userId: number;
  nextChunkIdx: number;
  attempts: number;
}

interface WaveExecutionResult {
  waveSent: number;
  waveFailed: number;
  rateLimitRetryAfterSec: number | null;
  fatalSourceError: string | null;
  deliveryUpdates: Array<{ userId: number; count: number }>;
  blockedUserIds: number[];
  requeueList: RetryCheckpoint[];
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

    const hasPendingCommits =
      Number(
        this.sql
          .exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM pending_d1_commits')
          .one().cnt || 0
      ) > 0;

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
   * Flushes buffered D1 wave outcomes stored in DO SQLite.
   * Ensures a transient D1 failure never causes duplicate Telegram deliveries on alarm retry.
   */
  private async flushPendingD1Commits(maxCommits = 20): Promise<number> {
    const rows = this.sql
      .exec<PendingD1CommitRow>(
        'SELECT id, deliveries_json, blocked_ids_json, last_broadcast_msg_id FROM pending_d1_commits ORDER BY id ASC LIMIT ?',
        maxCommits
      )
      .toArray();

    let executed = 0;
    for (const row of rows) {
      const deliveries = JSON.parse(row.deliveries_json) as Array<{ userId: number; count: number }>;
      const blockedIds = JSON.parse(row.blocked_ids_json) as number[];
      await Repository.commitWaveOutcomes(
        this.env,
        deliveries,
        blockedIds,
        Number(row.last_broadcast_msg_id)
      );
      this.sql.exec('DELETE FROM pending_d1_commits WHERE id = ?', row.id);
      executed += 1;
    }
    return executed;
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

    const { duplicate, firstMessage, itemCount, frozenPrevPanels } = this.ctx.storage.transactionSync(() => {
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
          frozenPrevPanels: prevPanels,
        };
      }

      const freshMeta = this.readQueueMeta();
      const count = this.countPending(sourceId);
      let isFirst = false;

      if (!freshMeta.active) {
        isFirst = true;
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
      if (panels.length > 0 && this.readQueueMeta().active) {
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
        sentCount: Number(runningJob.sent_count),
        failedCount: Number(runningJob.failed_count),
        blockedCount: Number(runningJob.blocked_count),
        retryPending,
        status: runningJob.status,
        startedAt: Number(runningJob.started_at),
        queuedJobsCount: queuedCount,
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
        "UPDATE broadcast_jobs SET status = 'ABORTED', error_reason = 'Cancelled by admin' WHERE status IN ('RUNNING', 'QUEUED')"
      );
      this.sql.exec('DELETE FROM retry_queue');
      return Number(cursor.rowsWritten || 0);
    });
    await this.scheduleNextAlarm();
    return { abortedCount };
  }

  override async alarm(): Promise<void> {
    let subrequestsUsed = await this.flushPendingD1Commits(20);
    if (subrequestsUsed >= 20) {
      await this.scheduleNextAlarm(500);
      return;
    }

    const meta = this.readQueueMeta();
    if (meta.active && meta.expires_at > 0 && Date.now() >= Number(meta.expires_at)) {
      this.freezeQueueIntoJobSync();
    }

    let job = this.sql
      .exec<BroadcastJobRow>(
        "SELECT * FROM broadcast_jobs WHERE status = 'RUNNING' ORDER BY id ASC LIMIT 1"
      )
      .toArray()[0];

    if (!job) {
      const promoted = await this.promoteNextQueuedJob(subrequestsUsed);
      subrequestsUsed = promoted.subrequestsUsed;
      job = promoted.job ?? undefined;
      if (!job) return;
    }

    // Reserve headroom for 1 D1 cursor query + 1 D1 batch commit (< 50 Free Tier subrequest cap)
    const waveBudget = Math.min(CONFIG.MAX_COPY_SUBREQUESTS_PER_WAVE, 45 - subrequestsUsed);
    if (waveBudget < 1) {
      await this.scheduleNextAlarm(500);
      return;
    }

    await this.processSingleWave(job, waveBudget);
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
    const destChatId = Number.isSafeInteger(parsedDestId) && parsedDestId < 0 ? parsedDestId : null;

    if (approvedCount === 0 && destChatId === null) {
      this.sql.exec("UPDATE broadcast_jobs SET status = 'DONE' WHERE id = ?", queued.id);
      const abortText = `<b>Broadcast Aborted</b>\n\nThe queue (${queued.total_items} items) was cleared because there are currently 0 approved subscribers and no sharing destination.`;
      if (panels.length > 0) {
        await syncQueuePanelsAcrossAdmins(this.env, panels, abortText, null);
      } else {
        await broadcastToAdmins(this.env, abortText, null, 10);
      }
      await this.scheduleNextAlarm(500);
      return { job: null, subrequestsUsed: used };
    }

    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE broadcast_jobs SET status = 'RUNNING', total_subscribers = ?, started_at = ? WHERE id = ?",
        approvedCount,
        Date.now(),
        queued.id
      );
      if (destChatId !== null) {
        this.sql.exec(
          'INSERT OR IGNORE INTO retry_queue (job_id, user_id, next_chunk_idx, attempts) VALUES (?, ?, 0, 0)',
          queued.id,
          destChatId
        );
      }
    });

    logEvent('info', 'broadcast_job_started', {
      jobId: Number(queued.id),
      totalItems: Number(queued.total_items),
      approvedCount,
      hasSharingDestination: destChatId !== null,
    });

    const destSuffix =
      destChatId !== null && destination ? ` + sharing destination (<code>${escapeHtml(destination.chatTitle)}</code>)` : '';
    await syncQueuePanelsAcrossAdmins(
      this.env,
      panels,
      `🚀 <b>Broadcast Dispatched</b>\n\nProcessing <code>${queued.total_items}</code> queued item(s) for delivery to <code>${approvedCount}</code> active subscriber(s)${destSuffix}...`,
      null
    );
    used += panels.length;

    const running = this.sql
      .exec<BroadcastJobRow>('SELECT * FROM broadcast_jobs WHERE id = ?', queued.id)
      .one();
    return { job: running, subrequestsUsed: used };
  }

  private async processSingleWave(job: BroadcastJobRow, waveBudget: number): Promise<void> {
    const chunks = JSON.parse(job.chunks_json) as number[][];
    if (chunks.length === 0) {
      await this.completeJob(job);
      return;
    }

    const { waveTasks, retryIdsPulled, highestNewCursorId } = await this.planWaveTasks(
      job,
      chunks,
      waveBudget
    );

    if (waveTasks.length === 0) {
      for (const uid of retryIdsPulled) {
        this.sql.exec('DELETE FROM retry_queue WHERE job_id = ? AND user_id = ?', job.id, uid);
      }
      await this.completeJob(job);
      return;
    }

    const exec = await this.executeWavePool(job, chunks, waveTasks);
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

    const latestStatus = this.commitWaveStateSync(
      job.id,
      highestNewCursorId,
      lastBroadcastMsgId,
      retryIdsPulled,
      exec
    );

    await this.flushPendingD1Commits(5);

    if (latestStatus !== 'RUNNING') {
      await this.scheduleNextAlarm(500);
      return;
    }

    let nextDelayMs: number;
    if (exec.rateLimitRetryAfterSec !== null) {
      logEvent('warn', 'broadcast_rate_limited', {
        jobId: Number(job.id),
        retryAfterSec: exec.rateLimitRetryAfterSec,
      });
      nextDelayMs = Math.max(2000, (exec.rateLimitRetryAfterSec + 1) * 1000);
    } else {
      const pacedMs = Math.ceil(Math.max(1, exec.waveSent) / CONFIG.TARGET_MSGS_PER_SECOND) * 1000;
      nextDelayMs = Math.min(CONFIG.MAX_WAVE_DELAY_MS, Math.max(CONFIG.MIN_WAVE_DELAY_MS, pacedMs));
    }

    await this.scheduleNextAlarm(nextDelayMs);
  }

  private async planWaveTasks(
    job: BroadcastJobRow,
    chunks: number[][],
    waveBudget: number
  ): Promise<{ waveTasks: WaveTask[]; retryIdsPulled: number[]; highestNewCursorId: number }> {
    let remainingBudget = waveBudget;
    const waveTasks: WaveTask[] = [];
    const retryIdsPulled: number[] = [];

    const retryRows = this.sql
      .exec<{ user_id: number; next_chunk_idx: number; attempts: number }>(
        'SELECT user_id, next_chunk_idx, attempts FROM retry_queue WHERE job_id = ? ORDER BY user_id ASC LIMIT 40',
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

    let highestNewCursorId = Number(job.cursor_subscriber_id);
    if (remainingBudget > 0) {
      const canFitFullBatch = chunks.length <= remainingBudget;
      const maxNewUsers = canFitFullBatch
        ? Math.floor(remainingBudget / chunks.length)
        : waveTasks.length === 0
          ? 1
          : 0;

      if (maxNewUsers > 0) {
        const newSubIds = await Repository.getApprovedUserIdsAfterCursor(
          this.env,
          Number(job.cursor_subscriber_id),
          maxNewUsers
        );
        for (const uid of newSubIds) {
          if (uid > highestNewCursorId) highestNewCursorId = uid;
          const takeChunks = canFitFullBatch ? chunks.length : remainingBudget;
          remainingBudget -= takeChunks;
          waveTasks.push({
            userId: uid,
            nextChunkIdx: 0,
            endChunkIdx: takeChunks,
            attempts: 0,
          });
          if (remainingBudget <= 0) break;
        }
      }
    }

    return { waveTasks, retryIdsPulled, highestNewCursorId };
  }

  private async executeWavePool(
    job: BroadcastJobRow,
    chunks: number[][],
    waveTasks: WaveTask[]
  ): Promise<WaveExecutionResult> {
    const result: WaveExecutionResult = {
      waveSent: 0,
      waveFailed: 0,
      rateLimitRetryAfterSec: null,
      fatalSourceError: null,
      deliveryUpdates: [],
      blockedUserIds: [],
      requeueList: [],
    };

    let taskIndex = 0;
    const runWorker = async (): Promise<void> => {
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
            if (task.userId > 0) {
              result.blockedUserIds.push(task.userId);
            } else {
              logEvent('warn', 'sharing_destination_unreachable', {
                chatId: task.userId,
                description: outcome.description,
              });
            }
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

        // Giant-batch wave splitting (>40 chunks): checkpoint remaining chunks without incrementing attempts
        if (!stoppedEarly && task.endChunkIdx < chunks.length) {
          result.requeueList.push({
            userId: task.userId,
            nextChunkIdx: task.endChunkIdx,
            attempts: task.attempts,
          });
        }

        if (userDelivered > 0 && task.userId > 0) {
          result.deliveryUpdates.push({ userId: task.userId, count: userDelivered });
        }
      }
    };

    const poolSize = Math.min(CONFIG.USER_CONCURRENCY, waveTasks.length);
    await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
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
        "UPDATE broadcast_jobs SET status = 'ABORTED', error_reason = ?, cursor_subscriber_id = ?, sent_count = sent_count + ?, failed_count = failed_count + ?, blocked_count = blocked_count + ? WHERE id = ?",
        fatalError,
        highestNewCursorId,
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
    await this.flushPendingD1Commits(5).catch(() => {});

    const errMsg =
      `⚠️ <b>Broadcast Aborted — Source Error</b>\n\n` +
      `Telegram rejected copying from the source channel:\n` +
      `<code>${escapeHtml(fatalError)}</code>\n\n` +
      `Check that the source channel allows forwarding/copying and the messages were not deleted.`;
    await broadcastToAdmins(this.env, errMsg, null, 5);
    await this.scheduleNextAlarm(1000);
  }

  /**
   * Atomically commits cursor advancement, retry checkpoints, and pending D1 stats
   * BEFORE D1 network I/O so alarm retries never cause duplicate Telegram deliveries.
   */
  private commitWaveStateSync(
    jobId: number,
    highestNewCursorId: number,
    lastBroadcastMsgId: number,
    retryIdsPulled: number[],
    exec: WaveExecutionResult
  ): string {
    return this.ctx.storage.transactionSync(() => {
      const currentRow = this.sql
        .exec<{ status: string }>('SELECT status FROM broadcast_jobs WHERE id = ?', jobId)
        .toArray()[0];
      const status = currentRow?.status || 'ABORTED';

      this.sql.exec(
        `UPDATE broadcast_jobs SET
           cursor_subscriber_id = ?,
           sent_count           = sent_count + ?,
           failed_count         = failed_count + ?,
           blocked_count        = blocked_count + ?
         WHERE id = ?`,
        highestNewCursorId,
        exec.waveSent,
        exec.waveFailed,
        exec.blockedUserIds.length,
        jobId
      );

      if (exec.deliveryUpdates.length > 0 || exec.blockedUserIds.length > 0) {
        this.sql.exec(
          'INSERT INTO pending_d1_commits (deliveries_json, blocked_ids_json, last_broadcast_msg_id, created_at) VALUES (?, ?, ?, ?)',
          JSON.stringify(exec.deliveryUpdates),
          JSON.stringify(exec.blockedUserIds),
          lastBroadcastMsgId,
          Date.now()
        );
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

      return status;
    });
  }

  private async completeJob(job: BroadcastJobRow): Promise<void> {
    await this.flushPendingD1Commits(10);

    const freshJob = this.sql
      .exec<BroadcastJobRow>('SELECT * FROM broadcast_jobs WHERE id = ?', job.id)
      .one();
    const elapsed = Math.max(0, Date.now() - Number(freshJob.started_at || Date.now()));

    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE broadcast_jobs SET status = 'DONE' WHERE id = ?", freshJob.id);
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

    await Repository.logCompletedBroadcast(this.env, {
      sourceId: freshJob.source_id,
      sourceTitle: freshJob.source_title,
      itemCount: Number(freshJob.total_items),
      subscriberCount: Number(freshJob.total_subscribers),
      deliveredCount: Number(freshJob.sent_count),
      failedCount: Number(freshJob.failed_count),
      blockedCount: Number(freshJob.blocked_count),
      elapsed,
    });

    logEvent('info', 'broadcast_job_completed', {
      jobId: Number(freshJob.id),
      deliveredCount: Number(freshJob.sent_count),
      failedCount: Number(freshJob.failed_count),
      blockedCount: Number(freshJob.blocked_count),
      elapsedMs: elapsed,
    });

    const elapsedDisplay = (elapsed / 1000).toFixed(1);
    const reached = Math.max(0, Number(freshJob.total_subscribers) - Number(freshJob.blocked_count));
    const summary =
      `✅ <b>Broadcast Complete</b>\n\n` +
      `• 📦 <b>Items Processed:</b> <code>${freshJob.total_items} / ${freshJob.total_items}</code>\n` +
      `• 👥 <b>Subscribers Reached:</b> <code>${reached}</code>\n` +
      `• 📬 <b>Total Deliveries:</b> <code>${freshJob.sent_count}</code>\n` +
      `• ⚠️ <b>Failed / Blocked:</b> <code>${freshJob.failed_count}</code> (${freshJob.blocked_count} blocked)\n` +
      `• ⏱ <b>Elapsed Time:</b> <code>${elapsedDisplay}s</code>`;

    await broadcastToAdmins(this.env, summary);
    await this.scheduleNextAlarm(500);
  }
}
