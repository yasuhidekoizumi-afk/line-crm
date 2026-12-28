/**
 * 顧客ジャーニー BI ルート
 *
 * - POST /api/customer-journey/recompute  — 全件リビルド
 * - GET  /api/customer-journey/funnel     — 2回目購入ファネル（コホート横断）
 * - GET  /api/customer-journey/cohort     — コホート別 2回目購入率（月別マトリクス）
 * - GET  /api/customer-journey/segment    — LINE連携 × 経過日数 × 昇格率
 *
 * 認証: Bearer API_KEY
 */

import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth.js';
import { recomputeCustomerJourney } from '../services/customer-journey.js';
import { JP_SHOP, orderWhere, jstDate, validDate } from '../services/reporting-kpis.js';
import { matureCohortSql, COHORT_DEFINITION } from '../services/reporting-cohort.js';
import type { Env } from '../index.js';

const customerJourney = new Hono<Env>();

customerJourney.use('/api/customer-journey/*', authMiddleware);

// ─── 全件リビルド ───────────────────────────────────
customerJourney.post('/api/customer-journey/recompute', async (c) => {
  try {
    const result = await recomputeCustomerJourney(c.env.DB);
    return c.json({ success: true, data: result });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[customer-journey/recompute] failed:', e);
    return c.json({ success: false, error: msg }, 500);
  }
});

// ─── 2回目購入ファネル（全期間サマリ）
// 結果: 初回購入者総数 / 2回目到達数 / LINE連携あり vs なし の昇格率
customerJourney.get('/api/customer-journey/funnel', async (c) => {
  const from = c.req.query('from'); // YYYY-MM-DD
  const to = c.req.query('to');

  let where = '1=1';
  const binds: string[] = [];
  if (from) { where += ' AND first_order_at >= ?'; binds.push(from); }
  if (to)   { where += ' AND first_order_at < ?'; binds.push(to); }

  const stats = await c.env.DB
    .prepare(
      `WITH customer_line_by_shopify AS (
         SELECT
           shopify_customer_id_jp AS shopify_customer_id,
           MAX(CASE WHEN line_user_id LIKE 'U%' THEN 1 ELSE 0 END) AS has_customer_line
         FROM customers
         WHERE shopify_customer_id_jp IS NOT NULL
         GROUP BY shopify_customer_id_jp
       ), customer_line_by_customer AS (
         SELECT
           customer_id,
           MAX(CASE WHEN line_user_id LIKE 'U%' THEN 1 ELSE 0 END) AS has_customer_line
         FROM customers
         WHERE customer_id IS NOT NULL
         GROUP BY customer_id
       ), customer_line_by_email AS (
         SELECT
           LOWER(email) AS email_norm,
           MAX(CASE WHEN line_user_id LIKE 'U%' THEN 1 ELSE 0 END) AS has_customer_line
         FROM customers
         WHERE email IS NOT NULL AND email <> ''
         GROUP BY LOWER(email)
       ), base AS (
         SELECT
           customer_journey.*,
           CASE
             WHEN (f.line_user_id LIKE 'U%')
               OR COALESCE(cls.has_customer_line, 0) = 1
               OR COALESCE(clc.has_customer_line, 0) = 1
               OR COALESCE(cle.has_customer_line, 0) = 1 THEN 1
             ELSE 0
           END AS has_line_link
         FROM customer_journey
         LEFT JOIN shopify_orders first_order ON first_order.shopify_order_id = customer_journey.first_order_id
         LEFT JOIN friends f ON f.id = customer_journey.friend_id
         LEFT JOIN customer_line_by_shopify cls ON cls.shopify_customer_id = customer_journey.shopify_customer_id
         LEFT JOIN customer_line_by_customer clc ON clc.customer_id = customer_journey.customer_id
         LEFT JOIN customer_line_by_email cle ON cle.email_norm = LOWER(first_order.email)
         WHERE ${where}
       )
       SELECT
         CASE WHEN has_line_link = 1 THEN 'LINE連携あり' ELSE 'LINE連携なし' END AS segment,
         COUNT(*) AS first_order_customers,
         SUM(CASE WHEN second_order_at IS NOT NULL THEN 1 ELSE 0 END) AS repeat_customers,
         ROUND(100.0 * SUM(CASE WHEN second_order_at IS NOT NULL THEN 1 ELSE 0 END) / COUNT(*), 1) AS repeat_rate_pct,
         SUM(CASE WHEN days_to_second <= 7 THEN 1 ELSE 0 END) AS repeat_within_7d,
         SUM(CASE WHEN days_to_second <= 30 THEN 1 ELSE 0 END) AS repeat_within_30d,
         SUM(CASE WHEN days_to_second <= 90 THEN 1 ELSE 0 END) AS repeat_within_90d,
         ROUND(AVG(days_to_second), 1) AS avg_days_to_second,
         ROUND(SUM(total_revenue) / COUNT(*)) AS ltv
       FROM base
       GROUP BY segment
       ORDER BY segment DESC`,
    )
    .bind(...binds)
    .all();

  return c.json({ success: true, data: stats.results ?? [] });
});

