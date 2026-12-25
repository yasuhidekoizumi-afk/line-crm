import { extractFlexAltText } from '../utils/flex-alt-text.js';
import {
  getBroadcastById,
  getBroadcasts,
  updateBroadcastStatus,
  getFriendsByTag,
  getSegmentLineUserIds,
  getLineAccountById,
  jstNow,
} from '@line-crm/db';
import type { Broadcast } from '@line-crm/db';
import type { LineClient } from '@line-crm/line-sdk';
import { LineClient as LineClientImpl } from '@line-crm/line-sdk';
import type { Message } from '@line-crm/line-sdk';
import { calculateStaggerDelay, sleep, addMessageVariation } from './stealth.js';
import { assertLineBroadcastAllowed } from './delivery-safety.js';
import { recordBroadcastHoldouts } from './broadcast-holdout.js';
import { splitHoldout } from '../utils/broadcast-holdout.js';
import { insertMessageLogsChunked, type MessageLogRow } from './message-log.js';

const MULTICAST_BATCH_SIZE = 500;
/**
 * 個別指定配信で friend id を引くときの IN 句チャンク。
 * 1,680人規模の targetFriendIds を1本の IN (...) にバインドすると
 * D1 のバインド変数上限（約100件）でクエリごと落ちるため、必ず分割して引く。
 * 実測: 200件バインドで `D1_ERROR: too many SQL variables` になる。
 */
const INDIVIDUAL_LOOKUP_CHUNK = 90;

/** LINEの制約（半角英数/アンダースコア、30文字以内）に収めた配信固有ユニット名。 */
export function buildBroadcastAggregationUnit(broadcastId: string): string {
  const normalized = broadcastId.replace(/[^a-zA-Z0-9]/g, '');
  return `br_${normalized.slice(0, 27)}`;
}

interface BroadcastDedupeContext {
  date: string;
  sentLineUserIds: Set<string>;
}

export function isSendableLineUserId(lineUserId: string | null | undefined): lineUserId is string {
  return /^U[0-9a-f]{32}$/i.test(lineUserId?.trim() ?? '');
}

function normalizeSendableLineUserId(lineUserId: string): string {
  return lineUserId.trim();
}

function uniqueBySendableLineUserId<T extends { line_user_id: string }>(
  items: T[],
  dedupeContext?: BroadcastDedupeContext,
): T[] {
  const seen = new Set<string>();
  const uniqueItems: T[] = [];

  for (const item of items) {
    const lineUserId = normalizeSendableLineUserId(item.line_user_id);
    if (dedupeContext?.sentLineUserIds.has(lineUserId)) continue;
    if (seen.has(lineUserId)) continue;
    seen.add(lineUserId);
    uniqueItems.push({ ...item, line_user_id: lineUserId });
  }

  return uniqueItems;
}

/**
 * 全員配信の宛先数（送信時点のフォロー中friend数）。
 * LINE全員配信APIは件数を返さないため、記録用の推定値として使う。
 */
async function countFollowingFriendsForBroadcast(
  db: D1Database,
  lineAccountId: string | null,
): Promise<number> {
  const base = `SELECT COUNT(*) AS count FROM friends
     WHERE is_following = 1
       AND line_user_id LIKE 'U%'
       AND length(line_user_id) = 33`;
  const stmt = db.prepare(lineAccountId ? `${base} AND line_account_id = ?` : base);
  const row = await (lineAccountId ? stmt.bind(lineAccountId) : stmt)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

function uniqueSendableLineUserIds(lineUserIds: string[], dedupeContext?: BroadcastDedupeContext): string[] {
  const seen = new Set<string>();
  const uniqueIds: string[] = [];

  for (const rawLineUserId of lineUserIds) {
    const lineUserId = normalizeSendableLineUserId(rawLineUserId);
    if (dedupeContext?.sentLineUserIds.has(lineUserId)) continue;
    if (seen.has(lineUserId)) continue;
    seen.add(lineUserId);
    uniqueIds.push(lineUserId);
  }

  return uniqueIds;
}

function getBroadcastDedupeDate(broadcast: Pick<Broadcast, 'scheduled_at'>): string {
  return (broadcast.scheduled_at ?? jstNow()).slice(0, 10);
}

async function ensureBroadcastRecipientSendsTable(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS broadcast_recipient_sends (
        id TEXT PRIMARY KEY,
        broadcast_id TEXT NOT NULL,
        line_user_id TEXT NOT NULL,
        line_account_id TEXT,
        sent_date TEXT NOT NULL,
        sent_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
        UNIQUE (broadcast_id, line_user_id)
      )`,
    )
    .run();

  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_broadcast_recipient_sends_date_account_user
       ON broadcast_recipient_sends (sent_date, line_account_id, line_user_id)`,
    )
    .run();
}

