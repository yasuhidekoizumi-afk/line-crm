import { period } from './reporting-kpis.ts';
/** Shopify's own reporting figures, never reconstructed from order snapshots. */
export type OfficialSales =
 | { status:'complete'; orderCount:number; totalSales:number; netSales:number; averageOrderValue:number; source:'shopifyql_sales' }
 | { status:'unavailable'; reason:string };
function numeric(v:unknown):number|null {
  if(typeof v!=='number'&&(typeof v!=='string'||v.trim()===''))return null;
  const n=Number(v);return Number.isFinite(n)?n:null;
}
export async function fetchOfficialSales(opts:{domain:string|undefined;token:string|null;start:string;end:string}):Promise<OfficialSales>{
  if(opts.domain?.toLowerCase()!=='yasuhide-koizumi.myshopify.com'||!opts.token)return {status:'unavailable',reason:'shop_unverified'};
  const p=period(opts.start,opts.end);
  if(!p)return {status:'unavailable',reason:'invalid_period'};
  const statement=`FROM sales SHOW orders, total_sales, net_sales, average_order_value SINCE ${p.start} UNTIL ${p.end}`;
  const query=`query OfficialSalesReport { shop { currencyCode ianaTimezone } shopifyqlQuery(query:${JSON.stringify(statement)}) { parseErrors tableData { columns { name dataType } rows } } }`;
  try{
    const res=await fetch(`https://${opts.domain}/admin/api/2026-10/graphql.json`,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json','X-Shopify-Access-Token':opts.token},body:JSON.stringify({query})});
    if(!res.ok)return {status:'unavailable',reason:'shopify_http_'+res.status};
    const body=await res.json() as {errors?:unknown[];data?:{shop?:{currencyCode?:string;ianaTimezone?:string};shopifyqlQuery?:{parseErrors?:unknown[];tableData?:{columns?:{name:string}[];rows?:Record<string,unknown>[]}}}};
    if(body.errors?.length)return {status:'unavailable',reason:'shopify_graphql_error'};
    if(body.data?.shop?.currencyCode!=='JPY'||body.data.shop.ianaTimezone!=='Asia/Tokyo')return {status:'unavailable',reason:'shop_context_mismatch'};
    const report=body.data.shopifyqlQuery;
    if(!report||!Array.isArray(report.parseErrors)||report.parseErrors.length)return {status:'unavailable',reason:'shopifyql_error'};
    const rows=report.tableData?.rows, cols=report.tableData?.columns;
    if(!Array.isArray(rows)||rows.length!==1||!Array.isArray(cols)||!['orders','total_sales','net_sales','average_order_value'].every(x=>cols.some(c=>c.name===x)))return {status:'unavailable',reason:'report_rows_unverified'};
    const row=rows[0],orders=numeric(row.orders),total=numeric(row.total_sales),net=numeric(row.net_sales),aov=numeric(row.average_order_value);
    if(orders===null||!Number.isSafeInteger(orders)||orders<0||total===null||net===null||aov===null)return {status:'unavailable',reason:'report_values_unverified'};
    return {status:'complete',orderCount:orders,totalSales:total,netSales:net,averageOrderValue:aov,source:'shopifyql_sales'};
  }catch{return {status:'unavailable',reason:'shopify_fetch_failed'};}
}
