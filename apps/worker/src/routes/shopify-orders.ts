import { isGlobalAdmin, requireFriendScope } from '../middleware/account-access.js';
import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth.js';
import { persistShopifyOrder, getBackfillProgress, updateBackfillProgress, type ShopifyOrderPayload } from '../services/shopify-orders.js';
import { getShopifyAdminToken } from '../utils/shopify-token.js';
import type { Env } from '../index.js';

const shopifyOrders = new Hono<Env>();
shopifyOrders.use('/api/shopify/orders/*', authMiddleware);
const BACKFILL_LIMIT = 20, SHOPIFY_API_VERSION = '2024-10';

import { JP_SHOP, addDays, validDate, jstDate, orderWhere, fetchOrderSnapshot, summarizeOrders, ratio, ORDER_METRIC, period } from '../services/reporting-kpis.js';
import { reportingIdentityCtes, kpiBarSql } from '../services/reporting-identity.js';
import { ledgerReconciliationQuery, reconcileOrders } from '../services/reporting-reconciliation.js';

function reportRange(from: string | undefined, to: string | undefined, shopDomain: string) {
  if ((from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to)) return null;
  return orderWhere(from, to ? addDays(to,1) : undefined, 'o', shopDomain);
}

shopifyOrders.post('/api/shopify/orders/backfill', async (c) => {
  const sd = c.env.SHOPIFY_SHOP_DOMAIN, at = await getShopifyAdminToken(c.env);
  if (!sd || !at) return c.json({ success: false, error: 'Shopify credentials not configured' }, 500);
  const p = await getBackfillProgress(c.env.DB, 'orders');
  const sc = p?.cursor ?? '', tp = p?.total_processed ?? 0;
  await updateBackfillProgress(c.env.DB, 'orders', { status: 'running' });
  const params = new URLSearchParams({ status: 'any', limit: String(BACKFILL_LIMIT), order: 'created_at asc' });
  if (sc) params.set('created_at_min', sc);
  try {
    const res = await fetch(`https://${sd}/admin/api/${SHOPIFY_API_VERSION}/orders.json?${params}`, { headers: { 'X-Shopify-Access-Token': at, 'Content-Type': 'application/json' } });
    if (!res.ok) { const b = await res.text(); await updateBackfillProgress(c.env.DB, 'orders', { status: 'failed', last_error: `${res.status}: ${b.slice(0, 500)}` }); return c.json({ success: false, error: `Shopify ${res.status}: ${b.slice(0, 500)}` }, 502); }
    const data = (await res.json()) as { orders?: ShopifyOrderPayload[] };
    const orders = data.orders ?? [];
    let ins = 0, upd = 0, fail = 0; const fids: string[] = [];
    let maxCA: string | null = null;
    for (const o of orders) { if (o.created_at && (!maxCA || o.created_at > maxCA)) maxCA = o.created_at; }
    for (const o of orders) { try { const r = await persistShopifyOrder(c.env.DB, o, 'backfill', sd); if (r.inserted) ins++; else upd++; } catch { fail++; if (fids.length < 10) fids.push(String(o.id)); } }
    let nc = sc; if (maxCA) { const t = new Date(maxCA).getTime(); if (Number.isFinite(t)) nc = new Date(t + 1000).toISOString(); }
    const done = orders.length < BACKFILL_LIMIT;
    await updateBackfillProgress(c.env.DB, 'orders', { cursor: done ? null : nc, total_processed: tp + ins + upd, status: done ? 'completed' : 'idle', last_error: fail > 0 ? `${fail} failed (sample: ${fids.join(',')})` : null });
    return c.json({ success: true, data: { batch_size: orders.length, inserted: ins, updated: upd, failed: fail, failed_ids: fids, total_processed: tp + ins + upd, next_cursor: done ? null : nc, done } });
  } catch (e) { const msg = e instanceof Error ? e.message : String(e); await updateBackfillProgress(c.env.DB, 'orders', { status: 'failed', last_error: msg }); return c.json({ success: false, error: `Shopify fetch failed: ${msg}` }, 502); }
});
shopifyOrders.get('/api/shopify/orders/backfill/status', async (c) => { const p = await getBackfillProgress(c.env.DB, 'orders'); return c.json({ success: true, data: p ?? { status: 'not_started', total_processed: 0 } }); });
shopifyOrders.post('/api/shopify/orders/backfill/reset', async (c) => { await c.env.DB.prepare(`DELETE FROM shopify_backfill_progress WHERE job_name='orders'`).run(); return c.json({ success: true, data: { reset: true } }); });