// ─── LINE母集団サマリー ────────────────────────────────
// F2ファネルは「期間内の初回購入者」だけを見るため、/customers の全体LINE連携数とは母集団が異なる。
// このAPIでは、全体LINE連携顧客 / 期間内購入者全体 / 期間内初回購入者を並べて返し、誤読を防ぐ。
customerJourney.get('/api/customer-journey/line-overview', async (c) => {
  const from = c.req.query('from'); // YYYY-MM-DD
  const to = c.req.query('to');

  let orderWhere = `o.cancelled_at IS NULL
    AND (o.financial_status IS NULL OR o.financial_status NOT IN ('refunded','voided'))
    AND o.shopify_customer_id IS NOT NULL`;
  const orderBinds: string[] = [];
  if (from) { orderWhere += ` AND o.processed_at >= ?`; orderBinds.push(from); }
  if (to)   { orderWhere += ` AND o.processed_at < ?`;  orderBinds.push(to); }

  let firstWhere = '1=1';
  const firstBinds: string[] = [];
  if (from) { firstWhere += ' AND cj.first_order_at >= ?'; firstBinds.push(from); }
  if (to)   { firstWhere += ' AND cj.first_order_at < ?';  firstBinds.push(to); }

  const row = await c.env.DB
    .prepare(
      `WITH customer_totals AS (
         SELECT
           COUNT(*) AS total_customers,
           SUM(CASE WHEN line_user_id LIKE 'U%' THEN 1 ELSE 0 END) AS total_line_customers
         FROM customers
       ), customer_line_by_shopify AS (
         SELECT
           shopify_customer_id_jp AS shopify_customer_id,
           MAX(CASE WHEN line_user_id LIKE 'U%' THEN 1 ELSE 0 END) AS has_customer_line
         FROM customers
         WHERE shopify_customer_id_jp IS NOT NULL
         GROUP BY shopify_customer_id_jp
       ), customer_line_by_customer AS (
         SELECT
           customer_id,
           MAX(CASE WHEN line_user_id LIKE 'U%' THEN 1 ELSE 0 END) AS has_customer_line
         FROM customers
         WHERE customer_id IS NOT NULL
         GROUP BY customer_id
       ), customer_line_by_email AS (
         SELECT
           LOWER(email) AS email_norm,
           MAX(CASE WHEN line_user_id LIKE 'U%' THEN 1 ELSE 0 END) AS has_customer_line
         FROM customers
         WHERE email IS NOT NULL AND email <> ''
         GROUP BY LOWER(email)
       ), period_purchasers AS (
         SELECT
           o.shopify_customer_id,
           MAX(o.customer_id) AS customer_id,
           MAX(o.friend_id) AS friend_id,
           LOWER(MIN(o.email)) AS email_norm,
           COUNT(*) AS orders
         FROM shopify_orders o
         WHERE ${orderWhere}
         GROUP BY o.shopify_customer_id
       ), period_purchaser_base AS (
         SELECT
           p.*,
           CASE
             WHEN (f.line_user_id LIKE 'U%')
               OR COALESCE(cls.has_customer_line, 0) = 1
               OR COALESCE(clc.has_customer_line, 0) = 1
               OR COALESCE(cle.has_customer_line, 0) = 1 THEN 1
             ELSE 0
           END AS has_line_link
         FROM period_purchasers p
         LEFT JOIN friends f ON f.id = p.friend_id
         LEFT JOIN customer_line_by_shopify cls ON cls.shopify_customer_id = p.shopify_customer_id
         LEFT JOIN customer_line_by_customer clc ON clc.customer_id = p.customer_id
         LEFT JOIN customer_line_by_email cle ON cle.email_norm = p.email_norm
       ), first_buyers AS (
         SELECT
           cj.shopify_customer_id,
           cj.customer_id,
           cj.friend_id,
           LOWER(first_order.email) AS email_norm,
           cj.second_order_at
         FROM customer_journey cj
         LEFT JOIN shopify_orders first_order ON first_order.shopify_order_id = cj.first_order_id
         WHERE ${firstWhere}
       ), first_buyer_base AS (
         SELECT
           fb.*,
           CASE
             WHEN (f.line_user_id LIKE 'U%')
               OR COALESCE(cls.has_customer_line, 0) = 1
               OR COALESCE(clc.has_customer_line, 0) = 1
               OR COALESCE(cle.has_customer_line, 0) = 1 THEN 1
             ELSE 0
           END AS has_line_link
         FROM first_buyers fb
         LEFT JOIN friends f ON f.id = fb.friend_id
         LEFT JOIN customer_line_by_shopify cls ON cls.shopify_customer_id = fb.shopify_customer_id
         LEFT JOIN customer_line_by_customer clc ON clc.customer_id = fb.customer_id
         LEFT JOIN customer_line_by_email cle ON cle.email_norm = fb.email_norm
       )
       SELECT
         ct.total_customers,
         ct.total_line_customers,
         ROUND(100.0 * ct.total_line_customers / NULLIF(ct.total_customers, 0), 1) AS total_line_rate_pct,
         (SELECT COUNT(*) FROM period_purchasers) AS period_purchasers,
         (SELECT COALESCE(SUM(orders), 0) FROM period_purchasers) AS period_orders,
         (SELECT COALESCE(SUM(has_line_link), 0) FROM period_purchaser_base) AS period_line_purchasers,
         (SELECT ROUND(100.0 * COALESCE(SUM(has_line_link), 0) / NULLIF(COUNT(*), 0), 1) FROM period_purchaser_base) AS period_line_purchaser_rate_pct,
         (SELECT COUNT(*) FROM first_buyer_base) AS first_order_customers,
         (SELECT COALESCE(SUM(has_line_link), 0) FROM first_buyer_base) AS first_order_line_customers,
         (SELECT ROUND(100.0 * COALESCE(SUM(has_line_link), 0) / NULLIF(COUNT(*), 0), 1) FROM first_buyer_base) AS first_order_line_rate_pct,
         (SELECT COALESCE(SUM(CASE WHEN second_order_at IS NOT NULL THEN 1 ELSE 0 END), 0) FROM first_buyer_base) AS first_order_repeat_customers
       FROM customer_totals ct`,
    )
    .bind(...orderBinds, ...firstBinds)
    .first();

  return c.json({ success: true, data: row });
});


