// Reporting only. Do not use these projections to update customer identities,
// loyalty balances, recipient eligibility, or orders.
export const ORDER_METRIC = 'eligible_order_snapshot_jpy_v2';
export const JP_SHOP = 'yasuhide-koizumi.myshopify.com';
export type ReportPeriod = { start: string; end: string; endExclusive: string };
export type ReportOrder = {
  id: string | number; processed_at: string; currency: string;
  test?: boolean; cancelled_at?: string | null; financial_status?: string | null;
  total_price: string | number; current_total_price?: string | number | null; subtotal_price: string | number | null;
  total_discounts: string | number; customer?: { id?: string | number | null } | null;
};
export function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}
export function addDays(date: string, days: number): string {
  if (!validDate(date)) throw new Error('Invalid date');
  const time = Date.parse(date + 'T00:00:00Z') + days * 86400000;
  return new Date(time).toISOString().slice(0, 10);
}
export function period(start: unknown, end: unknown): ReportPeriod | null {
  if (!validDate(start) || !validDate(end) || start > end) return null;
  return { start, end, endExclusive: addDays(end, 1) };
}
export function jstDate(value: string | Date): string {
  const time = typeof value === 'string' ? Date.parse(value) : value.getTime();
  if (!Number.isFinite(time)) throw new Error('Invalid timestamp');
  return new Date(time + 9 * 3600000).toISOString().slice(0, 10);
}
export function money(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return null;
  const n = Number(value);
  // This reporting contract is JPY. Fractions, negative amounts and unknown
  // monetary values must not silently be converted into zero.
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}
export function ratio(numerator: number, denominator: number, digits = 2): number {
  return denominator > 0 ? Number((numerator / denominator * 100).toFixed(digits)) : 0;
}
export function summarizeOrders(orders: ReportOrder[]) {
  let total = 0, discounts = 0, subtotal = 0, subtotalComplete = true, currentTotal=0, currentTotalComplete=true;
  const customers = new Set<string>();
  for (const order of orders) {
    const a = money(order.total_price), d = money(order.total_discounts), s = money(order.subtotal_price);
    if (a === null || d === null) throw new Error('Invalid order amounts');
    total += a; discounts += d;
    const current=money(order.current_total_price);
    if(current===null)currentTotalComplete=false;else currentTotal+=current;
    if (s === null) subtotalComplete = false; else subtotal += s;
    // An email or name is not a reliable customer identity.
    if (order.customer?.id != null && String(order.customer.id).trim()) customers.add(String(order.customer.id));
  }
  return {
    orderCount: orders.length, grossSales: total, netSales: null, currentOrderTotal: currentTotalComplete ? currentTotal : null,
    productSubtotal: subtotalComplete ? subtotal : null,
    totalDiscounts: discounts, discountRatio: ratio(discounts, total + discounts),
    aov: orders.length ? Math.round(total / orders.length) : 0,
    uniqueCustomers: customers.size, metricDefinition: ORDER_METRIC,
  };
}
export function includedOrder(o: ReportOrder): boolean {
  return !o.cancelled_at && o.test !== true && !['refunded', 'voided'].includes(String(o.financial_status ?? '').toLowerCase());
}
// Compare *instants* and use JST half-open bounds. Do not rely on DATE() (UTC)
// or lexicographic timestamps containing different timezone offsets.
export function orderWhere(from?: string, endExclusive?: string, alias = '', shopDomain?: string): { sql: string; binds: string[] } {
  const a = alias ? alias + '.' : '';
  let sql = `COALESCE(${a}cancelled_at,'')='' AND lower(COALESCE(${a}financial_status,'')) NOT IN ('refunded','voided') AND ${a}currency='JPY' AND julianday(${a}processed_at) IS NOT NULL`;
  // Known test orders are excluded; older rows without a payload remain
  // unverified snapshots, not a reconciled accounting ledger.
  sql += ` AND CASE WHEN json_valid(${a}raw_payload) THEN COALESCE(json_extract(${a}raw_payload,'$.test'),0) ELSE 0 END <> 1`;
  const binds: string[] = [];
  if (from) { if (!validDate(from)) throw new Error('Invalid from'); sql += ` AND julianday(${a}processed_at)>=julianday(?)`; binds.push(from+'T00:00:00+09:00'); }
  if (endExclusive) { if (!validDate(endExclusive)) throw new Error('Invalid end'); sql += ` AND julianday(${a}processed_at)<julianday(?)`; binds.push(endExclusive+'T00:00:00+09:00'); }
  if (shopDomain) { sql += ` AND lower(${a}shop_domain)=lower(?)`; binds.push(shopDomain); }
  return { sql, binds };
}
export function d1SalesSelect() {
  return `COUNT(*) AS order_count, SUM(total_price) AS order_total, SUM(total_discounts) AS discounts,
    CASE WHEN COUNT(*)=COUNT(subtotal_price) THEN COALESCE(SUM(subtotal_price),0) ELSE NULL END AS subtotal,
    COUNT(DISTINCT NULLIF(trim(shopify_customer_id),'')) AS unique_customers,
    COALESCE(SUM(CASE WHEN total_price IS NULL OR total_price<0 OR total_price<>CAST(total_price AS INTEGER) OR total_discounts IS NULL OR total_discounts<0 OR total_discounts<>CAST(total_discounts AS INTEGER) THEN 1 ELSE 0 END),0) AS invalid_amounts`;
}
export function fromD1(row: any) {
  if (!row || row.invalid_amounts !== 0) throw new Error('Invalid D1 snapshot amounts');
  const count = Number(row.order_count), total = count ? money(row.order_total) : 0, discounts = count ? money(row.discounts) : 0;
  if (total === null || discounts === null || !Number.isSafeInteger(count) || count < 0) throw new Error('Invalid D1 snapshot');
  return {
    orderCount: count, grossSales: total, netSales: null, currentOrderTotal: null, productSubtotal: money(row.subtotal),
    totalDiscounts: discounts, discountRatio: ratio(discounts, total + discounts),
    aov: count ? Math.round(total / count) : 0, uniqueCustomers: Number(row.unique_customers),
    metricDefinition: ORDER_METRIC,
  };
}
export type LiveResult = { status: 'complete'; orders: ReportOrder[]; observedOrders: ReportOrder[] } | { status: 'unavailable'|'incomplete'; reason: string };
/** A partial page or unsafe next link is not a successful snapshot. */
export async function fetchOrderSnapshot(options: { domain: string; token: string; from?: string; endExclusive?: string; maxPages?: number }): Promise<LiveResult> {
  const { domain, token, from, endExclusive } = options;
  if (!domain || !token || !/^[a-z0-9-]+\.myshopify\.com$/i.test(domain)) return { status:'unavailable',reason:'shopify_config' };
  const path = '/admin/api/2024-10/orders.json';  // existing read-only path; API migration separate
  const origin = 'https://' + domain;
  const fields = 'id,processed_at,total_price,current_total_price,subtotal_price,total_discounts,financial_status,cancelled_at,currency,test,customer';
  const query = new URLSearchParams({status:'any',limit:'250',order:'processed_at asc',fields});
  if (from) query.set('processed_at_min',from+'T00:00:00+09:00');
  if (endExclusive) query.set('processed_at_max',endExclusive+'T00:00:00+09:00');
  let next: string | null = origin + path + '?' + query.toString();
  const seen = new Set<string>(), seenIds = new Set<string>(), orders: ReportOrder[] = [], observedOrders: ReportOrder[] = [];
  try {
    for (let i=0;next && i<(options.maxPages ?? 20);i++) {
      const target = new URL(next);
      if (target.origin !== origin || target.pathname !== path || seen.has(next)) return {status:'incomplete',reason:'unsafe_cursor'};
      seen.add(next);
      const res = await fetch(next,{headers:{'X-Shopify-Access-Token':token}, redirect:'error'});
      if (!res.ok) return {status:'unavailable',reason:'shopify_http_'+res.status};
      const body = await res.json() as {orders?: ReportOrder[]};
      if(!Array.isArray(body.orders)) return {status:'incomplete',reason:'invalid_response'};
      for(const o of body.orders) {
        // Shopify IDs may be numeric JSON values; never accept an unsafe number.
        if(!o || o.id == null || (typeof o.id==='number'&&!Number.isSafeInteger(o.id)) || seenIds.has(String(o.id))) return {status:'incomplete',reason:'invalid_or_duplicate_order'};
        seenIds.add(String(o.id));
        const day = jstDate(o.processed_at);
        if((from && day<from)||(endExclusive && day>=endExclusive)) continue;
        observedOrders.push(o);
        if(!includedOrder(o)) continue;
        if(o.currency !== 'JPY'||money(o.total_price)===null||money(o.total_discounts)===null) return {status:'incomplete',reason:'invalid_currency_or_amount'};
        orders.push(o);
      }
      const link = res.headers.get('link')??'';
      const entry = link.split(',').find(v=>/rel="next"/.test(v));
      next=entry ? entry.match(/<([^>]+)>/)?.[1]??'' : null;
      if(entry && !next) return {status:'incomplete',reason:'invalid_cursor'};
    }
    if(next) return {status:'incomplete',reason:'page_limit'};
    return {status:'complete',orders,observedOrders};
  } catch { return {status:'unavailable',reason:'shopify_fetch_failed'}; }
}