shopifyOrders.get('/api/shopify/orders/stats', async (c) => {
  const from=c.req.query('from'),to=c.req.query('to');
  const w=reportRange(from,to,c.env.SHOPIFY_SHOP_DOMAIN??JP_SHOP);
  if(!w) return c.json({success:false,error:'無効な期間'},400);
  const [d1Stats,freshness,token] = await Promise.all([
    c.env.DB.prepare(`WITH ${reportingIdentityCtes(w.sql)}
      SELECT COUNT(*) order_count, COALESCE(SUM(total_price),0) total_revenue,
        COUNT(DISTINCT NULLIF(trim(shopify_customer_id),'')) unique_customers,
        COALESCE(SUM(identity_state='confirmed_line'),0) line_linked_orders,
        COALESCE(SUM(identity_state IN ('conflict','ambiguous','no_shopify_id')),0) line_unverified_orders,
        COALESCE(SUM(CASE WHEN total_price IS NULL OR total_price<0 OR total_price<>CAST(total_price AS INTEGER) THEN 1 ELSE 0 END),0) invalid_amounts
      FROM report_orders`).bind(...w.binds).first<any>(),
    c.env.DB.prepare('SELECT MAX(processed_at) AS latest_processed_at FROM shopify_orders').first<{latest_processed_at:string|null}>(),
    getShopifyAdminToken(c.env).catch(()=>null),
  ]);
  if(!d1Stats || d1Stats.invalid_amounts!==0) return c.json({success:false,error:'注文台帳の金額を確認できません'},503);
  const live=await fetchOrderSnapshot({domain:c.env.SHOPIFY_SHOP_DOMAIN??'',token:token??'',from,endExclusive:to?addDays(to,1):undefined});
  const meta={metric_definition:ORDER_METRIC,d1_latest_processed_at:freshness?.latest_processed_at??null,identity_definition:'exact_current_line_lower_bound'};
  if(live.status==='complete'){
    const s=summarizeOrders(live.orders);
    // Counts and amounts alone cannot validate the identity of each record.
    const difference={orders:Number(d1Stats?.order_count??0)-s.orderCount,revenue:Number(d1Stats?.total_revenue??0)-s.grossSales};
    return c.json({success:true,data:{...meta,order_count:s.orderCount,total_revenue:s.grossSales,unique_customers:s.uniqueCustomers,
      new_customer_orders:null,line_linked_orders:null,line_unverified_orders:null,order_source:'shopify_live',
      d1_aggregate_comparison:{...difference,matched:difference.orders===0&&difference.revenue===0}}});
  }
  return c.json({success:true,data:{...meta,...d1Stats,new_customer_orders:null,order_source:'d1',source_status:live.reason,
    d1_aggregate_comparison:null}});
});

