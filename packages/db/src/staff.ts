import { jstNow } from './utils.js';

/**
 * スタッフ認証キーは「発行時に一度だけ返す不透明キー」で、DBには SHA-256 の
 * ハッシュだけを保存する（074_staff_key_hash.sql）。
 *
 * なぜ SHA-256 で足りるか:
 *   キーは 128bit の乱数（`lh_` + 32桁hex）。辞書攻撃・総当たりの対象になる
 *   パスワードではないため、bcrypt/Argon2 のような低速ハッシュは不要。
 *   照合はハッシュの等値検索で行い、平文は保存しない。
 */

const API_KEY_PREFIX = 'lh_';
const API_KEY_LENGTH = API_KEY_PREFIX.length + 32;

export interface StaffMember {
  id: string;
  name: string;
  email: string | null;
  role: 'owner' | 'admin' | 'staff';
  /** @deprecated 074 以降は 'revoked:<id>' のセンチネル。実キーは保存しない。 */
  api_key: string;
  api_key_hash?: string | null;
  key_prefix?: string | null;
  key_suffix?: string | null;
  last_used_at?: string | null;
  key_expires_at?: string | null;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface CreateStaffInput {
  name: string;
  email?: string | null;
  role: 'owner' | 'admin' | 'staff';
  /** 0 または未指定なら無期限（既定）。 */
  expiresInDays?: number;
}

export interface UpdateStaffInput {
  name?: string;
  email?: string | null;
  role?: 'owner' | 'admin' | 'staff';
  is_active?: number;
}

export interface StaffAuthResult {
  staff: StaffMember;
  /** 平文カラムから救済し、その場でハッシュへ移行した場合 true */
  legacyUpgraded: boolean;
  /** キー自体は一致したが有効期限切れだった場合 true */
  expired: boolean;
}

export function generateApiKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${API_KEY_PREFIX}${hex}`;
}

/** 形式チェック。DBアクセス前に明らかな不正入力を落とすためのもの。 */
export function looksLikeApiKey(value: string): boolean {
  return value.length === API_KEY_LENGTH && value.startsWith(API_KEY_PREFIX);
}

export async function hashApiKey(apiKey: string): Promise<string> {
  const data = new TextEncoder().encode(apiKey);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function keyPrefixOf(apiKey: string): string {
  // 表示用: `lh_` + 先頭6桁（実キーの残り26桁は復元不能）
  return apiKey.slice(0, API_KEY_PREFIX.length + 6);
}

function keySuffixOf(apiKey: string): string {
  return apiKey.slice(-4);
}

function expiresAt(nowIso: string, days: number | undefined): string | null {
  if (!days || days <= 0) return null;
  return new Date(new Date(nowIso).getTime() + days * 86_400_000).toISOString();
}

/**
 * キーを照合する。ハッシュ一致を先に見て、見つからなければ旧・平文カラムを
 * 1回だけ試し、成功したらその場でハッシュへ移行する（自己移行）。
 * これにより「全スタッフの再ログインを強制しないまま」平文を廃止できる。
 */
export async function authenticateStaffKey(
  db: D1Database,
  apiKey: string,
): Promise<StaffAuthResult | null> {
  if (!looksLikeApiKey(apiKey)) return null;

  const hash = await hashApiKey(apiKey);

  const byHash = await db
    .prepare(
      `SELECT * FROM staff_members
       WHERE api_key_hash = ? AND is_active = 1
       LIMIT 1`,
    )
    .bind(hash)
    .first<StaffMember>();

  if (byHash) {
    if (isExpired(byHash.key_expires_at)) {
      return { staff: byHash, legacyUpgraded: false, expired: true };
    }
    return { staff: byHash, legacyUpgraded: false, expired: false };
  }

  // 旧形式（平文）からの救済。074 適用後も未バックフィルの行はここで通る。
  const byPlain = await db
    .prepare('SELECT * FROM staff_members WHERE api_key = ? AND is_active = 1 LIMIT 1')
    .bind(apiKey)
    .first<StaffMember>();

  if (!byPlain) return null;
  if (isExpired(byPlain.key_expires_at)) {
    return { staff: byPlain, legacyUpgraded: false, expired: true };
  }

  const now = jstNow();
  await db
    .prepare(
      `UPDATE staff_members
       SET api_key_hash = ?, key_prefix = ?, key_suffix = ?, api_key = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(hash, keyPrefixOf(apiKey), keySuffixOf(apiKey), `revoked:${byPlain.id}`, now, byPlain.id)
    .run();

  return {
    staff: {
      ...byPlain,
      api_key_hash: hash,
      key_prefix: keyPrefixOf(apiKey),
      key_suffix: keySuffixOf(apiKey),
      api_key: `revoked:${byPlain.id}`,
    },
    legacyUpgraded: true,
    expired: false,
  };
}

function isExpired(value: string | null | undefined): boolean {
  if (!value) return false;
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) return false;
  return ts <= Date.now();
}

/** 後方互換ラッパー（キー照合だけが目的の呼び出し元向け） */
export async function getStaffByApiKey(
  db: D1Database,
  apiKey: string,
): Promise<StaffMember | null> {
  const result = await authenticateStaffKey(db, apiKey);
  if (!result || result.expired) return null;
  return result.staff;
}

