// Only existing exact Shopify customer ID relationships are evidence.
// A Shopify-only placeholder has no LINE account and carries this exact ID.
// It may coexist with one real LINE friend without making the latter ambiguous.
// This classification is only for order attribution; never merge or mutate points.
export const linkedIdentityCtes = `
  customer_ids AS (
    SELECT DISTINCT customer_id AS id FROM customers
    WHERE shopify_customer_id_jp = ?1 OR shopify_customer_id_us = ?1
  ),
  friend_ids AS (
    SELECT lp.friend_id AS id FROM loyalty_points lp
      JOIN friends f ON f.id = lp.friend_id WHERE lp.shopify_customer_id = ?1
    UNION
    SELECT cl.line_friend_id AS id FROM customer_links cl
      JOIN friends f ON f.id = cl.line_friend_id WHERE cl.shopify_customer_id = ?1
    UNION
    SELECT f.id FROM customers c JOIN friends f ON f.line_user_id = c.line_user_id
      WHERE c.line_user_id LIKE 'U%'
        AND (c.shopify_customer_id_jp = ?1 OR c.shopify_customer_id_us = ?1)
  ),
  classified AS (
    SELECT f.id, CASE
      WHEN f.line_user_id = 'shopify:' || ?1 AND f.line_account_id IS NULL THEN 'placeholder'
      WHEN substr(f.line_user_id, 1, 1) = 'U' AND length(f.line_user_id) = 33
        AND substr(f.line_user_id, 2) NOT GLOB '*[^0-9a-fA-F]*'
        AND f.line_account_id IS NOT NULL THEN 'line'
      WHEN f.line_user_id LIKE 'shopify:%' THEN 'invalid-placeholder'
      ELSE 'other' END AS kind
    FROM friend_ids JOIN friends f ON f.id = friend_ids.id
  ),
  canonical_friend AS (
    SELECT id FROM classified
    WHERE (SELECT COUNT(*) FROM customer_ids) <= 1
      AND (
        ((SELECT COUNT(*) FROM classified) = 1 AND kind <> 'invalid-placeholder')
        OR (
          (SELECT COUNT(*) FROM classified) = 2 AND kind = 'line'
          AND (SELECT COUNT(*) FROM classified WHERE kind = 'placeholder') = 1
        )
      )
  )`;

export async function resolveLinkedIds(
  db: D1Database,
  shopifyCustomerId: string | null,
): Promise<{ customer_id: string | null; friend_id: string | null }> {
  if (!shopifyCustomerId) return { customer_id: null, friend_id: null };
  const rows = await db.prepare(
    `WITH ${linkedIdentityCtes}
      SELECT 'customer' AS kind, id FROM customer_ids
      UNION ALL
      SELECT 'friend' AS kind, id FROM canonical_friend`,
  ).bind(shopifyCustomerId).all<{ kind: string; id: string }>();
  const customers = rows.results.filter(r => r.kind === 'customer');
  const friends = rows.results.filter(r => r.kind === 'friend');
  return {
    customer_id: customers.length === 1 ? customers[0].id : null,
    friend_id: friends.length === 1 ? friends[0].id : null,
  };
}