shopifyOrders.get('/api/shopify/orders/timeseries', async (c) => {
  const g=c.req.query('granularity')??'day',rv=c.req.query('range')??'30d';
  const cf=c.req.query('from'),ct=c.req.query('to');
  const today=jstDate(new Date()), dm:Record<string,number>={'7d':7,'30d':30,'90d':90,'180d':180,'1y':365};
  if(!['day','week','month'].includes(g)||((cf||ct)&&(!cf||!ct))||(!cf&&rv!=='all'&&!dm[rv]))
    return c.json({success:false,error:'無効な期間・粒度'},400);
  const fd=cf??(rv==='all'?undefined:addDays(today,1-dm[rv])),td=ct??today;
  const w=reportRange(fd,td,c.env.SHOPIFY_SHOP_DOMAIN??JP_SHOP); if(!w) return c.json({success:false,error:'無効な期間'},400);
  const day="DATE(processed_at,'+9 hours')";
  const bucket=g==='month'?`substr(${day},1,7)`:g==='week'?`strftime('%Y-W%W',${day})`:day;
  const base=`WITH ${reportingIdentityCtes(w.sql)}`;
  const [sr,sm]=await c.env.DB.batch([
    c.env.DB.prepare(`${base} SELECT ${bucket} period,COUNT(*) orders,COALESCE(SUM(total_price),0) revenue,
      COALESCE(SUM(CASE WHEN identity_state='confirmed_line' THEN total_price ELSE 0 END),0) line_revenue,
      COALESCE(SUM(identity_state='confirmed_line'),0) line_orders,COUNT(DISTINCT NULLIF(trim(shopify_customer_id),'')) unique_customers
      FROM report_orders GROUP BY period ORDER BY period`).bind(...w.binds),
    c.env.DB.prepare(`${base} SELECT COUNT(*) total_orders,COALESCE(SUM(total_price),0) total_revenue,
       COALESCE(SUM(CASE WHEN identity_state='confirmed_line' THEN total_price ELSE 0 END),0) line_revenue,
       COUNT(DISTINCT NULLIF(trim(shopify_customer_id),'')) unique_customers FROM report_orders`).bind(...w.binds),
  ]);
  let comparison:any=null;
  if(!cf&&fd&&dm[rv]){
    const prior=orderWhere(addDays(fd,-dm[rv]),fd,'',c.env.SHOPIFY_SHOP_DOMAIN??JP_SHOP);
    const p=await c.env.DB.prepare(`SELECT COALESCE(SUM(total_price),0) prev_total_revenue FROM shopify_orders WHERE ${prior.sql}`).bind(...prior.binds).first<any>();
    const current=Number((sm.results[0] as any)?.total_revenue??0),previous=Number(p?.prev_total_revenue??0);
    comparison={prev_total_revenue:previous,pct_change:previous>0?Number(((current/previous-1)*100).toFixed(1)):null};
  }
  return c.json({success:true,data:{granularity:g,range:rv,from:fd??null,to:td,series:sr.results,summary:sm.results[0],comparison,order_source:'d1',metric_definition:ORDER_METRIC,identity_definition:'exact_current_line_lower_bound'}});
});

shopifyOrders.get('/api/shopify/orders/kpi-bar', async (c) => {
  const today=jstDate(new Date()), tomorrow=addDays(today,1);
  const ws=addDays(today,-((new Date(today+'T00:00:00Z').getUTCDay()+6)%7));
  const ms=today.slice(0,7)+'-01',prevMonth=addDays(ms,-1).slice(0,7)+'-01';
  const priorWeek=addDays(ws,-7),yesterday=addDays(today,-1),d90=addDays(today,-89);
  const w=orderWhere(undefined,tomorrow,'o',c.env.SHOPIFY_SHOP_DOMAIN??JP_SHOP);
  const r=await c.env.DB.prepare(kpiBarSql(w.sql)).bind(today,yesterday,ws,priorWeek,ms,prevMonth,d90,...w.binds).first<any>();
  const pct=(v:number,p:number)=>p>0?Number(((v/p-1)*100).toFixed(1)):null;
  return c.json({success:true,data:{
    today:{revenue:r?.today_revenue??0,orders:r?.today_orders??0,dod_pct:pct(r?.today_revenue??0,r?.yesterday_revenue??0)},
    week:{revenue:r?.week_revenue??0,orders:r?.week_orders??0,wow_pct:pct(r?.week_revenue??0,r?.prev_week_revenue??0)},
    month:{revenue:r?.month_revenue??0,orders:r?.month_orders??0,customers:r?.month_customers??0,line_revenue:r?.month_line_revenue??0,line_share_pct:ratio(r?.month_line_revenue??0,r?.month_revenue??0,1),mom_pct:pct(r?.month_revenue??0,r?.prev_month_revenue??0)},
    d90:{revenue:r?.d90_revenue??0,orders:r?.d90_orders??0},order_source:'d1',metric_definition:ORDER_METRIC,identity_definition:'exact_current_line_lower_bound'
  }});
});