/**
 * 最終使用時刻を更新する。毎リクエスト書くとD1の書き込み課金が増えるため、
 * 5分以上前の記録だけ更新する（粒度は棚卸しには十分）。
 */
export async function touchStaffKeyUsage(db: D1Database, id: string): Promise<void> {
  const now = jstNow();
  await db
    .prepare(
      `UPDATE staff_members
       SET last_used_at = ?
       WHERE id = ?
         AND (last_used_at IS NULL OR last_used_at < ?)`,
    )
    .bind(now, id, new Date(Date.now() - 5 * 60_000).toISOString())
    .run();
}

export async function getStaffMembers(db: D1Database): Promise<StaffMember[]> {
  const result = await db
    .prepare('SELECT * FROM staff_members ORDER BY created_at ASC')
    .all<StaffMember>();
  return result.results;
}

export async function getStaffById(
  db: D1Database,
  id: string,
): Promise<StaffMember | null> {
  return db
    .prepare('SELECT * FROM staff_members WHERE id = ?')
    .bind(id)
    .first<StaffMember>();
}

/**
 * スタッフを作成する。平文キーは戻り値にしか存在せず、DBにはハッシュのみ残る。
 * 呼び出し側はこの `apiKey` を「一度だけ」画面に出して破棄すること。
 */
export async function createStaffMember(
  db: D1Database,
  input: CreateStaffInput,
): Promise<{ member: StaffMember; apiKey: string }> {
  const id = crypto.randomUUID();
  const now = jstNow();
  const apiKey = generateApiKey();
  const hash = await hashApiKey(apiKey);

  await db
    .prepare(
      `INSERT INTO staff_members
         (id, name, email, role, api_key, api_key_hash, key_prefix, key_suffix,
          key_expires_at, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .bind(
      id,
      input.name,
      input.email ?? null,
      input.role,
      `revoked:${id}`,
      hash,
      keyPrefixOf(apiKey),
      keySuffixOf(apiKey),
      expiresAt(now, input.expiresInDays),
      now,
      now,
    )
    .run();

  const member = (await db
    .prepare('SELECT * FROM staff_members WHERE id = ?')
    .bind(id)
    .first<StaffMember>())!;

  return { member, apiKey };
}

export async function updateStaffMember(
  db: D1Database,
  id: string,
  input: UpdateStaffInput,
): Promise<StaffMember | null> {
  const now = jstNow();
  const sets: string[] = ['updated_at = ?'];
  const values: (string | number | null)[] = [now];

  if (input.name !== undefined) { sets.push('name = ?'); values.push(input.name); }
  if (input.email !== undefined) { sets.push('email = ?'); values.push(input.email ?? null); }
  if (input.role !== undefined) { sets.push('role = ?'); values.push(input.role); }
  if (input.is_active !== undefined) { sets.push('is_active = ?'); values.push(input.is_active); }

  values.push(id);
  await db
    .prepare(`UPDATE staff_members SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...values)
    .run();

  return db.prepare('SELECT * FROM staff_members WHERE id = ?').bind(id).first<StaffMember>();
}

export async function deleteStaffMember(db: D1Database, id: string): Promise<void> {
  await db.prepare('DELETE FROM staff_members WHERE id = ?').bind(id).run();
}

export async function regenerateStaffApiKey(
  db: D1Database,
  id: string,
  expiresInDays?: number,
): Promise<string> {
  const newKey = generateApiKey();
  const hash = await hashApiKey(newKey);
  const now = jstNow();
  const result = await db
    .prepare(
      `UPDATE staff_members
       SET api_key_hash = ?, key_prefix = ?, key_suffix = ?, api_key = ?,
           last_used_at = NULL, key_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      hash,
      keyPrefixOf(newKey),
      keySuffixOf(newKey),
      `revoked:${id}`,
      expiresAt(now, expiresInDays),
      now,
      id,
    )
    .run();
  if (result.meta.changes === 0) {
    throw new Error(`Staff member not found: ${id}`);
  }
  return newKey;
}

/** 棚卸し用: 最終使用が古い、または一度も使われていない有効キー */
export async function listStaleStaffKeys(
  db: D1Database,
  staleDays: number,
): Promise<StaffMember[]> {
  const cutoff = new Date(Date.now() - staleDays * 86_400_000).toISOString();
  const result = await db
    .prepare(
      `SELECT * FROM staff_members
       WHERE is_active = 1
         AND (last_used_at IS NULL OR last_used_at < ?)
       ORDER BY COALESCE(last_used_at, created_at) ASC`,
    )
    .bind(cutoff)
    .all<StaffMember>();
  return result.results;
}

export async function countStaffByRole(db: D1Database, role: string): Promise<number> {
  const result = await db
    .prepare('SELECT COUNT(*) as count FROM staff_members WHERE role = ?')
    .bind(role)
    .first<{ count: number }>();
  return result?.count ?? 0;
}

export async function countActiveStaffByRole(db: D1Database, role: string): Promise<number> {
  const result = await db
    .prepare('SELECT COUNT(*) as count FROM staff_members WHERE role = ? AND is_active = 1')
    .bind(role)
    .first<{ count: number }>();
  return result?.count ?? 0;
}
