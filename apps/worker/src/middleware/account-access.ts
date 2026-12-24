import type { Context } from 'hono';
import { getAccountRole, getAccessibleLineAccountIds } from '@line-crm/db';
import type { Env } from '../index.js';

/** URL/本文で指定されたアカウントIDを、ログイン担当者が実際に触れるか検査する。 */
export async function requireLineAccountAccess(c: Context<Env>, lineAccountId: string | null | undefined, write = false): Promise<Response | null> {
  if (!lineAccountId) return c.json({ success: false, error: 'lineAccountId is required' }, 400);
  const staff = c.get('staff');
  const role = await getAccountRole(c.env.DB, staff.id, staff.role, lineAccountId);
  if (!role) return c.json({ success: false, error: 'このLINEアカウントへのアクセス権限がありません' }, 403);
  if (write && role === 'operator') return c.json({ success: false, error: 'この操作にはアカウント管理者権限が必要です' }, 403);
  return null;
}

/** アカウント指定なしの一覧でも、担当者の見える範囲だけに必ず絞る。 */
export async function accessibleLineAccountIds(c: Context<Env>): Promise<string[]> {
  const staff = c.get('staff');
  return getAccessibleLineAccountIds(c.env.DB, staff.id, staff.role);
}

export function isGlobalAdmin(c: Context<Env>): boolean {
  const staff = c.get('staff');
  return !!staff && (staff.role === 'owner' || staff.role === 'admin');
}

/** 未割当（旧データ）および全体操作はグローバル管理者のみ。 */
export async function requireScopedAccess(c: Context<Env>, accountId: string | null | undefined, write = false): Promise<Response | null> {
  if (!c.get('staff')) return c.json({ success: false, error: 'Unauthorized' }, 401);
  if (isGlobalAdmin(c)) return null;
  if (!accountId) return c.json({ success: false, error: 'LINEアカウントを選択してください' }, 403);
  return requireLineAccountAccess(c, accountId, write);
}

type ConfigKind = 'scenarios' | 'reminders' | 'automations';
export async function authorizeConfigRoute(c: Context<Env>, kind: ConfigKind): Promise<Response | null> {
  const write = c.req.method !== 'GET';
  const id = c.req.param('id') || c.req.param('reminderId');
  if (!id) {
    const accountId = write
      ? (await c.req.json<{ lineAccountId?: string | null }>()).lineAccountId
      : c.req.query('lineAccountId');
    return requireScopedAccess(c, accountId, write);
  }
  const resource = await c.env.DB.prepare(`SELECT line_account_id FROM ${kind} WHERE id = ?`)
    .bind(id).first<{ line_account_id: string | null }>();
  if (!resource) return c.json({ success: false, error: 'Not found' }, 404);
  const denied = await requireScopedAccess(c, resource.line_account_id, write);
  if (denied) return denied;

  const stepId = c.req.param('stepId');
  if (stepId && kind !== 'automations') {
    const table = kind === 'scenarios' ? 'scenario_steps' : 'reminder_steps';
    const parent = kind === 'scenarios' ? 'scenario_id' : 'reminder_id';
    if (!await c.env.DB.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND ${parent} = ?`).bind(stepId, id).first()) {
      return c.json({ success: false, error: 'Step not found' }, 404);
    }
  }
  const friendId = c.req.param('friendId');
  if (friendId) {
    const friend = await c.env.DB.prepare('SELECT line_account_id FROM friends WHERE id = ?')
      .bind(friendId).first<{ line_account_id: string | null }>();
    if (!friend) return c.json({ success: false, error: 'Friend not found' }, 404);
    if (friend.line_account_id !== resource.line_account_id) {
      return c.json({ success: false, error: '異なるLINEアカウントへの登録はできません' }, 403);
    }
  }
  return null;
}

export async function requireFriendScope(c: Context<Env>, friendId: string, write = false): Promise<Response | null> {
  const friend = await c.env.DB.prepare('SELECT line_account_id FROM friends WHERE id = ?')
    .bind(friendId).first<{ line_account_id: string | null }>();
  if (!friend) return c.json({ success: false, error: 'Friend not found' }, 404);
  return requireScopedAccess(c, friend.line_account_id, write);
}

export async function requireChatScope(c: Context<Env>, chatId: string): Promise<Response | null> {
  const row = await c.env.DB.prepare(`SELECT f.line_account_id, c.line_account_id AS chat_account_id, c.channel
    FROM chats c LEFT JOIN friends f ON f.id = c.friend_id WHERE c.id = ?`)
    .bind(chatId).first<{ line_account_id: string | null; chat_account_id: string | null; channel: string | null }>();
  if (!row) return c.json({ success: false, error: 'Chat not found' }, 404);
  if (row.channel?.startsWith('email_')) return requireScopedAccess(c, null);
  if (row.chat_account_id && row.chat_account_id !== row.line_account_id) {
    return c.json({ success: false, error: '会話と顧客のLINEアカウントが一致しません' }, 409);
  }
  return requireScopedAccess(c, row.line_account_id);
}

/** The list must reject the same cross-account/email chat inconsistencies as detail access. */
export const SCOPED_CHAT_LIST_CONDITION = `(x.chat_account_id IS NULL OR x.chat_account_id = x.line_account_id)
  AND (x.channel IS NULL OR substr(x.channel, 1, 6) <> 'email_')`;