shopifyOrders.get('/api/shopify/orders/products-stats', async (c) => {
  const limit=Number(c.req.query('limit')??20),from=c.req.query('from'),to=c.req.query('to');
  const w=reportRange(from,to,c.env.SHOPIFY_SHOP_DOMAIN??JP_SHOP); if(!w||!Number.isInteger(limit)||limit<1||limit>100) return c.json({success:false,error:'無効な期間・件数'},400);
  const rows=await c.env.DB.prepare(`WITH ${reportingIdentityCtes(w.sql)}
    SELECT oi.title,oi.product_type,COUNT(DISTINCT oi.shopify_order_id) order_count,
    COALESCE(SUM(oi.quantity),0) units_sold,ROUND(COALESCE(SUM(oi.price*oi.quantity),0)) gross_revenue,
    ROUND(COALESCE(SUM(CASE WHEN o.identity_state='confirmed_line' THEN oi.price*oi.quantity ELSE 0 END),0)) line_revenue,
    ROUND(100.0*COALESCE(SUM(CASE WHEN o.identity_state='confirmed_line' THEN oi.price*oi.quantity ELSE 0 END),0)/NULLIF(SUM(oi.price*oi.quantity),0),1) line_share_pct
    FROM shopify_order_items oi JOIN report_orders o ON o.shopify_order_id=oi.shopify_order_id
    GROUP BY oi.title ORDER BY gross_revenue DESC LIMIT ?`).bind(...w.binds,limit).all();
  return c.json({success:true,data:rows.results??[],order_source:'d1',metric_definition:'historical_line_items_before_discounts',identity_definition:'exact_current_line_lower_bound'});
});

// Owner/admin only. Aggregates only. No raw IDs, email, names, updates or merges.
// Explicit bounded, owner/admin-only, read-only audit. Never return raw IDs.
shopifyOrders.get('/api/shopify/orders/reconciliation', async c=>{
  if(!isGlobalAdmin(c)) return c.json({success:false,error:'Forbidden'},403);
  const p=period(c.req.query('from'),c.req.query('to'));
  if(!p||p.endExclusive>addDays(p.start,31)) return c.json({success:false,error:'照合期間は有効な日付で31日以内を指定してください'},400);
  const domain=c.env.SHOPIFY_SHOP_DOMAIN;
  if(!domain||domain.toLowerCase()!==JP_SHOP) return c.json({success:false,error:'対象ショップを確認できません'},503);
  try {
    const token=await getShopifyAdminToken(c.env);
    const q=ledgerReconciliationQuery(p.start,p.endExclusive,domain);
    const [ledger,live]=await Promise.all([
      c.env.DB.prepare(q.sql).bind(...q.binds).all<any>(),
      fetchOrderSnapshot({domain,token:token??'',from:p.start,endExclusive:p.endExclusive}),
    ]);
    if(!ledger.success||live.status!=='complete') return c.json({success:true,data:{period:p,status:'incomplete',reason:!ledger.success?'ledger_unavailable':live.status==='complete'?'ledger_unavailable':live.reason}});
    return c.json({success:true,data:{period:p,...reconcileOrders(ledger.results,live.observedOrders)}});
  } catch {return c.json({success:false,error:'個票照合を完了できません'},503);}
});

