/**
 * Read-only reporting projection. A Shopify-only placeholder is not a LINE
 * user; an exact customer ID can resolve to a real LINE user only if all
 * current evidence agrees. Never use as authorization or a merge instruction.
 */
export const reportingIdentityCtes = (orderPredicate: string) => `
  customer_ids AS (
    SELECT shopify_customer_id_jp AS sid,customer_id FROM customers WHERE COALESCE(shopify_customer_id_jp,'')<>''
  ),
  foreign_ids AS (SELECT DISTINCT shopify_customer_id_us AS sid FROM customers WHERE COALESCE(shopify_customer_id_us,'')<>''),
  customer_counts AS (SELECT sid,COUNT(*) n FROM customer_ids GROUP BY sid),
  friend_ids AS (
    SELECT lp.shopify_customer_id AS sid,f.id FROM loyalty_points lp JOIN friends f ON f.id=lp.friend_id
      WHERE COALESCE(lp.shopify_customer_id,'')<>''
    UNION SELECT cl.shopify_customer_id,f.id FROM customer_links cl JOIN friends f ON f.id=cl.line_friend_id
      WHERE COALESCE(cl.shopify_customer_id,'')<>''
    UNION SELECT ci.sid,f.id FROM customer_ids ci JOIN customers c ON c.customer_id=ci.customer_id
      JOIN friends f ON f.line_user_id=c.line_user_id WHERE c.line_user_id LIKE 'U%'
  ),
  roles AS (
    SELECT fi.sid,fi.id,CASE
      WHEN f.line_user_id='shopify:'||fi.sid AND f.line_account_id IS NULL THEN 'placeholder'
      WHEN length(f.line_user_id)=33 AND substr(f.line_user_id,1,1)='U'
        AND substr(f.line_user_id,2) NOT GLOB '*[^0-9a-fA-F]*' AND f.line_account_id IS NOT NULL THEN 'line'
      ELSE 'other' END AS kind
    FROM friend_ids fi JOIN friends f ON f.id=fi.id
  ),
  reverse_counts AS (SELECT id,COUNT(DISTINCT sid) n FROM roles WHERE kind='line' GROUP BY id),
  friend_counts AS (
    SELECT sid,COUNT(*) n,SUM(kind='line') realn,SUM(kind='placeholder') phn,
       MAX(CASE WHEN kind='line' THEN id END) AS line_id
    FROM roles GROUP BY sid
  ),
  report_orders AS (
    SELECT o.*,
      CASE
        WHEN COALESCE(o.shopify_customer_id,'')='' THEN 'no_shopify_id'
        WHEN foreign_ids.sid IS NOT NULL OR COALESCE(cc.n,0)>1 OR COALESCE(rc.n,0)>1 THEN 'ambiguous'
        WHEN COALESCE(o.customer_id,'')<>'' AND NOT EXISTS(SELECT 1 FROM customer_ids ci WHERE ci.sid=o.shopify_customer_id AND ci.customer_id=o.customer_id) THEN 'conflict'
        WHEN COALESCE(fc.n,0)=0 THEN CASE WHEN o.friend_id IS NULL THEN 'no_evidence' ELSE 'conflict' END
        WHEN fc.n=1 AND fc.phn=1 THEN CASE WHEN o.friend_id IS NULL OR EXISTS(
          SELECT 1 FROM roles r WHERE r.sid=o.shopify_customer_id AND r.id=o.friend_id AND r.kind='placeholder')
          THEN 'placeholder_only' ELSE 'conflict' END
        WHEN fc.realn=1 AND (fc.n=1 OR (fc.n=2 AND fc.phn=1)) THEN
          CASE WHEN o.friend_id IS NULL OR o.friend_id=fc.line_id OR EXISTS(
            SELECT 1 FROM roles r WHERE r.sid=o.shopify_customer_id AND r.id=o.friend_id AND r.kind='placeholder')
            THEN 'confirmed_line' ELSE 'conflict' END
        ELSE 'ambiguous'
      END AS identity_state
    FROM shopify_orders o
    LEFT JOIN foreign_ids ON foreign_ids.sid=o.shopify_customer_id
    LEFT JOIN customer_counts cc ON cc.sid=o.shopify_customer_id
    LEFT JOIN friend_counts fc ON fc.sid=o.shopify_customer_id
    LEFT JOIN reverse_counts rc ON rc.id=fc.line_id
    WHERE ${orderPredicate}
  )`;

/** KPI aggregates use the same eligibility and identity projection. */
export function kpiBarSql(orderPredicate: string) {
  return `WITH params AS (SELECT ? AS today,? AS yesterday,? AS week_start,? AS prev_week_start,? AS month_start,? AS prev_month_start,? AS d90_start),
    ${reportingIdentityCtes(orderPredicate)}, dated AS (
    SELECT *,DATE(processed_at,'+9 hours') AS day FROM report_orders
  ) SELECT COALESCE(SUM(CASE WHEN day=params.today THEN total_price ELSE 0 END),0) today_revenue,
    COALESCE(SUM(day=params.today),0) today_orders,COALESCE(SUM(CASE WHEN day=params.yesterday THEN total_price ELSE 0 END),0) yesterday_revenue,
    COALESCE(SUM(CASE WHEN day>=params.week_start THEN total_price ELSE 0 END),0) week_revenue,COALESCE(SUM(day>=params.week_start),0) week_orders,
    COALESCE(SUM(CASE WHEN day>=params.prev_week_start AND day<params.week_start THEN total_price ELSE 0 END),0) prev_week_revenue,
    COALESCE(SUM(CASE WHEN day>=params.month_start THEN total_price ELSE 0 END),0) month_revenue,COALESCE(SUM(day>=params.month_start),0) month_orders,
    COUNT(DISTINCT CASE WHEN day>=params.month_start THEN NULLIF(trim(shopify_customer_id),'') END) month_customers,
    COALESCE(SUM(CASE WHEN day>=params.month_start AND identity_state='confirmed_line' THEN total_price ELSE 0 END),0) month_line_revenue,
    COALESCE(SUM(CASE WHEN day>=params.prev_month_start AND day<params.month_start THEN total_price ELSE 0 END),0) prev_month_revenue,
    COALESCE(SUM(CASE WHEN day>=params.d90_start THEN total_price ELSE 0 END),0) d90_revenue,COALESCE(SUM(day>=params.d90_start),0) d90_orders
    FROM dated CROSS JOIN params`;
}
