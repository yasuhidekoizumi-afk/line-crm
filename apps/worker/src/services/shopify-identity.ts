export async function resolveLinkedIds(
  db: D1Database,
  shopifyCustomerId: string | null,
): Promise<{ customer_id: string | null; friend_id: string | null }> {
  if (!shopifyCustomerId) return { customer_id: null, friend_id: null };
  // 顧客IDの既存リンクを優先し、同じメールアドレスだけで他人の注文を結びつけない。
  const rows = await db.prepare(
    `SELECT 'customer' AS kind, customer_id AS id FROM customers
        WHERE shopify_customer_id_jp = ?1 OR shopify_customer_id_us = ?1
      UNION
      SELECT 'friend' AS kind, lp.friend_id AS id FROM loyalty_points lp
        JOIN friends f ON f.id = lp.friend_id
        WHERE lp.shopify_customer_id = ?1
      UNION
      SELECT 'friend' AS kind, cl.line_friend_id AS id FROM customer_links cl
        JOIN friends f ON f.id = cl.line_friend_id
        WHERE cl.shopify_customer_id = ?1
      UNION
      SELECT 'friend' AS kind, f.id AS id FROM customers c
        JOIN friends f ON f.line_user_id = c.line_user_id
        WHERE c.line_user_id LIKE 'U%'
          AND (c.shopify_customer_id_jp = ?1 OR c.shopify_customer_id_us = ?1)`,
  ).bind(shopifyCustomerId).all<{ kind: string; id: string }>();
  const customerIds = new Set(rows.results.filter(r => r.kind === 'customer').map(r => r.id));
  const friendIds = new Set(rows.results.filter(r => r.kind === 'friend').map(r => r.id));
  return {
    customer_id: customerIds.size === 1 ? [...customerIds][0] : null,
    friend_id: friendIds.size === 1 && customerIds.size <= 1 ? [...friendIds][0] : null,
  };
}