shopifyOrders.get('/api/shopify/orders/data-quality', async c=>{
  if(!isGlobalAdmin(c)) return c.json({success:false,error:'Forbidden'},403);
  const w=reportRange(c.req.query('from'),c.req.query('to'),c.env.SHOPIFY_SHOP_DOMAIN??JP_SHOP);
  if(!w) return c.json({success:false,error:'無効な期間'},400);
  const [identity,consent]=await Promise.all([
    c.env.DB.prepare(`WITH ${reportingIdentityCtes(w.sql)}
      SELECT identity_state,COUNT(*) orders,COUNT(DISTINCT NULLIF(trim(shopify_customer_id),'')) shopify_customers,
      COALESCE(SUM(total_price),0) order_total FROM report_orders GROUP BY identity_state ORDER BY identity_state`).bind(...w.binds).all(),
    c.env.DB.prepare(`SELECT (SELECT COUNT(*) FROM email_contacts) consent_rows,
      (SELECT COALESCE(MAX(completed),0) FROM email_sync_state WHERE id=1) sync_completed,
      (SELECT MAX(updated_at) FROM email_sync_state WHERE id=1) sync_updated_at,
      (SELECT COUNT(*) FROM email_contacts WHERE email_state='SUBSCRIBED' AND synced_at>=strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours','-24 hours')
       AND synced_at<=strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')) fresh_subscribed`).first(),
  ]);
  return c.json({success:true,data:{identity:identity.results,consent,identity_definition:'exact_current_line_lower_bound',order_source:'d1',metric_definition:ORDER_METRIC}});
});

// Shopify顧客を手動で紐付けるための検索。メールアドレスまたは顧客IDで候補を返す。
shopifyOrders.get('/api/shopify/orders/customer-search', async (c) => {
  if (!isGlobalAdmin(c)) return c.json({ success: false, error: '管理者権限が必要です' }, 403);
  const query = (c.req.query('query') ?? '').trim();
  if (query.length < 2) return c.json({ success: false, error: 'メールアドレスまたはShopify顧客IDを2文字以上入力してください' }, 400);
  const like = `%${query.replace(/[%_\\]/g, '\\$&')}%`;
  const rows = await c.env.DB.prepare(`SELECT shopify_customer_id, MAX(email) AS email,
    COUNT(*) AS order_count, COALESCE(SUM(total_price),0) AS total_spent,
    MAX(processed_at) AS last_order_at
    FROM shopify_orders
    WHERE shopify_customer_id IS NOT NULL
      AND (shopify_customer_id LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')
    GROUP BY shopify_customer_id
    ORDER BY last_order_at DESC
    LIMIT 20`).bind(like, like).all();
  return c.json({ success: true, data: rows.results ?? [] });
});

// 運用担当者が確認したShopify顧客をLINE友だちへ明示的に紐付ける。
shopifyOrders.post('/api/shopify/orders/customer-summary/:friendId/link', async (c) => {
  if (!isGlobalAdmin(c)) return c.json({ success: false, error: '管理者権限が必要です' }, 403);
  const friendId = c.req.param('friendId');
  const body = await c.req.json<{ shopifyCustomerId?: string }>();
  const shopifyCustomerId = body.shopifyCustomerId?.trim();
  if (!shopifyCustomerId) return c.json({ success: false, error: 'Shopify顧客を選択してください' }, 400);

  const friend = await c.env.DB.prepare(`SELECT id, display_name FROM friends WHERE id=?`).bind(friendId).first<{ id: string; display_name: string | null }>();
  if (!friend) return c.json({ success: false, error: 'LINE顧客が見つかりません' }, 404);
  const candidate = await c.env.DB.prepare(`SELECT shopify_customer_id, MAX(email) AS email
    FROM shopify_orders WHERE shopify_customer_id=? GROUP BY shopify_customer_id`).bind(shopifyCustomerId).first<{ shopify_customer_id: string; email: string | null }>();
  if (!candidate) return c.json({ success: false, error: 'Shopify注文データに存在しない顧客です' }, 404);

  const occupied = await c.env.DB.prepare(`SELECT line_friend_id FROM customer_links WHERE shopify_customer_id=?`).bind(shopifyCustomerId).first<{ line_friend_id: string | null }>();
  if (occupied?.line_friend_id && occupied.line_friend_id !== friendId) return c.json({ success: false, error: 'このShopify顧客は別のLINEユーザーに紐付いています' }, 409);

  const conflict = await c.env.DB.prepare(`SELECT 1 FROM loyalty_points WHERE (friend_id=?1 AND shopify_customer_id IS NOT NULL AND shopify_customer_id<>?2) OR (shopify_customer_id=?2 AND friend_id<>?1)
    UNION ALL SELECT 1 FROM shopify_orders WHERE shopify_customer_id=?2 AND friend_id IS NOT NULL AND friend_id<>?1 LIMIT 1`).bind(friendId, shopifyCustomerId).first();
  if (conflict) return c.json({ success: false, error: '既存紐付けと矛盾しています。変更は確認が必要です' }, 409);
  const existing = await c.env.DB.prepare(`SELECT id, shopify_customer_id FROM customer_links WHERE line_friend_id=?`).bind(friendId).first<{ id: string; shopify_customer_id: string | null }>();
  if (existing?.shopify_customer_id && existing.shopify_customer_id !== shopifyCustomerId) return c.json({ success: false, error: '既存紐付けの変更は確認が必要です' }, 409);
  if (existing) {
    await c.env.DB.prepare(`UPDATE customer_links SET shopify_customer_id=?, email=?, display_name=?, updated_at=strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours') WHERE id=?`)
      .bind(shopifyCustomerId, candidate.email, friend.display_name, existing.id).run();
  } else {
    await c.env.DB.prepare(`INSERT INTO customer_links (id, line_friend_id, email, shopify_customer_id, display_name) VALUES (?, ?, ?, ?, ?)`)
      .bind(crypto.randomUUID(), friendId, candidate.email, shopifyCustomerId, friend.display_name).run();
  }
  // 既存注文も明示的な紐付けとして更新し、購入履歴・売上集計で同じ関係を利用する。
  await c.env.DB.prepare(`UPDATE shopify_orders SET friend_id=? WHERE shopify_customer_id=? AND friend_id IS NULL`).bind(friendId, shopifyCustomerId).run();
  return c.json({ success: true, data: { friendId, shopifyCustomerId, email: candidate.email } });
});

