/** Offline STEP2-D rehearsal only. No network, credentials, production DB or
 * Worker import. Caller must establish source shop, complete source snapshots,
 * and restricted exact target manifest independently. Never invoke a webhook. */
const validShop=shop=>typeof shop==='string'&&/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(shop);
export const MAX_TARGETS=1000;
const require=(ok,reason)=>{if(!ok)throw new Error(reason);};
const id=(value,type)=>{
  if(value==null)return null;
  require(typeof value==='string','invalid_id');
  const m=value.match(new RegExp(`^gid://shopify/${type}/([1-9]\\d*)$`));
  require(m,'invalid_id');return m[1];
};
const date=(v)=>{
  require(typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v)&&Number.isFinite(Date.parse(v)),'invalid_date');
  const y=Number(v.slice(0,4)),m=Number(v.slice(5,7)),d=Number(v.slice(8,10));
  const leap=y%4===0&&(y%100!==0||y%400===0);
  require(m>=1&&m<=12&&d>=1&&d<=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31][m-1]&&Number(v.slice(11,13))<24&&Number(v.slice(14,16))<60&&Number(v.slice(17,19))<60,'invalid_date');
  return new Date(v).toISOString();
};
const money=set=>{const x=set?.shopMoney;require(x?.currencyCode==='JPY'&&typeof x.amount==='string'&&/^\d+(?:\.0+)?$/.test(x.amount)&&Number.isSafeInteger(Number(x.amount)),'invalid_jpy');return Number(x.amount);};
const statuses=new Set(['paid','partially_refunded','refunded','voided','pending','authorized','partially_paid','expired']);
const identity=(v,type)=>{if(v===null)return null;const parsed=id(v?.id,type);require(parsed,'missing_identity');return parsed;};
const bool=(v)=>{require(typeof v==='boolean','missing_boolean');return Number(v);};
const nullableText=v=>typeof v==='string'?v:null;
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
export function canonicalSource(o,expectedShop){
  require(validShop(expectedShop),'invalid_expected_shop');
  require(o&&id(o.id,'Order'),'source_missing');
  const orderId=id(o.id,'Order');
  const financial=String(o.displayFinancialStatus??'').toLowerCase();
  require(statuses.has(financial),'invalid_status');
  require(typeof o.test==='boolean'&&own(o,'customer')&&own(o,'cancelledAt'),'missing_source_field');
  const created=date(o.createdAt),processed=date(o.processedAt),updated=date(o.updatedAt);
  require(Date.parse(updated)>=Date.parse(created),'invalid_source_version');
  const cancelled=o.cancelledAt===null?null:date(o.cancelledAt);
  require(o.lineItems?.pageInfo?.hasNextPage===false&&Array.isArray(o.lineItems.nodes)&&o.lineItems.nodes.length>0,'incomplete_items');
  const order={shopify_order_id:orderId,shopify_order_number:nullableText(o.name),shop_domain:expectedShop,
    shopify_customer_id:identity(o.customer,'Customer'),total_price:money(o.totalPriceSet),subtotal_price:money(o.subtotalPriceSet),total_tax:money(o.totalTaxSet),total_discounts:money(o.totalDiscountsSet),total_shipping:money(o.totalShippingPriceSet),currency:'JPY',financial_status:financial,fulfillment_status:o.displayFulfillmentStatus==='FULFILLED'?'fulfilled':null,cancelled_at:cancelled,processed_at:processed,created_at_shopify:created,updated_at_shopify:updated,ingested_via:'reporting_repair',raw_payload:JSON.stringify({test:o.test})};
  const itemIds=new Set();
  const items=o.lineItems.nodes.map(i=>{
    const li=id(i.id,'LineItem');require(li&&!itemIds.has(li),'duplicate_item_id');itemIds.add(li);
    require(Number.isSafeInteger(i.quantity)&&i.quantity>0&&typeof i.title==='string'&&i.title.length>0,'invalid_item');
    return {shopify_line_item_id:li,shopify_order_id:orderId,shopify_product_id:identity(i.product,'Product'),shopify_variant_id:identity(i.variant,'ProductVariant'),sku:nullableText(i.sku),title:i.title,variant_title:nullableText(i.variant?.title),product_type:nullableText(i.product?.productType),vendor:nullableText(i.vendor),quantity:i.quantity,price:money(i.originalUnitPriceSet),total_discount:money(i.totalDiscountSet),taxable:bool(i.taxable),requires_shipping:bool(i.requiresShipping)};
  });
  return {order,items};
}
const compareKeys=['shopify_order_id','shop_domain','shopify_customer_id','currency','total_price','total_discounts','processed_at','financial_status','cancelled_at','updated_at_shopify'];
const sameInstant=(a,b)=>a===null&&b===null||a!==null&&b!==null&&Number.isFinite(Date.parse(a))&&Date.parse(a)===Date.parse(b);
const equalMoney=(a,b)=>typeof a==='number'&&Number.isSafeInteger(a)&&a===b;
function validateExisting(old,order){
  require(old.shop_domain===order.shop_domain&&old.currency==='JPY'&&old.shopify_order_id===order.shopify_order_id&&old.shopify_customer_id===order.shopify_customer_id,'identity_or_shop_conflict');
  for(const k of ['total_price','total_discounts'])require(equalMoney(old[k],order[k]),'amount_conflict');
  require(sameInstant(old.processed_at,order.processed_at),'processed_at_conflict');
  require(old.updated_at_shopify!==null&&Date.parse(date(old.updated_at_shopify))<=Date.parse(order.updated_at_shopify),'source_older_or_unknown');
  require(old.cancelled_at===null||sameInstant(old.cancelled_at,order.cancelled_at),'cancellation_conflict');
  let oldTest=null;
  if(old.raw_payload!==null){try{const p=JSON.parse(old.raw_payload);if(typeof p?.test==='boolean')oldTest=p.test;}catch{} }
  const newTest=JSON.parse(order.raw_payload).test;
  require(oldTest===null||oldTest===newTest,'test_conflict');
  const from=String(old.financial_status??'').toLowerCase(),to=order.financial_status;
  // Only unambiguously forward refund/cancellation transitions. No paid resurrection.
  const same=from===to&&sameInstant(old.cancelled_at,order.cancelled_at);
  if(same)return null;
  require((from==='paid'&&['partially_refunded','refunded'].includes(to))||(from==='partially_refunded'&&to==='refunded')||(from===to&&old.cancelled_at===null&&order.cancelled_at!==null),'status_transition_not_authorized');
  return {before:{...Object.fromEntries(compareKeys.map(k=>[k,old[k]])),raw_payload_is_null:Number(old.raw_payload===null),known_test:oldTest===null?-1:Number(oldTest)},patch:{financial_status:to,cancelled_at:order.cancelled_at,test_marker:order.raw_payload}};
}
/** Full input manifest is explicit and bounded. A missing/unverifiable order is
 * held, not deleted. All existing customer linkage and raw payloads are retained. */