// ─── コホート別 2回目購入率（月別マトリクス）
// Read-only, fixed-observation-window cohort. The old materialized journey
// and the recompute POST remain isolated from this reporting view.
customerJourney.get('/api/customer-journey/mature-cohort', async c=>{
  const from=c.req.query('from'),to=c.req.query('to');
  if(!from||!to||!/^\d{4}-\d{2}$/.test(from)||!/^\d{4}-\d{2}$/.test(to)||
    !validDate(from+'-01')||!validDate(to+'-01')||from>to) return c.json({success:false,error:'年月の範囲が無効です'},400);
  const months=(Number(to.slice(0,4))-Number(from.slice(0,4)))*12+Number(to.slice(5))-Number(from.slice(5))+1;
  if(months>36)return c.json({success:false,error:'集計対象は36か月以内にしてください'},400);
  const domain=c.env.SHOPIFY_SHOP_DOMAIN??JP_SHOP;
  if(domain.toLowerCase()!==JP_SHOP)return c.json({success:false,error:'対象ショップを確認できません'},503);
  // Use complete JST dates only. Older order history may be missing; "first"
  // means first observed eligible order, not necessarily first-ever purchase.
  const cutoff=jstDate(new Date());
  const w=orderWhere(undefined,cutoff,'o',domain);
  const results=await c.env.DB.prepare(matureCohortSql(w.sql)).bind(...w.binds,cutoff+'T00:00:00+09:00',from,to).all();
  if(!results.success)return c.json({success:false,error:'集計できません'},503);
  return c.json({success:true,data:{rows:results.results,cutoffExclusiveJst:cutoff,metricDefinition:COHORT_DEFINITION,source:'d1_provisional',historicalCompleteness:'unverified'}});
});