// 顧客情報パネルの購入履歴
shopifyOrders.get('/api/shopify/orders/customer-summary/:friendId', async (c) => {
  const friendId = c.req.param('friendId');
  try {
    const denied = await requireFriendScope(c, friendId);
    if (denied) return denied;
    const manualLink = await c.env.DB.prepare(`SELECT shopify_customer_id FROM customer_links WHERE line_friend_id=?`).bind(friendId).first<{shopify_customer_id:string|null}>();
    const lp = await c.env.DB.prepare(`SELECT shopify_customer_id FROM loyalty_points WHERE friend_id=?`).bind(friendId).first<{shopify_customer_id:string|null}>();
    const scId = manualLink?.shopify_customer_id && lp?.shopify_customer_id && manualLink.shopify_customer_id !== lp.shopify_customer_id
      ? null : manualLink?.shopify_customer_id ?? lp?.shopify_customer_id ?? null;

    let where = `friend_id = ?`;
    const binds: (string|null)[] = [friendId];
    if (scId) { where += ` OR (friend_id IS NULL AND shopify_customer_id = ?)`; binds.push(scId); }
    // メールの一致だけで別顧客の購入履歴を表示しない。

    const summary = await c.env.DB.prepare(`SELECT COUNT(*) AS total_orders, COALESCE(SUM(total_price),0) AS total_spent, MIN(processed_at) AS first_order_at, MAX(processed_at) AS last_order_at, COALESCE(SUM(CASE WHEN cancelled_at IS NULL THEN 1 ELSE 0 END),0) AS completed_orders FROM shopify_orders WHERE ${where}`).bind(...binds).first();
    const recentItems = await c.env.DB.prepare(`SELECT oi.title, oi.quantity, oi.price, o.processed_at, oi.shopify_order_id FROM shopify_order_items oi JOIN shopify_orders o ON o.shopify_order_id=oi.shopify_order_id WHERE ${where} ORDER BY o.processed_at DESC LIMIT 5`).bind(...binds).all();
    return c.json({ success: true, data: { summary: summary ?? { total_orders: 0, total_spent: 0, first_order_at: null, last_order_at: null, completed_orders: 0 }, recent_items: recentItems.results ?? [], linked_shopify_customer_id: scId } });
  } catch (e) { return c.json({ success: false, error: String(e) }); }
});

export { shopifyOrders };