export function buildRepairPlan({expectedShop,sourceShop,sourceComplete,targets,source,ledger,existingItemIds=[]}){
  require(validShop(expectedShop)&&sourceShop===expectedShop&&sourceComplete===true,'unverified_source');
  require(Array.isArray(targets)&&targets.length<=MAX_TARGETS&&Array.isArray(source)&&Array.isArray(ledger),'invalid_manifest');
  const targetMap=new Map();
  for(const t of targets){require(typeof t.id==='string'&&/^[1-9]\d*$/.test(t.id)&&['insert','status','hold'].includes(t.kind)&&!targetMap.has(t.id),'invalid_manifest');targetMap.set(t.id,t.kind);}
  const s=new Map(),d=new Map();
  for(const node of source){const k=id(node?.id,'Order');require(k&&targetMap.has(k)&&!s.has(k),'unexpected_or_duplicate_source');s.set(k,node);}
  for(const row of ledger){const k=row?.shopify_order_id;require(targetMap.has(k)&&!d.has(k),'unexpected_or_duplicate_ledger');d.set(k,row);}
  require(Array.isArray(existingItemIds)&&existingItemIds.every(k=>typeof k==='string'&&/^[1-9]\d*$/.test(k)),'invalid_existing_items');
  const used=new Set(existingItemIds);require(used.size===existingItemIds.length,'duplicate_existing_items');
  // Pre-count source item ownership even if an order is held. Never allow the
  // first of two conflicting rows to win by input ordering.
  const itemOwners=new Map();
  for(const [k,node] of s)for(const item of Array.isArray(node.lineItems?.nodes)?node.lineItems.nodes:[]){const itemKey=item?.id;if(itemKey){const owners=itemOwners.get(itemKey)??new Set();owners.add(k);itemOwners.set(itemKey,owners);}}
  const actions=[],holds=[];let unchanged=0;
  for(const [k,kind] of targetMap){
    const old=d.get(k),node=s.get(k);
    if(kind==='hold'||!node){holds.push({id:k,reason:kind==='hold'?'manual_review':'source_not_retrieved'});continue;}
    try{
      const {order,items}=canonicalSource(node,expectedShop);
      if(kind==='insert'){
        if(old){
          // A concurrently arrived row is not ours to modify; re-audit exact contents.
          holds.push({id:k,reason:'already_present_reaudit'});continue;
        }
        require(items.every(i=>!used.has(i.shopify_line_item_id)&&(itemOwners.get(`gid://shopify/LineItem/${i.shopify_line_item_id}`)?.size===1)),'item_id_conflict');
        actions.push({kind:'insert',order,items});
      }else{
        require(old,'status_target_missing');
        const update=validateExisting(old,order);
        if(!update){unchanged++;continue;}
        actions.push({kind:'status',...update});
      }
    }catch(e){holds.push({id:k,reason:typeof e?.message==='string'?e.message:'invalid_source'});}
  }
  return {actions,holds,summary:{targets:targets.length,inserts:actions.filter(x=>x.kind==='insert').length,items:actions.reduce((n,x)=>n+(x.items?.length??0),0),statusUpdates:actions.filter(x=>x.kind==='status').length,unchanged,held:holds.length}};
}