customerJourney.get('/api/customer-journey/cohort', async (c) => {
  const from = c.req.query('from');
  const to = c.req.query('to');

  let where = '1=1';
  const binds: string[] = [];
  if (from) { where += " AND cohort_month >= ?"; binds.push(from.slice(0, 7)); }
  if (to)   { where += " AND cohort_month <= ?"; binds.push(to.slice(0, 7)); }

  const cohorts = await c.env.DB
    .prepare(
      `WITH customer_line_by_shopify AS (
         SELECT
           shopify_customer_id_jp AS shopify_customer_id,
           MAX(CASE WHEN line_user_id LIKE 'U%' THEN 1 ELSE 0 END) AS has_customer_line
         FROM customers
         WHERE shopify_customer_id_jp IS NOT NULL
         GROUP BY shopify_customer_id_jp
       ), customer_line_by_customer AS (
         SELECT
           customer_id,
           MAX(CASE WHEN line_user_id LIKE 'U%' THEN 1 ELSE 0 END) AS has_customer_line
         FROM customers
         WHERE customer_id IS NOT NULL
         GROUP BY customer_id
       ), customer_line_by_email AS (
         SELECT
           LOWER(email) AS email_norm,
           MAX(CASE WHEN line_user_id LIKE 'U%' THEN 1 ELSE 0 END) AS has_customer_line
         FROM customers
         WHERE email IS NOT NULL AND email <> ''
         GROUP BY LOWER(email)
       ), base AS (
         SELECT
           customer_journey.*,
           CASE
             WHEN (f.line_user_id LIKE 'U%')
               OR COALESCE(cls.has_customer_line, 0) = 1
               OR COALESCE(clc.has_customer_line, 0) = 1
               OR COALESCE(cle.has_customer_line, 0) = 1 THEN 1
             ELSE 0
           END AS has_line_link
         FROM customer_journey
         LEFT JOIN shopify_orders first_order ON first_order.shopify_order_id = customer_journey.first_order_id
         LEFT JOIN friends f ON f.id = customer_journey.friend_id
         LEFT JOIN customer_line_by_shopify cls ON cls.shopify_customer_id = customer_journey.shopify_customer_id
         LEFT JOIN customer_line_by_customer clc ON clc.customer_id = customer_journey.customer_id
         LEFT JOIN customer_line_by_email cle ON cle.email_norm = LOWER(first_order.email)
         WHERE ${where}
       )
       SELECT
         cohort_month,
         COUNT(*) AS first_order_customers,
         SUM(CASE WHEN second_order_at IS NOT NULL THEN 1 ELSE 0 END) AS repeat_customers,
         ROUND(100.0 * SUM(CASE WHEN second_order_at IS NOT NULL THEN 1 ELSE 0 END) / COUNT(*), 1) AS repeat_rate_pct,
         SUM(CASE WHEN has_line_link = 1 THEN 1 ELSE 0 END) AS line_linked_customers,
         ROUND(100.0 * SUM(CASE WHEN has_line_link = 1 THEN 1 ELSE 0 END) / COUNT(*), 1) AS line_link_rate_pct,
         SUM(CASE WHEN has_line_link = 1 AND second_order_at IS NOT NULL THEN 1 ELSE 0 END) AS line_repeat_customers,
         ROUND(100.0 * SUM(CASE WHEN has_line_link = 1 AND second_order_at IS NOT NULL THEN 1 ELSE 0 END)
               / NULLIF(SUM(CASE WHEN has_line_link = 1 THEN 1 ELSE 0 END), 0), 1) AS line_repeat_rate_pct,
         SUM(CASE WHEN has_line_link = 0 AND second_order_at IS NOT NULL THEN 1 ELSE 0 END) AS noline_repeat_customers,
         ROUND(100.0 * SUM(CASE WHEN has_line_link = 0 AND second_order_at IS NOT NULL THEN 1 ELSE 0 END)
               / NULLIF(SUM(CASE WHEN has_line_link = 0 THEN 1 ELSE 0 END), 0), 1) AS noline_repeat_rate_pct
       FROM base
       GROUP BY cohort_month
       ORDER BY cohort_month`,
    )
    .bind(...binds)
    .all();

  return c.json({ success: true, data: cohorts.results ?? [] });
});

