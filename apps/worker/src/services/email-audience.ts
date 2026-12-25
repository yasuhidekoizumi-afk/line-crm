/**
 * メール到達可能性の台帳（Shopify の同意を正とする）と、届く相手の集計。
 *
 * 原則:
 *   - 送信可否は email_contacts.email_state = 'SUBSCRIBED' のみで判断する。
 *     D1 の customers.subscribed_email は LINE 側のフラグが混ざるため使わない。
 *   - 同期は1回で終わらない（250件/ページ）。カーソルを email_sync_state に残し、
 *     呼び出し側が繰り返すか cron で回す。全件を一度に舐めると Worker の制限に当たる。
 */

const SHOPIFY_API_VERSION = '2026-10';
const PAGE_SIZE = 250;

export interface SyncResult {
  pages: number;
  fetched: number;
  upserted: number;
  nextCursor: string | null;
  completed: boolean;
  errors: string[];
}

interface ShopifyCustomerNode {
  id: string;
  defaultEmailAddress: { emailAddress: string; marketingState: string } | null;
  numberOfOrders: number | string | null;
  updatedAt: string | null;
}

const CUSTOMERS_QUERY = `
query SyncEmailConsent($cursor: String) {
  customers(first: ${PAGE_SIZE}, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    edges {
      node {
        id
        defaultEmailAddress { emailAddress marketingState }
        numberOfOrders
        updatedAt
      }
    }
  }
}`;

/** GraphQL の gid://shopify/Customer/123 から数値IDだけ取り出す（D1側のキーと揃える） */
export function normalizeCustomerId(gid: string): string {
  const tail = gid.split('/').pop() ?? gid;
  return tail.replace(/\D/g, '') || gid;
}

async function shopifyGraphql(
  shopDomain: string,
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<{ data?: { customers?: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; edges: Array<{ node: ShopifyCustomerNode }> } }; errors?: Array<{ message: string }> }> {
  const res = await fetch(`https://${shopDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Shopify GraphQL ${res.status}`);
  return (await res.json()) as never;
}

/**
 * 1回分の同期。maxPages ページだけ進めてカーソルを保存する。
 * 途中で失敗しても、入った分は残す（次回また続きから）。
 */
export async function syncEmailContacts(
  db: D1Database,
  options: { shopDomain: string; token: string; maxPages?: number },
): Promise<SyncResult> {
  const maxPages = Math.min(50, Math.max(1, Math.floor(Number.isFinite(options.maxPages) ? options.maxPages! : 5)));
  const state = await db
    .prepare('SELECT cursor, completed FROM email_sync_state WHERE id = 1')
    .first<{ cursor: string | null; completed: number }>();

  let cursor = state?.cursor ?? null;
  if (state?.completed) cursor = null;
  // While a refresh is in progress, never present stale consent as a completed snapshot.
  await db.prepare('UPDATE email_sync_state SET completed = 0 WHERE id = 1').run();

  const result: SyncResult = {
    pages: 0,
    fetched: 0,
    upserted: 0,
    nextCursor: cursor,
    completed: false,
    errors: [],
  };

  for (let page = 0; page < maxPages; page += 1) {
    let json: Awaited<ReturnType<typeof shopifyGraphql>>;
    try {
      json = await shopifyGraphql(options.shopDomain, options.token, CUSTOMERS_QUERY, { cursor });
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error));
      break;
    }

    if (json.errors?.length) {
      result.errors.push(json.errors.map((e) => e.message).join(' / '));
      break;
    }

    const conn = json.data?.customers;
    if (!conn) { result.errors.push("Shopify consent response missing customers"); break; }

    const rows = conn.edges.map((edge) => {
      const node = edge.node;
      return {
        id: normalizeCustomerId(node.id),
        email: node.defaultEmailAddress?.emailAddress ?? null,
        state: node.defaultEmailAddress?.marketingState ?? null,
        orders: Number(node.numberOfOrders ?? 0),
        updatedAt: node.updatedAt ?? null,
      };
    });

    if (rows.length > 0) {
      const statements = rows.map((row) =>
        db
          .prepare(
            `INSERT INTO email_contacts (shopify_customer_id, email, email_state, orders_count, shopify_updated_at, synced_at)
             VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
             ON CONFLICT(shopify_customer_id) DO UPDATE SET
               email = excluded.email,
               email_state = excluded.email_state,
               orders_count = excluded.orders_count,
               shopify_updated_at = excluded.shopify_updated_at,
               synced_at = excluded.synced_at`,
          )
          .bind(row.id, row.email, row.state, row.orders, row.updatedAt),
      );
      try {
        for (let offset = 0; offset < statements.length; offset += 50) {
          const chunk = statements.slice(offset, offset + 50);
          await db.batch(chunk);
          result.upserted += chunk.length;
        }
      } catch (error) {
        result.errors.push(error instanceof Error ? error.message : String(error));
        // 失敗ページを飛ばさない。upsert済みのチャンクも次回安全に再実行する。
        break;
      }
    }

    result.pages += 1;
    result.fetched += rows.length;
    if (conn.pageInfo.hasNextPage && (!conn.pageInfo.endCursor || conn.pageInfo.endCursor === cursor)) {
      result.errors.push("Shopify consent cursor did not advance");
      break;
    }
    cursor = conn.pageInfo.endCursor;

    if (!conn.pageInfo.hasNextPage) {
      cursor = null;
      result.completed = true;
      break;
    }
  }

  result.nextCursor = result.completed ? null : cursor;

  await db
    .prepare(
      `UPDATE email_sync_state
       SET cursor = ?, completed = ?, synced_rows = synced_rows + ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')
       WHERE id = 1`,
    )
    .bind(result.nextCursor, result.completed ? 1 : 0, result.upserted)
    .run();

  return result;
}