async function getSentLineUserIdsForDate(
  db: D1Database,
  date: string,
  lineAccountId: string | null,
): Promise<Set<string>> {
  await ensureBroadcastRecipientSendsTable(db);

  const result = await db
    .prepare(
      `SELECT DISTINCT line_user_id
       FROM broadcast_recipient_sends
       WHERE sent_date = ?
         AND COALESCE(line_account_id, '') = COALESCE(?, '')`,
    )
    .bind(date, lineAccountId)
    .all<{ line_user_id: string }>();

  return new Set(result.results.map((r) => r.line_user_id));
}

async function recordBroadcastRecipientSends(
  db: D1Database,
  broadcast: Pick<Broadcast, 'id' | 'line_account_id'>,
  date: string,
  lineUserIds: string[],
  sentAt: string,
): Promise<void> {
  if (lineUserIds.length === 0) return;

  await ensureBroadcastRecipientSendsTable(db);
  await db.batch(
    lineUserIds.map((lineUserId) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO broadcast_recipient_sends
             (id, broadcast_id, line_user_id, line_account_id, sent_date, sent_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(`${broadcast.id}:${lineUserId}`, broadcast.id, lineUserId, broadcast.line_account_id, date, sentAt),
    ),
  );
}

async function recordFriendMessageLogs(
  db: D1Database,
  broadcast: Pick<Broadcast, 'id' | 'message_type' | 'message_content'>,
  friends: Array<{ id: string }>,
  createdAt: string,
): Promise<void> {
  if (friends.length === 0) return;

  // 500人×6項目を1回の batch で書くと D1 の上限を超えて全滅するため、内部で分割する。
  // 本文は全員同一なので行ごとに複製せず、broadcast_id から表示時に引く（content は空で保存）。
  const result = await insertMessageLogsChunked(
    db,
    friends.map((friend) => ({
      friendId: friend.id,
      broadcastId: broadcast.id,
      messageType: broadcast.message_type,
      content: '',
      createdAt,
    })),
  );
  warnIfMessageLogsFailed('broadcast', broadcast.id, result);
}

async function recordSegmentMessageLogs(
  db: D1Database,
  broadcast: Pick<Broadcast, 'id' | 'message_type' | 'message_content'>,
  lineUserIds: string[],
  createdAt: string,
): Promise<void> {
  if (lineUserIds.length === 0) return;

  // セグメント配信は line_user_id しか持たないため、friend_id を引いてから記録する。
  // （従来は friend_id='' で書いており、個別チャット履歴に紐付かなかった）
  const friendIdByLineUserId = await resolveFriendIdsByLineUserIds(db, lineUserIds);
  const rows: MessageLogRow[] = [];
  for (const lineUserId of lineUserIds) {
    const friendId = friendIdByLineUserId.get(lineUserId);
    if (!friendId) continue;
    rows.push({
      friendId,
      broadcastId: broadcast.id,
      messageType: broadcast.message_type,
      // 本文は配信本体(broadcasts)から表示時に引く（行ごとの複製でD1の上限を超えないため）
      content: '',
      createdAt,
    });
  }

  const unresolved = lineUserIds.length - rows.length;
  if (unresolved > 0) {
    console.warn(`[broadcast] ${unresolved} recipients have no friends row; messages_log skipped for them (broadcast=${broadcast.id})`);
  }

  const result = await insertMessageLogsChunked(db, rows);
  warnIfMessageLogsFailed('segment-broadcast', broadcast.id, result);
}

/** line_user_id → friends.id を小さな塊で引く（D1のバインド上限対策） */
async function resolveFriendIdsByLineUserIds(
  db: D1Database,
  lineUserIds: string[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const CHUNK = 50;
  for (let i = 0; i < lineUserIds.length; i += CHUNK) {
    const chunk = lineUserIds.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    try {
      const result = await db
        .prepare(`SELECT id, line_user_id FROM friends WHERE line_user_id IN (${placeholders})`)
        .bind(...chunk)
        .all<{ id: string; line_user_id: string }>();
      for (const row of result.results ?? []) map.set(row.line_user_id, row.id);
    } catch (error) {
      console.warn('[broadcast] friend lookup for messages_log failed:', error);
    }
  }
  return map;
}

/**
 * 対照群（holdout）を外し、外した人を送信前に記録する。
 *
 * 記録に失敗したら外すのをやめる（誰を外したか説明できない配信を作らない）。
 * 記録が一部だけ入った場合は、その配信の記録を消してから全員に送る。
 * 配信を止めるより「送って記録が無い」ほうが事故として軽いため、ここでは throw しない。
 */
async function applyBroadcastHoldout<T>(
  db: D1Database,
  broadcastId: string,
  holdoutPct: number,
  targets: T[],
  key: (item: T) => string,
  lineUserId: (item: T) => string,
): Promise<{ recipients: T[]; holdoutCount: number; appliedPct: number }> {
  if (holdoutPct <= 0 || targets.length === 0) {
    return { recipients: targets, holdoutCount: 0, appliedPct: 0 };
  }
  const split = splitHoldout(targets, { broadcastId, pct: holdoutPct, key });
  if (split.held.length === 0) {
    return { recipients: targets, holdoutCount: 0, appliedPct: 0 };
  }

  const record = await recordBroadcastHoldouts(
    db,
    broadcastId,
    split.held.map((item) => ({
      friendId: key(item),
      lineUserId: lineUserId(item),
      bucket: split.bucketByKey.get(key(item)) ?? -1,
    })),
  );

  if (record.failed > 0 || record.inserted === 0) {
    console.error(
      `[holdout] 記録に失敗したため対照群を中止 (broadcast=${broadcastId} failed=${record.failed} ${record.firstError ?? ''})`,
    );
    try {
      await db.prepare('DELETE FROM broadcast_holdouts WHERE broadcast_id = ?').bind(broadcastId).run();
    } catch (error) {
      console.warn('[holdout] rollback failed:', error);
    }
    return { recipients: targets, holdoutCount: 0, appliedPct: 0 };
  }

  return { recipients: split.send, holdoutCount: split.held.length, appliedPct: split.appliedPct };
}

/** 控えの書き込み失敗を、配信IDと件数付きで必ず残す（黙って捨てない） */
function warnIfMessageLogsFailed(
  kind: string,
  broadcastId: string,
  result: { inserted: number; failed: number; failedChunks: number; firstError: string | null },
): void {
  if (result.failed === 0) return;
  console.error(
    `[broadcast] messages_log insert incomplete (${kind}=${broadcastId}): ` +
      `inserted=${result.inserted} failed=${result.failed} chunks=${result.failedChunks} firstError=${result.firstError ?? 'unknown'}`,
  );
}

async function claimBroadcastForSending(db: D1Database, broadcastId: string): Promise<Broadcast> {
  const existing = await getBroadcastById(db, broadcastId);
  if (!existing) {
    throw new Error(`Broadcast ${broadcastId} not found`);
  }
  if (existing.status === 'sending') {
    throw new Error(`Broadcast ${broadcastId} is already sending`);
  }
  if (existing.status === 'sent') {
    throw new Error(`Broadcast ${broadcastId} has already been sent`);
  }

  // 複数のcron/手動実行が同じ予約配信を同時に拾っても、1つだけが送信権を取れるようにする。
  const result = await db
    .prepare(`UPDATE broadcasts SET status = 'sending' WHERE id = ? AND status IN ('draft', 'scheduled')`)
    .bind(broadcastId)
    .run();
  const changes = result.meta?.changes ?? 0;
  if (changes !== 1) {
    throw new Error(`Broadcast ${broadcastId} was claimed by another process`);
  }

  const claimed = await getBroadcastById(db, broadcastId);
  if (!claimed) {
    throw new Error(`Broadcast ${broadcastId} not found after claim`);
  }
  return claimed;
}

export async function resolveBroadcastLineClient(
  db: D1Database,
  defaultAccessToken: string,
  broadcast: Pick<Broadcast, 'id' | 'line_account_id'>,
): Promise<LineClient> {
  if (!broadcast.line_account_id) {
    if (!defaultAccessToken) throw new Error("Default LINE account token not configured");
    return new LineClientImpl(defaultAccessToken);
  }

  const account = await getLineAccountById(db, broadcast.line_account_id);
  if (!account?.is_active || !account.channel_access_token) {
    throw new Error(`Broadcast ${broadcast.id}: LINE account inactive or token unavailable`);
  }

  return new LineClientImpl(account.channel_access_token);
}

export async function processBroadcastSend(
  db: D1Database,
  lineClient: LineClient,
  broadcastId: string,
  workerUrl?: string,
  dedupeContext?: BroadcastDedupeContext,
): Promise<Broadcast> {
  const current = await getBroadcastById(db, broadcastId);
  if (!current) {
    throw new Error(`Broadcast ${broadcastId} not found`);
  }
  await assertLineBroadcastAllowed(db, current.line_account_id);
  const broadcast = await claimBroadcastForSending(db, broadcastId);
  const dedupeDate = getBroadcastDedupeDate(broadcast);
  const isTestBroadcast = Boolean((broadcast as unknown as { is_test?: number | null }).is_test);
  const activeDedupeContext = isTestBroadcast
    ? undefined
    : dedupeContext ?? {
        date: dedupeDate,
        sentLineUserIds: await getSentLineUserIdsForDate(db, dedupeDate, broadcast.line_account_id),
      };

  // Auto-wrap URLs with tracking links (text with URLs → Flex with button)
  let finalType: string = broadcast.message_type;
  let finalContent = broadcast.message_content;
  if (finalType !== 'multi' && parseMultiMessageContent(finalContent)) {
    finalType = 'multi';
  }
  if (workerUrl) {
    const { autoTrackContent } = await import('./auto-track.js');
    const tracked = await autoTrackContent(db, finalType, finalContent, workerUrl, broadcastId);
    finalType = tracked.messageType;
    finalContent = tracked.content;
  }
  const altText = (broadcast as unknown as Record<string, unknown>).alt_text as string | undefined;
  // messages: 配列。'multi' なら複数、それ以外は1要素（後方互換）。
  const messages = buildMessages(finalType, finalContent, altText || undefined);
  let totalCount = 0;
  let successCount = 0;
  let failedCount = 0;
  let dedupeSkippedCount = 0;
  // 対照群（holdout）。0 なら従来どおり全員配信。
  const broadcastHoldoutPct =
    (broadcast as unknown as { holdout_pct?: number | null }).holdout_pct ?? 0;
  let holdoutCount = 0;
  let holdoutAppliedPct = 0;
  const errorMessages: string[] = [];
  const aggregationUnit = broadcast.target_type === 'all'
    ? null
    : buildBroadcastAggregationUnit(broadcast.id);

  if (aggregationUnit) {
    await db
      .prepare('UPDATE broadcasts SET line_aggregation_unit = ? WHERE id = ?')
      .bind(aggregationUnit, broadcast.id)
      .run();
  }

  try {
    if (broadcast.target_type === 'all') {
      // LINEの全員配信APIは宛先数を返さない。送信直前の友だち数で件数を埋めないと
      // 画面が「成功0 / 0件」になり、実際には届いている配信を未達と誤読する。
      // 値はあくまで推定（LINE側の実配信数はブロック・退会の反映分だけ少ない）。
      totalCount = await countFollowingFriendsForBroadcast(db, broadcast.line_account_id);
      // Use LINE broadcast API (sends to all followers)
      const requestId = await lineClient.broadcast(messages);
      if (requestId) {
        await db
          .prepare('UPDATE broadcasts SET line_request_id = ? WHERE id = ?')
          .bind(requestId, broadcast.id)
          .run();
      }
      // 全員配信はLINE側の一括配信なので、個別の送信控え（messages_log）は作らない。
      // success_count は「届いた数」を証明できないため0のままにし、画面は total_count を推定値として使う。
      successCount = 0;
    } else if (broadcast.target_type === 'tag') {
      if (!broadcast.target_tag_id) {
        throw new Error('target_tag_id is required for tag-targeted broadcasts');
      }

      const friends = await getFriendsByTag(db, broadcast.target_tag_id);
      // line_user_id が NULL/空の行が1件でも混じると LINE API がバッチ全体(最大500人)を
      // 400 で弾いて全滅するため、フォロー中かつ有効なIDのみに絞る。
      const rawFollowingFriends = friends.filter(
        (f) =>
          f.is_following &&
          isSendableLineUserId(f.line_user_id) &&
          (!broadcast.line_account_id ||
            (f as unknown as { line_account_id?: string | null }).line_account_id === broadcast.line_account_id),
      );
      let followingFriends = uniqueBySendableLineUserId(rawFollowingFriends, activeDedupeContext);
      if (followingFriends.length !== rawFollowingFriends.length) {
        dedupeSkippedCount += rawFollowingFriends.length - followingFriends.length;
        console.warn(
          `Broadcast ${broadcastId} skipped ${rawFollowingFriends.length - followingFriends.length} duplicate line_user_id recipients`,
        );
      }
      const tagHoldout = await applyBroadcastHoldout(
        db,
        broadcast.id,
        broadcastHoldoutPct,
        followingFriends,
        (f) => f.id,
        (f) => f.line_user_id,
      );
      followingFriends = tagHoldout.recipients;
      holdoutCount = tagHoldout.holdoutCount;
      holdoutAppliedPct = tagHoldout.appliedPct;
      totalCount = followingFriends.length;

      // Send in batches with stealth delays to mimic human patterns
      const now = jstNow();
      const totalBatches = Math.ceil(followingFriends.length / MULTICAST_BATCH_SIZE);
      for (let i = 0; i < followingFriends.length; i += MULTICAST_BATCH_SIZE) {
        const batchIndex = Math.floor(i / MULTICAST_BATCH_SIZE);
        const batch = followingFriends.slice(i, i + MULTICAST_BATCH_SIZE);
        const lineUserIds = batch.map((f) => normalizeSendableLineUserId(f.line_user_id));

        // Stealth: add staggered delay between batches
        if (batchIndex > 0) {
          const delay = calculateStaggerDelay(followingFriends.length, batchIndex);
          await sleep(delay);
        }

        // Stealth: 先頭がテキストメッセージなら variation を追加（複数メッセージでも先頭だけ揺らす）
        let batchMessages = messages;
        if (totalBatches > 1 && messages[0]?.type === 'text') {
          const head = messages[0] as { type: 'text'; text: string };
          batchMessages = [
            { ...head, text: addMessageVariation(head.text, batchIndex) },
            ...messages.slice(1),
          ];
        }

        try {
          await lineClient.multicast(lineUserIds, batchMessages, aggregationUnit ?? undefined);
          if (activeDedupeContext) {
            try {
              await recordBroadcastRecipientSends(db, broadcast, activeDedupeContext.date, lineUserIds, now);
            } catch (dedupeLogErr) {
              console.warn(`broadcast_recipient_sends INSERT failed (LINE送信は成功済み):`, dedupeLogErr);
            }
            for (const lineUserId of lineUserIds) {
              activeDedupeContext.sentLineUserIds.add(lineUserId);
            }
          }
          successCount += batch.length;
        } catch (err) {
          console.error(`Multicast batch ${i / MULTICAST_BATCH_SIZE} failed:`, err);
          // 失敗バッチの件数と理由を記録（握りつぶさず可視化する）
          failedCount += batch.length;
          errorMessages.push(err instanceof Error ? err.message : String(err));
          continue; // LINE送信が失敗したらログも書かずに次のバッチへ
        }

        // ログ書き込みエラーは LINE 配信失敗とは別扱い（ログ失敗で「配信失敗」と誤表示しない）
        await recordFriendMessageLogs(db, broadcast, batch, now);
      }
    } else if (broadcast.target_type === 'individual') {
      const raw = (broadcast as unknown as Record<string, unknown>).target_friend_ids as string | null;
      if (!raw) {
        throw new Error('target_friend_ids is required for individual-targeted broadcasts');
      }
      const friendIds: string[] = JSON.parse(raw);

      // Fetch line_user_id for each friend（IN 句はチャンク分割。1本にまとめると
      // バインド変数上限で落ちるため、200件ずつ引いて結合する）
      const friends: { id: string; line_user_id: string }[] = [];
      for (let i = 0; i < friendIds.length; i += INDIVIDUAL_LOOKUP_CHUNK) {
        const chunk = friendIds.slice(i, i + INDIVIDUAL_LOOKUP_CHUNK);
        const result = await db
          .prepare(
            `SELECT id, line_user_id FROM friends
             WHERE id IN (${chunk.map(() => '?').join(',')})
               AND is_following = 1
               AND line_user_id LIKE 'U%'
               ${broadcast.line_account_id ? 'AND line_account_id = ?' : ''}`,
          )
          .bind(...chunk, ...(broadcast.line_account_id ? [broadcast.line_account_id] : []))
          .all<{ id: string; line_user_id: string }>();
        friends.push(...result.results);
      }
      const rawValidFriends = friends.filter((f): f is { id: string; line_user_id: string } =>
        isSendableLineUserId(f.line_user_id),
      );
      let validFriends = uniqueBySendableLineUserId(rawValidFriends, activeDedupeContext);
      if (validFriends.length !== rawValidFriends.length) {
        dedupeSkippedCount += rawValidFriends.length - validFriends.length;
        console.warn(
          `Broadcast ${broadcastId} skipped ${rawValidFriends.length - validFriends.length} duplicate line_user_id recipients`,
        );
      }
      const individualHoldout = await applyBroadcastHoldout(
        db,
        broadcast.id,
        broadcastHoldoutPct,
        validFriends,
        (f) => f.id,
        (f) => f.line_user_id,
      );
      validFriends = individualHoldout.recipients;
      holdoutCount = individualHoldout.holdoutCount;
      holdoutAppliedPct = individualHoldout.appliedPct;
      totalCount = validFriends.length;

      const now = jstNow();
      const lineUserIds = validFriends.map((f) => normalizeSendableLineUserId(f.line_user_id));
      for (let i = 0; i < lineUserIds.length; i += MULTICAST_BATCH_SIZE) {
        const batch = validFriends.slice(i, i + MULTICAST_BATCH_SIZE);
        const batchUserIds = batch.map((f) => normalizeSendableLineUserId(f.line_user_id));
        try {
          await lineClient.multicast(batchUserIds, messages, aggregationUnit ?? undefined);
          if (activeDedupeContext) {
            try {
              await recordBroadcastRecipientSends(db, broadcast, activeDedupeContext.date, batchUserIds, now);
            } catch (dedupeLogErr) {
              console.warn(`broadcast_recipient_sends INSERT failed (LINE送信は成功済み):`, dedupeLogErr);
            }
            for (const lineUserId of batchUserIds) {
              activeDedupeContext.sentLineUserIds.add(lineUserId);
            }
          }
          successCount += batch.length;
        } catch (err) {
          console.error(`Individual multicast batch ${i / MULTICAST_BATCH_SIZE} failed:`, err);
          failedCount += batch.length;
          errorMessages.push(err instanceof Error ? err.message : String(err));
          continue;
        }
        await recordFriendMessageLogs(db, broadcast, batch, now);
      }
    } else if (broadcast.target_type === 'segment') {
      if (!broadcast.target_segment_id) {
        throw new Error('target_segment_id is required for segment-targeted broadcasts');
      }

      const lineUserIds = (await getSegmentLineUserIds(
        db,
        broadcast.target_segment_id,
        broadcast.line_account_id,
      ))
        .filter(isSendableLineUserId)
        .map(normalizeSendableLineUserId);
      const uniqueLineUserIds = uniqueSendableLineUserIds(lineUserIds, activeDedupeContext);
      if (uniqueLineUserIds.length !== lineUserIds.length) {
        dedupeSkippedCount += lineUserIds.length - uniqueLineUserIds.length;
        console.warn(
          `Broadcast ${broadcastId} skipped ${lineUserIds.length - uniqueLineUserIds.length} duplicate line_user_id recipients`,
        );
      }
      lineUserIds.splice(0, lineUserIds.length, ...uniqueLineUserIds);

      // 対照群: friend_id が引ける相手だけを抽選する（引けない人は計測できないので必ず配信）
      const friendIdByLineUserId = await resolveFriendIdsByLineUserIds(db, lineUserIds);
      const holdoutCandidates = lineUserIds.filter((id) => friendIdByLineUserId.has(id));
      const segmentHoldout = await applyBroadcastHoldout(
        db,
        broadcast.id,
        broadcastHoldoutPct,
        holdoutCandidates,
        (id) => friendIdByLineUserId.get(id) as string,
        (id) => id,
      );
      if (segmentHoldout.holdoutCount > 0) {
        const sendable = new Set(segmentHoldout.recipients);
        lineUserIds.splice(0, lineUserIds.length, ...lineUserIds.filter((id) => sendable.has(id)));
      }
      holdoutCount = segmentHoldout.holdoutCount;
      holdoutAppliedPct = segmentHoldout.appliedPct;
      totalCount = lineUserIds.length;

      // Send in batches with stealth delays
      const now = jstNow();
      const totalBatches = Math.ceil(lineUserIds.length / MULTICAST_BATCH_SIZE);
      for (let i = 0; i < lineUserIds.length; i += MULTICAST_BATCH_SIZE) {
        const batchIndex = Math.floor(i / MULTICAST_BATCH_SIZE);
        const batch = lineUserIds.slice(i, i + MULTICAST_BATCH_SIZE);

        if (batchIndex > 0) {
          const delay = calculateStaggerDelay(lineUserIds.length, batchIndex);
          await sleep(delay);
        }

        // segment配信: 先頭がテキストなら variation を加える（複数メッセージでも先頭だけ）
        let batchMessages = messages;
        if (totalBatches > 1 && messages[0]?.type === 'text') {
          const head = messages[0] as { type: 'text'; text: string };
          batchMessages = [
            { ...head, text: addMessageVariation(head.text, batchIndex) },
            ...messages.slice(1),
          ];
        }

        try {
          await lineClient.multicast(batch, batchMessages, aggregationUnit ?? undefined);
          if (activeDedupeContext) {
            try {
              await recordBroadcastRecipientSends(db, broadcast, activeDedupeContext.date, batch, now);
            } catch (dedupeLogErr) {
              console.warn(`broadcast_recipient_sends INSERT failed (LINE送信は成功済み):`, dedupeLogErr);
            }
            for (const lineUserId of batch) {
              activeDedupeContext.sentLineUserIds.add(lineUserId);
            }
          }
          successCount += batch.length;
        } catch (err) {
          console.error(`Segment multicast batch ${batchIndex} failed:`, err);
          failedCount += batch.length;
          errorMessages.push(err instanceof Error ? err.message : String(err));
          continue;
        }
        // ログ書き込みエラーは LINE 配信失敗とは別扱い
        await recordSegmentMessageLogs(db, broadcast, batch, now);
      }
    }

    // 失敗理由は重複を除いて先頭3件までを要約として保存（成功時は null）
    const deliveryErrorSummary =
      errorMessages.length > 0
        ? Array.from(new Set(errorMessages)).slice(0, 3).join(' | ').slice(0, 500)
        : null;
    // 同日に同じ人へ二重送信しないために除外した場合も、画面で「成功0/0」だけに
    // ならないよう理由を残す。LINE APIの失敗ではないので failed_count は増やさない。
    const errorSummary = deliveryErrorSummary ?? (
      dedupeSkippedCount > 0
        ? `同日重複除外: ${dedupeSkippedCount}名は本日すでに配信済みのため送信しませんでした`
        : null
    );

    // 配信対象が同日重複で全員除外された場合、送信されていない配信にだけ
    // 自動計測リンクが残ると、実際の配信履歴と計測画面の対応が崩れる。
    // 全員配信は totalCount が取得できないため対象外にし、宛先指定の0件だけを片付ける。
    if (
      broadcast.target_type !== 'all' &&
      totalCount === 0 &&
      successCount === 0 &&
      failedCount === 0 &&
      dedupeSkippedCount > 0
    ) {
      await db.prepare('DELETE FROM tracked_links WHERE broadcast_id = ?').bind(broadcastId).run();
    }

    await updateBroadcastStatus(db, broadcastId, 'sent', {
      totalCount,
      successCount,
      failedCount,
      errorSummary,
    });

    // 対照群の実績。076 未適用の環境では列が無いので、失敗しても配信処理は壊さない。
    if (holdoutCount > 0 || holdoutAppliedPct > 0) {
      try {
        await db
          .prepare('UPDATE broadcasts SET holdout_pct = ?, holdout_count = ? WHERE id = ?')
          .bind(holdoutAppliedPct, holdoutCount, broadcastId)
          .run();
      } catch (err) {
        console.warn(`[holdout] 実績の保存に失敗 (broadcast=${broadcastId}):`, err);
      }
    }

    // 配信直後の解除数スナップショット（068: ブロック率計測の基準点）。
    // 失敗してもブロック率計測だけは止めないため握りつぶす。
    try {
      const { countRecentUnfollows } = await import('./delivery-safety.js');
      const snapshot = await countRecentUnfollows(db, broadcast.line_account_id, 24 * 60);
      await db
        .prepare('UPDATE broadcasts SET unfollow_count_at_send = ? WHERE id = ?')
        .bind(snapshot, broadcastId)
        .run();
    } catch (err) {
      console.error(`[broadcast] unfollow snapshot failed for ${broadcastId}:`, err);
    }
  } catch (err) {
    // LINE送信後にWorkerが落ちると再送が最も危険なため、自動でdraftへ戻さない。
    await updateBroadcastStatus(db, broadcastId, 'sent', {
      totalCount,
      successCount,
      failedCount: failedCount || Math.max(totalCount - successCount, 0),
      errorSummary: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    });
    throw err;
  }

  return (await getBroadcastById(db, broadcastId))!;
}

export async function processScheduledBroadcasts(
  db: D1Database,
  defaultAccessToken: string,
  workerUrl?: string,
): Promise<void> {
  const allBroadcasts = await getBroadcasts(db);
  const nowMs = Date.now();

  // sending を自動で draft に戻すと、LINE送信済みなのに再送される危険がある。
  // 復旧が必要な場合は、DB上の送信証跡を確認してから手動で判断する。
  const stuck = allBroadcasts.filter((b) => b.status === 'sending');
  for (const b of stuck) {
    console.warn(`Broadcast ${b.id} is still sending; skipping automatic retry`);
  }

  const scheduled = allBroadcasts
    .filter(
      (b) =>
        b.status === 'scheduled' &&
        b.scheduled_at !== null &&
        new Date(b.scheduled_at).getTime() <= nowMs,
    )
    .sort((a, b) => {
      const scheduledDiff =
        new Date(a.scheduled_at ?? 0).getTime() - new Date(b.scheduled_at ?? 0).getTime();
      if (scheduledDiff !== 0) return scheduledDiff;
      return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
    });

  const dedupeContextsByDateAndAccount = new Map<string, BroadcastDedupeContext>();

  for (const broadcast of scheduled) {
    try {
      const lineClient = await resolveBroadcastLineClient(db, defaultAccessToken, broadcast);
      if ((broadcast as unknown as { is_test?: number | null }).is_test) {
        await processBroadcastSend(db, lineClient, broadcast.id, workerUrl);
        continue;
      }
      const dedupeDate = getBroadcastDedupeDate(broadcast);
      const dedupeKey = `${dedupeDate}:${broadcast.line_account_id ?? ''}`;
      let dedupeContext = dedupeContextsByDateAndAccount.get(dedupeKey);
      if (!dedupeContext) {
        dedupeContext = {
          date: dedupeDate,
          sentLineUserIds: await getSentLineUserIdsForDate(db, dedupeDate, broadcast.line_account_id),
        };
        dedupeContextsByDateAndAccount.set(dedupeKey, dedupeContext);
      }
      await processBroadcastSend(db, lineClient, broadcast.id, workerUrl, dedupeContext);
    } catch (err) {
      console.error(`Failed to send scheduled broadcast ${broadcast.id}:`, err);
      // 別のcronが先に送信権を取得した場合、status は sending になっている。
      // ここで scheduled に戻すと第三のcronが再取得でき、同じ配信を二重送信するため、
      // まだ scheduled の行に限ってエラー文だけを記録し、状態は変更しない。
      await db.prepare(
        `UPDATE broadcasts
         SET error_summary = ?
         WHERE id = ? AND status = 'scheduled'`,
      ).bind(
        `予約実行エラー: ${(err instanceof Error ? err.message : String(err)).slice(0, 450)}`,
        broadcast.id,
      ).run().catch((logError) => {
        console.error(`Failed to record scheduled broadcast error ${broadcast.id}:`, logError);
      });
      // Continue with next broadcast
    }
  }
}

function buildMessage(messageType: string, messageContent: string, altText?: string): Message {
  if (messageType === 'text') {
    return { type: 'text', text: messageContent };
  }

  if (messageType === 'image') {
    try {
      const parsed = JSON.parse(messageContent) as {
        originalContentUrl: string;
        previewImageUrl: string;
        linkUrl?: string;
        altText?: string;
      };
      // リンクURLがある場合は LINE Messaging API の仕様上、単純な image メッセージでは
      // 遷移を実現できないため、Flex メッセージ（imageコンポーネント + action.uri）に変換する。
      const linkUrl = parsed.linkUrl?.trim();
      const notificationText = parsed.altText?.trim() || altText?.trim();
      if (linkUrl || notificationText) {
        // Imagemap は端末ごとに幅の異なる5画像（240/300/460/700/1040px）が必要。
        // 元画像1枚を全サイズURLで返すと端末によって表示できないため、
        // リンク付き画像は全LINEクライアント対応のFlexとして送信する。
        return {
          type: 'flex',
          altText: notificationText || '画像メッセージ',
          contents: {
            type: 'bubble',
            body: {
              type: 'box',
              layout: 'vertical',
              paddingAll: '0px',
              contents: [
                {
                  type: 'image',
                  url: parsed.originalContentUrl,
                  size: 'full',
                  aspectMode: 'cover',
                  aspectRatio: '1:1',
                  ...(linkUrl ? { action: { type: 'uri', uri: linkUrl } } : {}),
                },
              ],
            },
          },
        };
      }
      return {
        type: 'image',
        originalContentUrl: parsed.originalContentUrl,
        previewImageUrl: parsed.previewImageUrl,
      };
    } catch {
      return { type: 'text', text: messageContent };
    }
  }

  if (messageType === 'flex') {
    try {
      const contents = JSON.parse(messageContent);
      return { type: 'flex', altText: altText || extractFlexAltText(contents), contents };
    } catch {
      return { type: 'text', text: messageContent };
    }
  }

  if (messageType === 'imagemap') {
    // LINE の imagemap message。公式LINEでいう「リッチメッセージ」。
    // messageContent: { baseUrl, altText?, baseSize:{width,height}, actions:[...] }
    try {
      const parsed = JSON.parse(messageContent) as {
        baseUrl: string;
        altText?: string;
        baseSize: { width: number; height: number };
        actions: Record<string, unknown>[];
      };
      return {
        type: 'imagemap',
        baseUrl: parsed.baseUrl,
        altText: altText || parsed.altText || 'リッチメッセージ',
        baseSize: parsed.baseSize,
        actions: parsed.actions,
      };
    } catch {
      return { type: 'text', text: messageContent };
    }
  }

  return { type: 'text', text: messageContent };
}

/**
 * messageType='multi' のとき message_content は [{type,content,altText?}, ...] の JSON 配列。
 * それ以外の単一メッセージタイプは1要素配列として返す（後方互換）。
 * LINE Messaging API は1リクエスト最大5メッセージ。
 */
export function buildMessages(messageType: string, messageContent: string, altText?: string): Message[] {
  const inferredMulti = parseMultiMessageContent(messageContent);
  if (messageType !== 'multi' && !inferredMulti) {
    return [buildMessage(messageType, messageContent, altText)];
  }
  try {
    const arr = inferredMulti ?? JSON.parse(messageContent) as Array<{ type: string; content: string; altText?: string }>;
    if (!Array.isArray(arr) || arr.length === 0) return [{ type: 'text', text: messageContent }];
    // LINE仕様: 最大5件
    const safe = arr.slice(0, 5);
    return safe.map((m) => buildMessage(m.type, m.content, m.altText ?? altText));
  } catch {
    return [{ type: 'text', text: messageContent }];
  }
}

function parseMultiMessageContent(
  messageContent: string,
): Array<{ type: string; content: string; altText?: string }> | null {
  const trimmed = messageContent.trim();
  if (!trimmed.startsWith('[')) return null;

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;

    const allowed = new Set(['text', 'image', 'flex', 'imagemap']);
    const isValid = parsed.every((item) => {
      if (!item || typeof item !== 'object') return false;
      const record = item as Record<string, unknown>;
      return (
        typeof record.type === 'string' &&
        allowed.has(record.type) &&
        typeof record.content === 'string' &&
        (record.altText === undefined || typeof record.altText === 'string')
      );
    });
    if (!isValid) return null;

    return parsed as Array<{ type: string; content: string; altText?: string }>;
  } catch {
    return null;
  }
}