// ─── 流入チャネル別 売上（landing_site UTM ベース）
// utm_source / utm_medium を解析して email / line / tiktok / meta / google / other に分類
customerJourney.get('/api/customer-journey/traffic-source', async (c) => {
  const from = c.req.query('from');
  const to = c.req.query('to');

  let where = `cancelled_at IS NULL AND (financial_status IS NULL OR financial_status NOT IN ('refunded','voided'))`;
  const binds: string[] = [];
  if (from) { where += ` AND processed_at >= ?`; binds.push(from); }
  if (to)   { where += ` AND processed_at < ?`;  binds.push(to); }

  const rows = await c.env.DB
    .prepare(
      `SELECT
         CASE
           -- 1) UTMが明示されている場合
           WHEN LOWER(landing_site) LIKE '%utm_source=email%'
             OR LOWER(landing_site) LIKE '%utm_source=shopify_email%'
             OR LOWER(landing_site) LIKE '%utm_medium=email%' THEN 'email'
           WHEN LOWER(landing_site) LIKE '%utm_source=line&%'
             OR LOWER(landing_site) LIKE '%utm_source=line %'
             OR LOWER(landing_site) LIKE '%utm_source=line'
             OR LOWER(landing_site) LIKE '%utm_medium=line&%'
             OR LOWER(landing_site) LIKE '%utm_medium=richmenu%' THEN 'line'
           WHEN LOWER(landing_site) LIKE '%utm_source=tiktok%' THEN 'tiktok'
           WHEN LOWER(landing_site) LIKE '%utm_source=ig&%'
             OR LOWER(landing_site) LIKE '%utm_source=ig %'
             OR LOWER(landing_site) LIKE '%utm_source=ig'
             OR LOWER(landing_site) LIKE '%utm_source=fb&%'
             OR LOWER(landing_site) LIKE '%utm_source=fb %'
             OR LOWER(landing_site) LIKE '%utm_source=fb'
             OR LOWER(landing_site) LIKE '%utm_source=facebook%'
             OR LOWER(landing_site) LIKE '%utm_source=instagram%'
             OR LOWER(landing_site) LIKE '%utm_source=meta%'
             OR LOWER(landing_site) LIKE '%fbclid=%' THEN 'meta'
           WHEN LOWER(landing_site) LIKE '%utm_source=google%'
             OR LOWER(landing_site) LIKE '%utm_source=adwords%'
             OR LOWER(landing_site) LIKE '%gclid=%' THEN 'google'
           WHEN LOWER(landing_site) LIKE '%utm_source=yotpo%' THEN 'yotpo'
           WHEN LOWER(landing_site) LIKE '%utm_source=flyer%'
             OR LOWER(landing_site) LIKE '%utm_source=pamphlet%' THEN 'offline'
           WHEN landing_site LIKE '%utm%' THEN 'other_utm'

           -- 2) source_name で TikTok Shop / 定期便を判定（landing_site が無い時の主要ソース）
           WHEN LOWER(source_name) = 'tiktok' THEN 'tiktok_shop'
           WHEN LOWER(source_name) LIKE 'subscription%' THEN 'subscription'

           -- 3) referring_site フォールバック（UTM無し・直接アクセス系）
           WHEN LOWER(referring_site) LIKE '%instagram.com%'
             OR LOWER(referring_site) LIKE '%facebook.com%'
             OR LOWER(referring_site) LIKE '%fbcdn%' THEN 'meta_organic'
           WHEN LOWER(referring_site) LIKE '%line.naver%'
             OR LOWER(referring_site) LIKE '%line.android%'
             OR LOWER(referring_site) LIKE '%line.me%' THEN 'line_organic'
           WHEN LOWER(referring_site) LIKE '%mail.google.com%'
             OR LOWER(referring_site) LIKE '%android.gm%' THEN 'gmail'
           WHEN LOWER(referring_site) LIKE '%google.com%'
             OR LOWER(referring_site) LIKE '%google.co.jp%' THEN 'google_organic'
           WHEN LOWER(referring_site) LIKE '%yahoo.co.jp%'
             OR LOWER(referring_site) LIKE '%bing.com%'
             OR LOWER(referring_site) LIKE '%duckduckgo%' THEN 'search_organic'
           WHEN LOWER(referring_site) LIKE '%shop.app%'
             OR LOWER(referring_site) LIKE '%pay.shopify%' THEN 'shop_pay'
           WHEN LOWER(referring_site) LIKE '%oryzae.shop%'
             OR LOWER(referring_site) LIKE '%oryzae.site%' THEN 'direct_self'

           -- 4) landing_site があるが referrer も無い → 直接アクセス（ブックマーク等）
           WHEN landing_site IS NOT NULL AND landing_site != '' THEN 'direct'

           -- 5) 全て不明
           ELSE 'unknown'
         END AS source,
         COUNT(*) AS orders,
         COUNT(DISTINCT shopify_customer_id) AS unique_customers,
         COALESCE(ROUND(SUM(total_price)), 0) AS revenue,
         COALESCE(ROUND(SUM(CASE WHEN customer_orders_count = 1 THEN total_price ELSE 0 END)), 0) AS new_customer_revenue,
         COALESCE(SUM(CASE WHEN customer_orders_count = 1 THEN 1 ELSE 0 END), 0) AS new_customer_orders,
         COALESCE(SUM(CASE WHEN friend_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS line_linked_orders,
         COALESCE(ROUND(SUM(total_price) / NULLIF(COUNT(*), 0)), 0) AS aov,
         COALESCE(ROUND(SUM(total_price) / NULLIF(COUNT(DISTINCT shopify_customer_id), 0)), 0) AS revenue_per_customer
       FROM shopify_orders
       WHERE ${where}
       GROUP BY source
       ORDER BY revenue DESC`,
    )
    .bind(...binds)
    .all();

  return c.json({ success: true, data: rows.results ?? [] });
});

