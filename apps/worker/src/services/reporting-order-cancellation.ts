/**
 * Reporting-only cancellation projection from an already authenticated Shopify
 * orders/cancelled event. Never inserts an order, changes money, merges identities
 * or invokes loyalty/notification logic. An absent row is a reconciliation gap.
 */
export const JP_REPORT_STORE='yasuhide-koizumi.myshopify.com';
export const CANCELLATION_UPDATE_SQL=`
UPDATE shopify_orders
SET cancelled_at=COALESCE(NULLIF(cancelled_at,''),?),
    financial_status=CASE
      WHEN lower(COALESCE(financial_status,'')) IN ('refunded','voided') THEN financial_status
      WHEN ? IN ('refunded','voided') THEN ?
      ELSE financial_status END
WHERE shopify_order_id=? AND lower(shop_domain)=lower(?)`;

export function cancellationProjection(order: {id?:unknown;cancelled_at?:unknown;financial_status?:unknown}, receivedShop: string|undefined, configuredShop: string|undefined) {
  if(!receivedShop||receivedShop.toLowerCase()!==JP_REPORT_STORE||configuredShop?.toLowerCase()!==JP_REPORT_STORE)return null;
  if(typeof order.id==='number'&&!Number.isSafeInteger(order.id))return null;
  if(typeof order.id!=='number'&&typeof order.id!=='string')return null;
  const id=String(order.id);
  if(!/^\d+$/.test(id)||typeof order.cancelled_at!=='string'||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(order.cancelled_at)||
    !Number.isFinite(Date.parse(order.cancelled_at)))return null;
  const status=String(order.financial_status??'').toLowerCase();
  return {binds:[order.cancelled_at,status,status,id,JP_REPORT_STORE]};
}

export async function markReportingCancellation(db:D1Database,order:{id?:unknown;cancelled_at?:unknown;financial_status?:unknown}, receivedShop:string|undefined, configuredShop:string|undefined){
  const p=cancellationProjection(order,receivedShop,configuredShop);
  if(!p)return 'unverified' as const;
  const r=await db.prepare(CANCELLATION_UPDATE_SQL).bind(...p.binds).run();
  if(!r.success)throw new Error('reporting_cancellation_update_failed');
  return (r.meta.changes??0)>0?'updated' as const:'no_existing_order' as const;
}
