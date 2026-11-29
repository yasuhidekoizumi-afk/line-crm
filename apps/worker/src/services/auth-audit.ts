/**
 * 認証系の監査ログ（075_auth_audit_and_retention.sql）。
 *
 * 原則:
 *   - 失敗・拒否・特権キー利用だけを残す（成功は last_used_at で代替）
 *   - PII を書かない（IPは国コードのみ、UAはハッシュ）
 *   - ログ書き込みの失敗でリクエストを落とさない（best-effort）
 */

export type AuthAuditKind =
  | 'staff_key'
  | 'staff_key_legacy'
  | 'staff_key_expired'
  | 'env_key'
  | 'customer_sig'
  | 'liff_link'
  | 'retention';

export type AuthAuditOutcome =
  | 'deny'
  | 'would_deny'
  | 'allow_privileged'
  | 'legacy_upgrade'
  | 'missing_secret';

interface AuditContextLike {
  req: {
    path: string;
    method: string;
    header: (name: string) => string | undefined;
  };
  env: { DB: D1Database };
}

interface CfLike {
  cf?: { country?: string };
}

async function sha16(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16);
}

export async function recordAuthEvent(
  c: AuditContextLike,
  kind: AuthAuditKind,
  outcome: AuthAuditOutcome,
  subject?: string | null,
): Promise<void> {
  try {
    const ua = c.req.header('User-Agent') ?? '';
    const country = (c as unknown as CfLike).cf?.country ?? null;
    await c.env.DB.prepare(
      `INSERT INTO auth_audit_log
         (id, kind, outcome, subject, path, method, country, ua_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        kind,
        outcome,
        subject ?? null,
        c.req.path,
        c.req.method,
        country,
        ua ? await sha16(ua) : null,
      )
      .run();
  } catch (error) {
    // 監査ログの失敗で本処理を止めない
    console.error('[auth-audit] failed to record', kind, outcome, error);
  }
}