// ─── チャネルマトリクス（LINE × Email 4象限）
customerJourney.get('/api/customer-journey/channel-matrix', async (c) => {
  const from = c.req.query('from');
  const to = c.req.query('to');

  let where = `o.cancelled_at IS NULL
    AND (o.financial_status IS NULL OR o.financial_status NOT IN ('refunded','voided'))
    AND o.shopify_customer_id IS NOT NULL`;
  const binds: string[] = [];
  if (from) { where += ` AND o.processed_at >= ?`; binds.push(from); }
  if (to)   { where += ` AND o.processed_at < ?`;  binds.push(to); }

  const rows = await c.env.DB
    .prepare(
      `SELECT
         CASE WHEN o.friend_id IS NOT NULL THEN 1 ELSE 0 END AS line_linked,
         CASE WHEN c.subscribed_email = 1 THEN 1 ELSE 0 END AS email_subscribed,
         COUNT(DISTINCT o.shopify_customer_id) AS customers,
         COUNT(*) AS orders,
         COALESCE(ROUND(SUM(o.total_price)), 0) AS revenue,
         COALESCE(ROUND(SUM(o.total_price) / NULLIF(COUNT(DISTINCT o.shopify_customer_id), 0)), 0) AS ltv,
         COALESCE(ROUND(SUM(o.total_price) / NULLIF(COUNT(*), 0)), 0) AS aov
       FROM shopify_orders o
       LEFT JOIN customers c ON c.customer_id = o.customer_id
       WHERE ${where}
       GROUP BY line_linked, email_subscribed
       ORDER BY ltv DESC`,
    )
    .bind(...binds)
    .all();

  return c.json({ success: true, data: rows.results ?? [] });
});