export interface EmailAudience {
  /** 同意済みでメールアドレスを持つ総数（Shopify由来） */
  subscribedTotal: number;
  /** 台帳に載っている顧客数（同期の進捗） */
  contactsTotal: number;
  /** LINEでブロックされている実ユーザー（プレースホルダ除く） */
  lineBlocked: number;
  /** そのうちメールで届く人数（＝LINEとメールの重複を除いた純増の到達） */
  blockedMailable: number;
  /** LINEフォロー中でメールでも届く人数（クロスチャネル対象） */
  followerMailable: number;
  /** ブロック層のうちメールアドレスはあるが同意がない人数（再同意の余地） */
  blockedHasEmailNoConsent: number;
  lastSyncedAt: string | null;
  syncCompleted: boolean;
}

/**
 * 「LINEで届かない人に、メールで何人到達できるか」を返す。
 * プレースホルダ（line_user_id が 'sh...'）は実ユーザーではないので必ず除外する。
 */
export async function getEmailAudience(db: D1Database): Promise<EmailAudience> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM email_contacts
           WHERE email_state = 'SUBSCRIBED' AND email IS NOT NULL AND email <> '') AS subscribed_total,
         (SELECT COUNT(*) FROM email_contacts) AS contacts_total,
         (SELECT COUNT(*) FROM friends WHERE line_user_id LIKE 'U%' AND is_following = 0) AS line_blocked,
         (SELECT COUNT(*) FROM friends f
            JOIN customers c ON c.line_user_id = f.line_user_id
            JOIN email_contacts e ON e.shopify_customer_id = c.shopify_customer_id_jp
           WHERE f.line_user_id LIKE 'U%' AND f.is_following = 0
             AND e.email_state = 'SUBSCRIBED' AND e.email IS NOT NULL AND e.email <> '') AS blocked_mailable,
         (SELECT COUNT(*) FROM friends f
            JOIN customers c ON c.line_user_id = f.line_user_id
            JOIN email_contacts e ON e.shopify_customer_id = c.shopify_customer_id_jp
           WHERE f.line_user_id LIKE 'U%' AND f.is_following = 1
             AND e.email_state = 'SUBSCRIBED' AND e.email IS NOT NULL AND e.email <> '') AS follower_mailable,
         (SELECT COUNT(*) FROM friends f
            JOIN customers c ON c.line_user_id = f.line_user_id
            JOIN email_contacts e ON e.shopify_customer_id = c.shopify_customer_id_jp
           WHERE f.line_user_id LIKE 'U%' AND f.is_following = 0
             AND e.email IS NOT NULL AND e.email <> ''
             AND COALESCE(e.email_state, '') <> 'SUBSCRIBED') AS blocked_no_consent`,
    )
    .first<Record<string, number>>();

  const state = await db
    .prepare('SELECT updated_at, completed FROM email_sync_state WHERE id = 1')
    .first<{ updated_at: string | null; completed: number }>();

  return {
    subscribedTotal: row?.subscribed_total ?? 0,
    contactsTotal: row?.contacts_total ?? 0,
    lineBlocked: row?.line_blocked ?? 0,
    blockedMailable: row?.blocked_mailable ?? 0,
    followerMailable: row?.follower_mailable ?? 0,
    blockedHasEmailNoConsent: row?.blocked_no_consent ?? 0,
    lastSyncedAt: state?.updated_at ?? null,
    syncCompleted: Boolean(state?.completed),
  };
}
