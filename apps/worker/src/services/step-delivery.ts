import { extractFlexAltText } from '../utils/flex-alt-text.js';
import {
  getFriendScenariosDueForDelivery,
  claimFriendScenarioForDelivery,
  getScenarioSteps,
  advanceFriendScenario,
  completeFriendScenario,
  getFriendById,
  jstNow,
} from '@line-crm/db';
import type { LineClient } from '@line-crm/line-sdk';
import type { Message } from '@line-crm/line-sdk';
import { jitterDeliveryTime, addJitter, sleep } from './stealth.js';
import { pickGachaPrize } from '../utils/gacha.js';
import { areLineBroadcastsPaused } from './delivery-safety.js';

/**
 * Replace template variables in message content.
 *
 * Supported variables:
 * - {{name}}                → friend's display name
 * - {{uid}}                 → friend's user UUID
 * - {{friend_id}}           → friend's internal ID
 * - {{auth_url:CHANNEL_ID}} → full /auth/line URL with uid for cross-account linking
 */
export function expandVariables(
  content: string,
  friend: { id: string; display_name: string | null; user_id: string | null; ref_code?: string | null },
  apiOrigin?: string,
): string {
  let result = content;
  result = result.replace(/\{\{name\}\}/g, friend.display_name || '');
  result = result.replace(/\{\{uid\}\}/g, friend.user_id || '');
  result = result.replace(/\{\{friend_id\}\}/g, friend.id);
  result = result.replace(/\{\{ref\}\}/g, friend.ref_code || '');
  // Conditional block: {{#if_ref}}...{{/if_ref}} — only shown if ref_code exists
  if (friend.ref_code) {
    result = result.replace(/\{\{#if_ref\}\}([\s\S]*?)\{\{\/if_ref\}\}/g, '$1');
  } else {
    result = result.replace(/\{\{#if_ref\}\}[\s\S]*?\{\{\/if_ref\}\}/g, '');
  }
  if (apiOrigin) {
    result = result.replace(/\{\{auth_url:([^}]+)\}\}/g, (_match, channelId) => {
      const params = new URLSearchParams({ account: channelId, ref: 'cross-link' });
      if (friend.user_id) params.set('uid', friend.user_id);
      return `${apiOrigin}/auth/line?${params.toString()}`;
    });
  }
  return result;
}

/** Default delivery window: 9:00-23:00 JST. If outside, push to next 9:00 AM. */
const DEFAULT_START_HOUR = 9;
const DEFAULT_END_HOUR = 23;

function enforceDeliveryWindow(date: Date, preferredHour?: number): Date {
  // date is already shifted to JST epoch (+9h)
  const hours = date.getUTCHours();
  const startHour = preferredHour ?? DEFAULT_START_HOUR;
  const endHour = DEFAULT_END_HOUR;

  if (hours >= startHour && hours < endHour) return date;

  // Outside window: push to next preferred start hour
  const result = new Date(date);
  if (hours >= endHour) {
    result.setUTCDate(result.getUTCDate() + 1);
  }
  result.setUTCHours(startHour, 0, 0, 0);
  return result;
}

export async function processStepDeliveries(
  db: D1Database,
  lineClient: LineClient,
  lineAccountId: string | null,
  workerUrl?: string,
): Promise<void> {
  // Skip delivery outside 9:00-23:00 JST window
  const jstHour = new Date(Date.now() + 9 * 60 * 60_000).getUTCHours();
  if (jstHour < DEFAULT_START_HOUR || jstHour >= DEFAULT_END_HOUR) return;

  if (await areLineBroadcastsPaused(db)) return;
  const now = jstNow();
  const dueFriendScenarios = await getFriendScenariosDueForDelivery(db, now, lineAccountId);

  for (let i = 0; i < dueFriendScenarios.length; i++) {
    const fs = dueFriendScenarios[i];
    try {
      // 二重送信防止: 原子的claim（CAS）。失敗=別ワーカー処理中のためスキップ。
      const claimed = await claimFriendScenarioForDelivery(db, fs.id, fs.next_delivery_at!, lineAccountId);
      if (!claimed) continue;

      // Stealth: add small random delay between deliveries to avoid burst patterns
      if (i > 0) {
        await sleep(addJitter(50, 200));
      }
      await processSingleDelivery(db, lineClient, fs, lineAccountId, workerUrl);
    } catch (err) {
      console.error(`Error processing friend_scenario ${fs.id}:`, err);
      // Continue with next one
    }
  }
}

async function processSingleDelivery(
  db: D1Database,
  lineClient: LineClient,
  fs: {
    id: string;
    friend_id: string;
    scenario_id: string;
    current_step_order: number;
    status: string;
    next_delivery_at: string | null;
  },
  lineAccountId: string | null,
  workerUrl?: string,
): Promise<void> {
  // Get friend first to read preferred delivery hour from metadata
  const friend = await getFriendById(db, fs.friend_id);
  if (!friend || !friend.is_following) {
    await completeFriendScenario(db, fs.id);
    return;
  }
  if (friend.line_account_id !== lineAccountId) throw new Error("LINE account changed; delivery held for review");
  const metadata = JSON.parse((friend as { metadata?: string }).metadata || '{}') as Record<string, unknown>;
  const preferredHour = typeof metadata.preferred_hour === 'number' ? metadata.preferred_hour : undefined;

  // Get all steps for this scenario
  const steps = await getScenarioSteps(db, fs.scenario_id);
  if (steps.length === 0) {
    await completeFriendScenario(db, fs.id);
    return;
  }

  // Steps are sorted by step_order but may not be contiguous (e.g., 1, 3, 5 after deletions).
  // Find the next step whose step_order > current_step_order.
  const currentStep = steps.find((s) => s.step_order > fs.current_step_order);

  if (!currentStep) {
    await completeFriendScenario(db, fs.id);
    return;
  }

  // Check step condition before sending
  if (currentStep.condition_type) {
    const conditionMet = await evaluateCondition(db, fs.friend_id, currentStep);
    if (!conditionMet) {
      if (currentStep.next_step_on_false !== null && currentStep.next_step_on_false !== undefined) {
        const jumpStep = steps.find((s) => s.step_order === currentStep.next_step_on_false);
        if (jumpStep) {
          const nextDate = new Date(Date.now() + 9 * 60 * 60_000);
          nextDate.setMinutes(nextDate.getMinutes() + jumpStep.delay_minutes);
          const windowedDate = enforceDeliveryWindow(nextDate, preferredHour);
          const jitteredDate = jitterDeliveryTime(windowedDate);
          await advanceFriendScenario(db, fs.id, currentStep.step_order, jitteredDate.toISOString().slice(0, -1) + '+09:00');
          return;
        }
      }
      const nextIndex = steps.indexOf(currentStep) + 1;
      if (nextIndex < steps.length) {
        const nextStep = steps[nextIndex];
        const nextDate = new Date(Date.now() + 9 * 60 * 60_000);
        nextDate.setMinutes(nextDate.getMinutes() + nextStep.delay_minutes);
        const windowedDate = enforceDeliveryWindow(nextDate, preferredHour);
        const jitteredDate = jitterDeliveryTime(windowedDate);
        await advanceFriendScenario(db, fs.id, currentStep.step_order, jitteredDate.toISOString().slice(0, -1) + '+09:00');
      } else {
        await completeFriendScenario(db, fs.id);
      }
      return;
    }
  }

  // ── ガチャ・抽選ノード ──────────────────────────────────────────
  // step_kind='gacha' のステップは、自分のメッセージではなく賞のメッセージを送る。
  // 当選結果は scenario_gacha_draws に残す（当選内訳と確率の実測に使う）。
  if ((currentStep as unknown as { step_kind?: string }).step_kind === 'gacha') {
    const prizeRows = await db
      .prepare(
        `SELECT id, name, weight, tag_id, message_type, message_content, next_step_order
         FROM scenario_gacha_prizes WHERE step_id = ? ORDER BY name`,
      )
      .bind(currentStep.id)
      .all<{
        id: string;
        name: string;
        weight: number;
        tag_id: string | null;
        message_type: string;
        message_content: string;
        next_step_order: number | null;
      }>();

    const prize = pickGachaPrize(prizeRows.results ?? []);
    if (!prize) {
      // 賞が未設定のガチャで止まらない。次のステップへ進める。
      await scheduleNextStep(db, fs, steps, currentStep.step_order, preferredHour, null);
      return;
    }

    const prizeContent = expandVariables(prize.message_content, friend, workerUrl);
    let prizeType = prize.message_type;
    let prizeTracked = prizeContent;
    if (workerUrl) {
      const { autoTrackContent } = await import('./auto-track.js');
      const tracked = await autoTrackContent(db, prize.message_type, prizeContent, workerUrl);
      prizeType = tracked.messageType;
      prizeTracked = tracked.content;
    }

    if (await areLineBroadcastsPaused(db)) throw new Error("LINE delivery paused; review queued enrollment");
    await lineClient.pushMessage(friend.line_user_id, [buildMessage(prizeType, prizeTracked)]);

    await db
      .prepare(
        `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, created_at)
         VALUES (?, ?, 'outgoing', ?, ?, NULL, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        friend.id,
        prize.message_type,
        prize.message_content,
        currentStep.id,
        jstNow(),
      )
      .run();

    await db
      .prepare(
        `INSERT INTO scenario_gacha_draws (id, step_id, prize_id, prize_name, friend_id, scenario_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(crypto.randomUUID(), currentStep.id, prize.id, prize.name, friend.id, fs.scenario_id, jstNow())
      .run();

    if (prize.tag_id) {
      await db
        .prepare('INSERT OR IGNORE INTO friend_tags (friend_id, tag_id) VALUES (?, ?)')
        .bind(friend.id, prize.tag_id)
        .run();
    }

    await scheduleNextStep(db, fs, steps, currentStep.step_order, preferredHour, prize.next_step_order);
    return;
  }

  // Expand template variables ({{name}}, {{uid}}, {{auth_url:CHANNEL_ID}}, etc.)
  const expandedContent = expandVariables(currentStep.message_content, friend, workerUrl);
  // Auto-wrap URLs with tracking links (text with URLs → Flex with button)
  let trackedType: string = currentStep.message_type;
  let trackedContent = expandedContent;
  if (workerUrl) {
    const { autoTrackContent } = await import('./auto-track.js');
    const tracked = await autoTrackContent(db, currentStep.message_type, expandedContent, workerUrl);
    trackedType = tracked.messageType;
    trackedContent = tracked.content;
  }
  const message = buildMessage(trackedType, trackedContent);
  if (await areLineBroadcastsPaused(db)) throw new Error("LINE delivery paused; review queued enrollment");
  await lineClient.pushMessage(friend.line_user_id, [message]);

  // Log outgoing message
  const logId = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, created_at)
       VALUES (?, ?, 'outgoing', ?, ?, NULL, ?, ?)`,
    )
    .bind(logId, friend.id, currentStep.message_type, currentStep.message_content, currentStep.id, jstNow())
    .run();

  // Determine next step (find the step after currentStep in the sorted list)
  const currentIndex = steps.indexOf(currentStep);
  const nextStep = currentIndex + 1 < steps.length ? steps[currentIndex + 1] : null;

  if (nextStep) {
    // Schedule next delivery with stealth jitter + delivery window enforcement
    const nextDeliveryDate = new Date(Date.now() + 9 * 60 * 60_000);
    nextDeliveryDate.setMinutes(nextDeliveryDate.getMinutes() + nextStep.delay_minutes);
    const windowedDate = enforceDeliveryWindow(nextDeliveryDate, preferredHour);
    const jitteredDate = jitterDeliveryTime(windowedDate);
    await advanceFriendScenario(db, fs.id, currentStep.step_order, jitteredDate.toISOString().slice(0, -1) + '+09:00');
  } else {
    // This was the last step
    await completeFriendScenario(db, fs.id);
  }
}

/**
 * 次のステップを予約する。
 * targetOrder を渡すと「そのステップから再開」する（ガチャの分岐）。
 * 内部では current_step_order を「target の1つ前」に置くことで、
 * 次回の配信でそのステップが選ばれるようにしている（既存の ">" 判定に合わせる）。
 */
async function scheduleNextStep(
  db: D1Database,
  fs: { id: string },
  steps: Array<{ step_order: number; delay_minutes: number }>,
  currentOrder: number,
  preferredHour: number | undefined,
  targetOrder: number | null,
): Promise<void> {
  const nextStep =
    targetOrder !== null && targetOrder !== undefined
      ? steps.find((s) => s.step_order === targetOrder) ?? null
      : steps.find((s) => s.step_order > currentOrder) ?? null;

  if (!nextStep) {
    await completeFriendScenario(db, fs.id);
    return;
  }

  const nextDeliveryDate = new Date(Date.now() + 9 * 60 * 60_000);
  nextDeliveryDate.setMinutes(nextDeliveryDate.getMinutes() + nextStep.delay_minutes);
  const windowedDate = enforceDeliveryWindow(nextDeliveryDate, preferredHour);
  const jitteredDate = jitterDeliveryTime(windowedDate);

  const resumeFrom =
    targetOrder !== null && targetOrder !== undefined
      ? steps.filter((s) => s.step_order < nextStep.step_order).at(-1)?.step_order ?? 0
      : currentOrder;

  await advanceFriendScenario(
    db,
    fs.id,
    resumeFrom,
    jitteredDate.toISOString().slice(0, -1) + '+09:00',
  );
}

async function evaluateCondition(
  db: D1Database,
  friendId: string,
  step: { condition_type: string | null; condition_value: string | null },
): Promise<boolean> {
  if (!step.condition_type || !step.condition_value) return true;

  switch (step.condition_type) {
    case 'tag_exists': {
      const tag = await db
        .prepare('SELECT 1 FROM friend_tags WHERE friend_id = ? AND tag_id = ?')
        .bind(friendId, step.condition_value)
        .first();
      return !!tag;
    }
    case 'tag_not_exists': {
      const tag = await db
        .prepare('SELECT 1 FROM friend_tags WHERE friend_id = ? AND tag_id = ?')
        .bind(friendId, step.condition_value)
        .first();
      return !tag;
    }
    case 'metadata_equals': {
      const { key, value } = JSON.parse(step.condition_value) as { key: string; value: unknown };
      const friend = await db
        .prepare('SELECT metadata FROM friends WHERE id = ?')
        .bind(friendId)
        .first<{ metadata: string }>();
      const metadata = JSON.parse(friend?.metadata || '{}') as Record<string, unknown>;
      return metadata[key] === value;
    }
    case 'metadata_not_equals': {
      const { key, value } = JSON.parse(step.condition_value) as { key: string; value: unknown };
      const friend = await db
        .prepare('SELECT metadata FROM friends WHERE id = ?')
        .bind(friendId)
        .first<{ metadata: string }>();
      const metadata = JSON.parse(friend?.metadata || '{}') as Record<string, unknown>;
      return metadata[key] !== value;
    }
    default:
      return true;
  }
}


/** Remove empty text nodes from Flex JSON (caused by conditional blocks) */
function cleanEmptyNodes(obj: unknown): void {
  if (!obj || typeof obj !== 'object') return;
  const node = obj as Record<string, unknown>;
  for (const key of ['header', 'body', 'footer']) {
    if (node[key]) cleanEmptyNodes(node[key]);
  }
  if (Array.isArray(node.contents)) {
    node.contents = (node.contents as unknown[]).filter((c) => {
      if (c && typeof c === 'object' && (c as Record<string, unknown>).type === 'text') {
        const text = (c as Record<string, unknown>).text;
        return typeof text === 'string' && text.trim().length > 0;
      }
      return true;
    });
    for (const c of node.contents as unknown[]) cleanEmptyNodes(c);
  }
}

export function buildMessage(messageType: string, messageContent: string, altText?: string): Message {
  if (messageType === 'text') {
    return { type: 'text', text: messageContent };
  }

  if (messageType === 'image') {
    // messageContent is expected to be JSON: { originalContentUrl, previewImageUrl }
    try {
      const parsed = JSON.parse(messageContent) as {
        originalContentUrl: string;
        previewImageUrl: string;
      };
      return {
        type: 'image',
        originalContentUrl: parsed.originalContentUrl,
        previewImageUrl: parsed.previewImageUrl,
      };
    } catch {
      // Fallback: treat as text if parsing fails
      return { type: 'text', text: messageContent };
    }
  }

  if (messageType === 'flex') {
    try {
      const contents = JSON.parse(messageContent);
      // Remove empty text nodes (from {{#if_ref}} conditional blocks)
      cleanEmptyNodes(contents);
      // Extract first text element for altText (shown in notifications)
      return { type: 'flex', altText: altText || extractFlexAltText(contents), contents };
    } catch {
      return { type: 'text', text: messageContent };
    }
  }

  if (messageType === 'imagemap') {
    // LINE の imagemap message（公式LINEでいう「リッチメッセージ」）。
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

  // Fallback
  return { type: 'text', text: messageContent };
}