// ─── セグメント別 (LINE連携・ロイヤルティランク・経過日数バケット)
customerJourney.get('/api/customer-journey/segment', async (c) => {
  const stats = await c.env.DB
    .prepare(
      `SELECT
         COALESCE(current_loyalty_rank, '未連携') AS rank,
         COUNT(*) AS first_order_customers,
         SUM(CASE WHEN second_order_at IS NOT NULL THEN 1 ELSE 0 END) AS repeat_customers,
         ROUND(100.0 * SUM(CASE WHEN second_order_at IS NOT NULL THEN 1 ELSE 0 END) / COUNT(*), 1) AS repeat_rate_pct,
         SUM(CASE WHEN days_to_second BETWEEN 0 AND 7 THEN 1 ELSE 0 END) AS within_7d,
         SUM(CASE WHEN days_to_second BETWEEN 8 AND 30 THEN 1 ELSE 0 END) AS within_30d,
         SUM(CASE WHEN days_to_second BETWEEN 31 AND 90 THEN 1 ELSE 0 END) AS within_90d,
         SUM(CASE WHEN days_to_second > 90 THEN 1 ELSE 0 END) AS over_90d,
         ROUND(AVG(days_to_second), 1) AS avg_days_to_second,
         ROUND(SUM(total_revenue) / COUNT(*)) AS ltv,
         ROUND(AVG(total_orders), 2) AS avg_total_orders
       FROM customer_journey
       GROUP BY rank
       ORDER BY ltv DESC`,
    )
    .all();

  return c.json({ success: true, data: stats.results ?? [] });
});

// ─── ダッシュボード用: 配信可能F1・直近ブロック率 ─────────────────
// 毎朝の「今日何を見るか」用の軽量集計。重いようであれば日次Cronでキャッシュ化する。
customerJourney.get('/api/customer-journey/overview-now', async (c) => {
  // 配信可能F1 = 実UID保持 && フォロー中（LINE配信が実際に届く母数）
  const sendableF1 = await c.env.DB
    .prepare(
      `SELECT COUNT(*) AS n
       FROM customer_journey cj
       JOIN friends f ON f.id = cj.friend_id
       WHERE f.line_user_id LIKE 'U%' AND f.is_following = 1`,
    )
    .first<{ n: number }>();

  // 直近30日のブロック率（配信別の率の平均ではなく、期間内unfollow ÷ 期間内配信成功総数）
  const blockStats = await c.env.DB
    .prepare(
      `SELECT
         COALESCE(SUM(e.unf), 0) AS unfollows,
         COALESCE((SELECT SUM(success_count) FROM broadcasts
                   WHERE status = 'sent' AND sent_at >= strftime('%Y-%m-%dT%H:%M:%f','now','-30 days','+9 hours')), 0) AS sent
       FROM (
         SELECT COUNT(*) AS unf FROM line_follow_events
         WHERE event_type = 'unfollow'
           AND created_at >= strftime('%Y-%m-%dT%H:%M:%f','now','-30 days','+9 hours')
       ) e`,
    )
    .first<{ unfollows: number; sent: number }>();

  return c.json({
    success: true,
    data: {
      sendableF1: sendableF1?.n ?? 0,
      // 配信済みのない期間は null（0%と表示しない）
      blockRate30dPct: blockStats && blockStats.sent > 0
        ? Math.round((10000 * blockStats.unfollows) / blockStats.sent) / 100
        : null,
      unfollows30d: blockStats?.unfollows ?? 0,
    },
  });
});

export { customerJourney };

