import { includedOrder, jstDate, money, type ReportOrder } from './reporting-kpis.ts';

// The comparison uses only order IDs and aggregate counters internally. Never
// emit IDs, emails, names, addresses, raw payloads, or customer records.
export const RECONCILIATION_LIMIT = 5000;
export const RECONCILIATION_DEFINITION = 'order_id_snapshot_v2';
type LedgerOrder = {
  shopify_order_id: string; processed_at: string; currency: string;
  cancelled_at: string | null; financial_status: string | null;
  total_price: number|string|null; total_discounts: number|string|null;
  shopify_customer_id: string|null; known_test: number;
};
type AuditRow = {
  id: string; day: string; instant: number; eligible: boolean; cancellation: boolean;
  status: string; test: boolean|null; amount: number|null; discount: number|null; customerId: string|null;
};
function exactId(x: unknown): string|null {
  if(typeof x==='number' && !Number.isSafeInteger(x)) return null;
  if(typeof x!=='string' && typeof x!=='number') return null;
  const s=String(x);
  return /^\d+$/.test(s) ? s : null;
}
function status(x: unknown) {return String(x??'').toLowerCase();}
function uniqueRows(rows: AuditRow[]): Map<string,AuditRow>|null {
  const m=new Map<string,AuditRow>();
  for(const row of rows) {
    if(!exactId(row.id)||m.has(row.id))return null;
    m.set(row.id,row);
  }
  return m;
}
export function reconcileOrders(ledger: LedgerOrder[], live: ReportOrder[], maxRows=RECONCILIATION_LIMIT) {
  if(ledger.length>maxRows||live.length>maxRows) return {status:'incomplete' as const,reason:'record_limit'};
  let dm:Map<string,AuditRow>|null, sm:Map<string,AuditRow>|null;
  try {
    dm=uniqueRows(ledger.map(o=>({
      id:o.shopify_order_id,day:jstDate(o.processed_at),instant:Date.parse(o.processed_at),
      eligible:o.currency==='JPY' && !o.cancelled_at && !['refunded','voided'].includes(status(o.financial_status)) && o.known_test!==1,
      cancellation:!!o.cancelled_at,status:status(o.financial_status),test:o.known_test===1?true:o.known_test===0?false:null,
      amount:money(o.total_price),discount:money(o.total_discounts),customerId:o.shopify_customer_id==null?null:exactId(o.shopify_customer_id),
    })));
    sm=uniqueRows(live.map(o=>({
      id:String(o.id),day:jstDate(o.processed_at),instant:Date.parse(o.processed_at),eligible:o.currency==='JPY'&&includedOrder(o),
      cancellation:!!o.cancelled_at,status:status(o.financial_status),test:typeof o.test==='boolean'?o.test:null,
      amount:money(o.total_price),discount:money(o.total_discounts),customerId:exactId(o.customer?.id),
    })));
  } catch {return {status:'incomplete' as const,reason:'invalid_date'};}
  if(!dm||!sm)return {status:'incomplete' as const,reason:'invalid_or_duplicate_id'};
  const counts={
    d1Observed:dm.size,shopifyObserved:sm.size,d1Eligible:0,shopifyEligible:0,
    d1EligibleTotal:0,shopifyEligibleTotal:0,
    onlyD1Observed:0,onlyShopifyObserved:0,onlyD1Eligible:0,onlyShopifyEligible:0,
    staleCancellationOrRefund:0,staleTest:0,otherEligibilityMismatch:0,
    commonEligible:0,amountMismatch:0,discountMismatch:0,processedDayMismatch:0,
    customerIdMismatch:0,financialStatusMismatch:0,cancellationStatusMismatch:0,processedInstantMismatch:0,testStatusMismatch:0,unverifiedTestStatus:0,unverifiedObservedAmounts:0,unverifiedAmounts:0,
  };
  for(const row of dm.values())if(row.eligible){counts.d1Eligible++;if(row.amount===null||row.discount===null)counts.unverifiedAmounts++;else counts.d1EligibleTotal+=row.amount;}
  for(const row of sm.values())if(row.eligible){counts.shopifyEligible++;if(row.amount===null||row.discount===null)counts.unverifiedAmounts++;else counts.shopifyEligibleTotal+=row.amount;}
  for(const id of new Set([...dm.keys(),...sm.keys()])){
    const d=dm.get(id),s=sm.get(id);
    if(!s){counts.onlyD1Observed++;if(d?.eligible)counts.onlyD1Eligible++;continue;}
    if(!d){counts.onlyShopifyObserved++;if(s.eligible)counts.onlyShopifyEligible++;continue;}
    if(d.eligible!==s.eligible){
      if(d.eligible&&!s.eligible&&(s.cancellation||['refunded','voided'].includes(s.status)))counts.staleCancellationOrRefund++;
      else if(d.eligible&&!s.eligible&&s.test)counts.staleTest++;
      else counts.otherEligibilityMismatch++;
    }
    if(d.status!==s.status)counts.financialStatusMismatch++;
    if(d.cancellation!==s.cancellation)counts.cancellationStatusMismatch++;
    if(d.instant!==s.instant)counts.processedInstantMismatch++;
    if(d.test===null||s.test===null)counts.unverifiedTestStatus++;
    else if(d.test!==s.test)counts.testStatusMismatch++;
    if(d.eligible&&s.eligible)counts.commonEligible++;
    if(d.amount===null||s.amount===null||d.discount===null||s.discount===null)counts.unverifiedObservedAmounts++;
    if(d.amount!==s.amount)counts.amountMismatch++;
    if(d.discount!==s.discount)counts.discountMismatch++;
    if(d.day!==s.day)counts.processedDayMismatch++;
    if(d.customerId!==s.customerId)counts.customerIdMismatch++;
  }
  // Equal counts and amounts are insufficient: swapped orders and identity
  // conflicts must never result in a "matched" flag.
  const recordMatched=counts.unverifiedAmounts===0&&[
    counts.onlyD1Observed,counts.onlyShopifyObserved,counts.unverifiedObservedAmounts,counts.unverifiedTestStatus,counts.testStatusMismatch,counts.processedInstantMismatch,counts.cancellationStatusMismatch,
    counts.onlyD1Eligible,counts.onlyShopifyEligible,counts.staleCancellationOrRefund,
    counts.staleTest,counts.otherEligibilityMismatch,counts.amountMismatch,counts.discountMismatch,
    counts.processedDayMismatch,counts.customerIdMismatch,counts.financialStatusMismatch,
  ].every(n=>n===0);
  const {d1EligibleTotal,shopifyEligibleTotal,...other}=counts;
  return {status:'complete' as const,definition:RECONCILIATION_DEFINITION,recordMatched,
    ...other,d1EligibleTotal:counts.unverifiedAmounts?null:d1EligibleTotal,
    shopifyEligibleTotal:counts.unverifiedAmounts?null:shopifyEligibleTotal,
    totalDifference:counts.unverifiedAmounts?null:d1EligibleTotal-shopifyEligibleTotal,
  };
}

export function ledgerReconciliationQuery(from: string, endExclusive: string, domain: string) {
  return {
    sql: `SELECT CAST(shopify_order_id AS TEXT) AS shopify_order_id, processed_at, currency,
      cancelled_at, financial_status, total_price, total_discounts,
      CAST(shopify_customer_id AS TEXT) AS shopify_customer_id,
      CASE WHEN json_valid(raw_payload) THEN CASE WHEN json_type(raw_payload,'$.test')='true' THEN 1 WHEN json_type(raw_payload,'$.test')='false' THEN 0 ELSE -1 END ELSE -1 END AS known_test
      FROM shopify_orders
      WHERE lower(shop_domain)=lower(?) AND julianday(processed_at)>=julianday(?) AND julianday(processed_at)<julianday(?)
      ORDER BY shopify_order_id LIMIT ?`,
    binds: [domain,from+'T00:00:00+09:00',endExclusive+'T00:00:00+09:00',RECONCILIATION_LIMIT+1],
  };
}
