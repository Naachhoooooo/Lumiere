// ============================================================================
// LUMIERE V12.1 — ALBUM-AWARE TELEGRAM COPYMESSAGES CHUNKER
// ============================================================================

import { CONFIG } from '../config';

export interface PendingItem {
  messageId: number;
  mediaGroupId: string | null;
}

/**
 * Splits sorted message IDs into chunks of <= 100 strictly increasing IDs
 * without splitting Telegram media albums (shared media_group_id) across
 * separate copyMessages API calls.
 */
export function buildAlbumAwareChunks(
  rawItems: PendingItem[],
  maxChunkSize: number = CONFIG.MAX_MESSAGES_PER_COPY_CALL
): number[][] {
  if (rawItems.length === 0) return [];

  const sorted = [...rawItems].sort((a, b) => a.messageId - b.messageId);
  const deduped: PendingItem[] = [];
  let lastId = -1;
  for (const item of sorted) {
    if (item.messageId > lastId) {
      deduped.push(item);
      lastId = item.messageId;
    }
  }

  const units: number[][] = [];
  let currentGroupKey: string | null = null;
  let currentUnit: number[] = [];

  for (const item of deduped) {
    if (item.mediaGroupId && item.mediaGroupId === currentGroupKey) {
      currentUnit.push(item.messageId);
    } else {
      if (currentUnit.length > 0) units.push(currentUnit);
      currentGroupKey = item.mediaGroupId;
      currentUnit = [item.messageId];
    }
  }
  if (currentUnit.length > 0) units.push(currentUnit);

  const chunks: number[][] = [];
  let currentChunk: number[] = [];

  for (const unit of units) {
    if (unit.length > maxChunkSize) {
      if (currentChunk.length > 0) {
        chunks.push(currentChunk);
        currentChunk = [];
      }
      for (let i = 0; i < unit.length; i += maxChunkSize) {
        chunks.push(unit.slice(i, i + maxChunkSize));
      }
      continue;
    }

    if (currentChunk.length + unit.length > maxChunkSize) {
      if (currentChunk.length > 0) chunks.push(currentChunk);
      currentChunk = [...unit];
    } else {
      currentChunk.push(...unit);
    }
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  return chunks;
}
