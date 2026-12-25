import { linkedIdentityCtes } from './shopify-identity.js';

export interface ShopifyOrderForMatch {
  shopify_order_id: string;
  shopify_customer_id: string | null;
  customer_name: string | null;
  email: string | null;
  phone: string | null;
}
export interface FriendCandidate {
  id: string;
  displayName: string;
  score: number;
  matchedBy: 'shopify_customer_id';
}

/**
 * 自動処理は既存の一意なShopify顧客IDの関係のみを使う。
 * 氏名・メール・電話は本人確認ではないため、ポイント会員を作成/変更しない。
 * 同一IDのShopify専用仮登録と実LINE友だちが1件ずつなら、注文参照先はLINE友だち。
 * それ以外の不明・複数候補は未紐付けのまま、人による確認に回す。
 */
export async function matchShopifyOrderToFriend(
  db: D1Database,
  order: ShopifyOrderForMatch,
): Promise<FriendCandidate | null> {
  const customerId = order.shopify_customer_id;
  if (!customerId) return null;
  const { results } = await db.prepare(
    `WITH ${linkedIdentityCtes}
       SELECT f.id, f.display_name FROM canonical_friend cf
       JOIN friends f ON f.id = cf.id
       WHERE EXISTS (SELECT 1 FROM loyalty_points lp
         WHERE lp.shopify_customer_id = ?1 AND lp.friend_id = f.id)`,
  ).bind(customerId).all<{ id: string; display_name: string | null }>();
  if (results.length !== 1) return null;
  return { id: results[0].id, displayName: results[0].display_name ?? '', score: 100, matchedBy: 'shopify_customer_id' };
}

/** 更新時も一意性・注文の顧客ID・未紐付け状態を同一SQLで確認する。 */
export async function applyMatch(
  db: D1Database,
  orderId: string,
  friendId: string,
  customerId: string | null,
): Promise<boolean> {
  if (!customerId) return false;
  const result = await db.prepare(
    `WITH ${linkedIdentityCtes}
       UPDATE shopify_orders SET friend_id = ?3
       WHERE shopify_order_id = ?2
         AND shopify_customer_id = ?1
         AND cancelled_at IS NULL
         AND friend_id IS NULL
         AND EXISTS (SELECT 1 FROM canonical_friend WHERE id = ?3)
         AND EXISTS (SELECT 1 FROM loyalty_points lp
           WHERE lp.shopify_customer_id = ?1 AND lp.friend_id = ?3)`,
  ).bind(customerId, orderId, friendId).run();
  return (result.meta?.changes ?? 0) === 1;
}

export async function batchMatchAll(
  db: D1Database,
  opts: { limit?: number; useCustomerName?: boolean } = {},
): Promise<{
  totalUnmatchedOrders: number; matched: number; skipped: number; errors: number;
  results: Array<{ shopify_order_id: string; customer_name: string | null; friend_name: string | null; matched_by: string }>;
}> {
  const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit ?? 500) || 500));
  const nameColumn = opts.useCustomerName ? 'customer_name' : 'NULL AS customer_name';
  // 未確認の新着注文で毎回上限を使い切らないよう、既存リンクがある候補だけを取得。
  const rows = await db.prepare(
    `SELECT o.shopify_order_id, o.shopify_customer_id, ${nameColumn}, o.email, o.phone
       FROM shopify_orders o
       WHERE o.friend_id IS NULL AND o.cancelled_at IS NULL
         AND (SELECT COUNT(DISTINCT lp.friend_id) FROM loyalty_points lp
              WHERE lp.shopify_customer_id = o.shopify_customer_id) BETWEEN 1 AND 2
       ORDER BY o.processed_at DESC LIMIT ?`,
  ).bind(limit).all<ShopifyOrderForMatch>();
  const results: Array<{ shopify_order_id: string; customer_name: string | null; friend_name: string | null; matched_by: string }> = [];
  let matched = 0, skipped = 0, errors = 0;
  for (const order of rows.results) {
    try {
      const candidate = await matchShopifyOrderToFriend(db, order);
      if (!candidate) { skipped++; continue; }
      if (await applyMatch(db, order.shopify_order_id, candidate.id, order.shopify_customer_id)) {
        matched++;
        results.push({ shopify_order_id: order.shopify_order_id, customer_name: order.customer_name,
          friend_name: candidate.displayName, matched_by: candidate.matchedBy });
      } else { skipped++; }
    } catch { errors++; }
  }
  return { totalUnmatchedOrders: rows.results.length, matched, skipped, errors, results };
}

export async function extractNamesFromPayload(db:D1Database):Promise<{scanned:number;updated:number;errors:number}>{let u=0,er=0,sc=0,of=0;const B=500;while(true){let rows:{shopify_order_id:string;raw_payload:string|null}[];try{const r=await db.prepare("SELECT shopify_order_id, raw_payload FROM shopify_orders WHERE customer_name IS NULL AND raw_payload IS NOT NULL ORDER BY shopify_order_id LIMIT ? OFFSET ?").bind(B,of).all<{shopify_order_id:string;raw_payload:string|null}>();rows=r.results}catch{return{scanned:0,updated:0,errors:0}}if(rows.length===0)break;sc+=rows.length;for(const row of rows){try{const p=JSON.parse(row.raw_payload||'{}');let name:string|null=null;const ba=p.billing_address||p.billingAddress;if(ba?.name&&typeof ba.name==='string'&&ba.name.trim()){name=ba.name.trim()}else{const cu=p.customer;if(cu){const f=cu.first_name||cu.firstName||'';const l=cu.last_name||cu.lastName||'';const full=`${l} ${f}`.trim();if(full)name=full}}if(name){await db.prepare("UPDATE shopify_orders SET customer_name = ? WHERE shopify_order_id = ?").bind(name,row.shopify_order_id).run();u++}}catch{er++}}of+=B}return{scanned:sc,updated:u,errors:er}}