// Deterministic, parameterized SQL. This is deliberately not a production
// adapter. A future adapter must enforce the same transaction and CAS checks.
const ORDER_COLUMNS=['shopify_order_id','shopify_order_number','shop_domain','shopify_customer_id','total_price','subtotal_price','total_tax','total_discounts','total_shipping','currency','financial_status','fulfillment_status','cancelled_at','processed_at','created_at_shopify','updated_at_shopify','ingested_via','raw_payload'];
const ITEM_COLUMNS=['shopify_line_item_id','shopify_order_id','shopify_product_id','shopify_variant_id','sku','title','variant_title','product_type','vendor','quantity','price','total_discount','taxable','requires_shipping'];
function insertSql(table,cols,row){return {sql:`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(()=>'?').join(',')})`,binds:cols.map(c=>row[c])};}
// Shared compare-and-swap predicate for preflight and postflight in one
// D1 transaction. No full legacy payload is copied into the plan.
const knownTestSql="CASE WHEN json_valid(raw_payload) THEN CASE json_type(raw_payload,'$.test') WHEN 'true' THEN 1 WHEN 'false' THEN 0 ELSE -1 END ELSE -1 END";
export function statusCondition(snapshot){
  return {sql:`${compareKeys.map(c=>`${c} IS ?`).join(' AND ')} AND (raw_payload IS NULL)=? AND (${knownTestSql})=?`,binds:[...compareKeys.map(c=>snapshot[c]),snapshot.raw_payload_is_null,snapshot.known_test]};
}
export function statementsFor(action){
  if(action.kind==='insert')return [insertSql('shopify_orders',ORDER_COLUMNS,action.order),...action.items.map(i=>insertSql('shopify_order_items',ITEM_COLUMNS,i))];
  require(action.kind==='status','invalid_action');
  const condition=statusCondition(action.before);
  return [{sql:`UPDATE shopify_orders SET financial_status=?,cancelled_at=?,raw_payload=COALESCE(raw_payload,?) WHERE ${condition.sql}`,binds:[action.patch.financial_status,action.patch.cancelled_at,action.patch.test_marker,...condition.binds]}];
}

/** Read-only recurrence detection: a closed interval must have both complete
 * scans and a per-ID match. No automatic write, replay, notification, or job. */
export function auditWindow({sourceComplete,ledgerComplete,comparison}){
  if(sourceComplete!==true||ledgerComplete!==true||comparison?.status!=='complete'||typeof comparison.recordMatched!=='boolean')return 'incomplete';
  return comparison.recordMatched?'verified':'discrepancy';
}
