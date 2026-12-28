import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { reconcileOrders, ledgerReconciliationQuery } from '../src/services/reporting-reconciliation.ts';
import { orderWhere, fetchOrderSnapshot, summarizeOrders } from '../src/services/reporting-kpis.ts';
import { cancellationProjection, CANCELLATION_UPDATE_SQL } from '../src/services/reporting-order-cancellation.ts';
import { matureCohortSql } from '../src/services/reporting-cohort.ts';
import { probeConsentRead } from '../src/services/consent-sync-diagnostic.ts';
const JP='yasuhide-koizumi.myshopify.com';
const ledger=(id,x={})=>({shopify_order_id:String(id),processed_at:'2026-12-22T02:00:00Z',currency:'JPY',cancelled_at:null,financial_status:'paid',total_price:1000,total_discounts:0,shopify_customer_id:'123',known_test:0,...x});
const live=(id,x={})=>({id:String(id),processed_at:'2026-12-22T02:00:00Z',currency:'JPY',cancelled_at:null,financial_status:'paid',total_price:1000,subtotal_price:1000,total_discounts:0,customer:{id:'123'},test:false,...x});
test('reconcile flags full refund and cancellation without disclosing IDs',()=>{
  const a=reconcileOrders([ledger(1),ledger(2,{total_price:1725})],[live(1),live(2,{total_price:1725,cancelled_at:'2026-12-22T07:00:00Z',financial_status:'refunded'})]);
  assert.equal(a.status,'complete');assert.equal(a.recordMatched,false);assert.equal(a.staleCancellationOrRefund,1);assert.equal(a.totalDifference,1725);assert.equal(a.onlyD1Eligible,0);
  assert.ok(!JSON.stringify(a).includes('shopify_order_id'));assert.ok(!JSON.stringify(a).includes('customerId":'));
});
test('equal totals and counts conceal swapped IDs and wrong customer IDs',()=>{
  const a=reconcileOrders([ledger(1),ledger(2)],[live(1,{customer:{id:'456'}}),live(3)]);
  assert.equal(a.totalDifference,0);assert.equal(a.recordMatched,false);assert.equal(a.onlyD1Eligible,1);assert.equal(a.onlyShopifyEligible,1);assert.equal(a.customerIdMismatch,1);
});
test('same eligible records match, amount and discount changes do not',()=>{
  assert.equal(reconcileOrders([ledger(1)],[live(1)]).recordMatched,true);
  const a=reconcileOrders([ledger(1,{total_price:1200,total_discounts:50})],[live(1)]);
  assert.equal(a.recordMatched,false);assert.equal(a.amountMismatch,1);assert.equal(a.discountMismatch,1);
});
test('duplicates and bounded audit cannot pass',()=>{
  assert.equal(reconcileOrders([ledger(1),ledger(1)],[live(1)]).status,'incomplete');
  assert.equal(reconcileOrders([ledger(1),ledger(2)],[live(1)],1).status,'incomplete');
  const a=reconcileOrders([ledger(1,{total_price:null})],[live(1)]);assert.equal(a.recordMatched,false);assert.equal(a.totalDifference,null);
});
test('Shopify snapshot retains excluded observations outside eligible summary',async t=>{
  const original=globalThis.fetch;t.after(()=>globalThis.fetch=original);
  globalThis.fetch=async()=>new Response(JSON.stringify({orders:[live(1),live(2,{financial_status:'refunded'}),live(3,{test:true}),live(4,{processed_at:'2026-12-23T00:00:00+09:00'})]}));
  const r=await fetchOrderSnapshot({domain:JP,token:'dummy',from:'2026-12-22',endExclusive:'2026-12-23'});
  assert.equal(r.status,'complete');assert.equal(r.orders.length,1);assert.equal(r.observedOrders.length,3);
});
function dbFixture(){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE customers(customer_id TEXT,shopify_customer_id_jp TEXT,shopify_customer_id_us TEXT,line_user_id TEXT);
    CREATE TABLE friends(id TEXT,line_user_id TEXT,line_account_id TEXT);
    CREATE TABLE loyalty_points(shopify_customer_id TEXT,friend_id TEXT);
    CREATE TABLE customer_links(shopify_customer_id TEXT,line_friend_id TEXT);
    CREATE TABLE shopify_orders(shopify_order_id TEXT PRIMARY KEY,shopify_customer_id TEXT,friend_id TEXT,processed_at TEXT,currency TEXT,cancelled_at TEXT,financial_status TEXT,total_price REAL,subtotal_price REAL,total_discounts REAL,raw_payload TEXT,shop_domain TEXT,customer_id TEXT);`);
  return db;
}
function insert(db,id,sid,day,price=1000,opts={}){
  db.prepare('INSERT INTO shopify_orders VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(String(id),sid,opts.friend??null,day,'JPY',opts.cancel??null,opts.status??'paid',price,price,0,JSON.stringify({test:opts.test??false}),opts.shop??JP,null)
}
test('signed cancellation projection is narrowly scoped, idempotent and does not insert',()=>{
  const db=dbFixture();insert(db,1,'123','2026-12-22T00:00:00Z');insert(db,2,'123','2026-12-22T00:00:00Z',1000,{shop:'other.myshopify.com'});
  const event={id:'1',cancelled_at:'2026-12-22T05:00:00Z',financial_status:'refunded'};
  assert.equal(cancellationProjection(event,'other.myshopify.com',JP),null);assert.equal(cancellationProjection({id:1},JP,JP),null);
  const q=cancellationProjection(event,JP,JP);db.prepare(CANCELLATION_UPDATE_SQL).run(...q.binds);
  db.prepare(CANCELLATION_UPDATE_SQL).run(...q.binds);
  const row=db.prepare('SELECT * FROM shopify_orders WHERE shopify_order_id=1').get();
  assert.equal(row.financial_status,'refunded');assert.equal(row.cancelled_at,event.cancelled_at);assert.equal(row.total_price,1000);assert.equal(row.shopify_customer_id,'123');
  const q2=cancellationProjection({...event,id:'2'},JP,JP);assert.equal(db.prepare(CANCELLATION_UPDATE_SQL).run(...q2.binds).changes,0);
  const missing=cancellationProjection({...event,id:'3'},JP,JP);assert.equal(db.prepare(CANCELLATION_UPDATE_SQL).run(...missing.binds).changes,0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM shopify_orders').get().n,2);db.close();
});
test('ledger query includes excluded records but respects shop and JST range',()=>{
  const db=dbFixture();insert(db,1,'111','2026-12-21T15:00:00Z');insert(db,2,'111','2026-12-22T15:00:00Z');
  insert(db,3,'111','2026-12-22T10:00:00Z',1000,{status:'refunded'});insert(db,4,'111','2026-12-22T10:00:00Z',1000,{shop:'another.myshopify.com'});
  const q=ledgerReconciliationQuery('2026-12-22','2026-12-23',JP);
  assert.deepEqual(db.prepare(q.sql).all(...q.binds).map(r=>r.shopify_order_id),['1','3']);db.close();
});
test('cohort uses first observed eligible order, mature denominators and separate uncertainty',()=>{
  const db=dbFixture();
  // confirmed customer 1 repeats within 30 days; wrong direct reference makes customer 2 uncertain.
  db.prepare('INSERT INTO friends VALUES(?,?,?)').run('real','U'+'a'.repeat(32),'account');
  db.prepare('INSERT INTO customer_links VALUES(?,?)').run('11','real');
  insert(db,1,'11','2026-09-30T15:00:00Z',1000,{friend:'real'});insert(db,2,'11','2026-10-20T00:00:00+09:00',1500,{friend:'real'});
  insert(db,3,'22','2026-10-01T00:00:00+09:00',1000,{friend:'orphan'});insert(db,4,'22','2026-11-15T00:00:00+09:00',1000,{friend:'orphan'});
  insert(db,5,'33','2026-12-10T00:00:00+09:00');insert(db,6,'33','2026-12-12T00:00:00+09:00');
  insert(db,7,'44','2026-10-01T00:00:00+09:00',1000,{test:true});insert(db,8,'44','2026-12-20T00:00:00+09:00');
  insert(db,9,'55','2026-10-01T00:00:00+09:00',1000,{cancel:'2026-10-02'});insert(db,10,null,'2026-10-01T00:00:00+09:00');
  const cutoff='2027-01-01', w=orderWhere(undefined,cutoff,'o',JP);
  const rows=db.prepare(matureCohortSql(w.sql)).all(...w.binds,cutoff+'T00:00:00+09:00','2026-10','2026-12');
  const confirmed=rows.find(r=>r.identity_segment==='confirmed_current_line');
  assert.equal(confirmed.month,'2026-10');assert.equal(confirmed.matured_30,1);assert.equal(confirmed.f2_30,1);assert.equal(confirmed.matured_90,1);assert.equal(confirmed.f2_90,1);assert.equal(confirmed.observed_order_total,2500);
  const unknown=rows.find(r=>r.identity_segment==='uncertain');assert.equal(unknown.matured_30,1);assert.equal(unknown.f2_30,0);assert.equal(unknown.f2_90,1);
  const recent=rows.find(r=>r.month==='2026-12');assert.equal(recent.observed_first_customers,2);assert.equal(recent.matured_30,0);assert.equal(recent.f2_30,0);
  assert.equal(rows.reduce((s,r)=>s+r.observed_first_customers,0),4);db.close();
});
test('consent probe redacts API content and never succeeds on partial GraphQL errors',async t=>{
  const original=globalThis.fetch;t.after(()=>globalThis.fetch=original);
  let called=0;globalThis.fetch=async(url,opts)=>{called++;assert.equal(opts.redirect,'error');return new Response(JSON.stringify({data:{customers:{edges:[{node:{defaultEmailAddress:{emailAddress:'private@example.test'}}}],pageInfo:{hasNextPage:true}}}}));};
  assert.equal(await probeConsentRead('evil.example','dummy'),'shop_unverified');assert.equal(await probeConsentRead(JP,null),'credential_missing');assert.equal(called,0);
  assert.equal(await probeConsentRead(JP,'dummy'),'read_ok');
  globalThis.fetch=async()=>new Response(JSON.stringify({data:{customers:{edges:[],pageInfo:{hasNextPage:false}}},errors:[{message:'private detail'}]}));
  assert.equal(await probeConsentRead(JP,'dummy'),'graphql_error');
});

test('official ShopifyQL figures are an independent source; never substitute order snapshots',async t=>{
  const {fetchOfficialSales}=await import('../src/services/official-sales.ts');
  const original=globalThis.fetch;t.after(()=>globalThis.fetch=original);
  const fields=['orders','total_sales','net_sales','average_order_value'];
  const opts={domain:JP,token:'dummy',start:'2026-12-16',end:'2026-12-22'};
  globalThis.fetch=async(url,o)=>{
    assert.ok(JSON.parse(o.body).query.includes('SINCE 2026-12-16 UNTIL 2026-12-22'));
    return new Response(JSON.stringify({data:{shop:{currencyCode:'JPY',ianaTimezone:'Asia/Tokyo'},shopifyqlQuery:{parseErrors:[],tableData:{columns:fields.map(name=>({name})),rows:[{orders:'12',total_sales:'12345',net_sales:'11000',average_order_value:'916.666'}]}}}}));
  };
  const result=await fetchOfficialSales(opts);assert.equal(result.status,'complete');assert.equal(result.totalSales,12345);assert.equal(result.netSales,11000);assert.equal(result.source,'shopifyql_sales');
  globalThis.fetch=async()=>new Response(JSON.stringify({errors:[{message:'missing permissions'}]}));
  assert.equal((await fetchOfficialSales(opts)).status,'unavailable');
  assert.equal((await fetchOfficialSales({...opts,start:'2026-13-01'})).status,'unavailable');
});

test('actual order upsert SQL cannot resurrect a cancelled order or store a new raw payload beyond the test flag',async()=>{
  const {readFileSync}=await import('node:fs');
  const source=readFileSync(new URL('../src/services/shopify-orders.ts',import.meta.url),'utf8');
  const m=source.match(/INSERT INTO shopify_orders \(([\s\S]*?)\) VALUES \(([^)]*)\)([\s\S]*?)`/);
  assert.ok(m);
  const names=m[1].split(',').map(x=>x.trim());
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE shopify_orders('+names.map(n=>n==='shopify_order_id'?n+' TEXT PRIMARY KEY':n+' TEXT').join(',')+')');
  const sql=m[0].slice(0,-1), values=(patch)=>names.map(n=>patch[n]??null);
  db.prepare(sql).run(...values({shopify_order_id:'12345',shop_domain:JP,cancelled_at:'2026-12-22T04:00:00Z',financial_status:'refunded',raw_payload:'{"test":true}'}));
  db.prepare(sql).run(...values({shopify_order_id:'12345',shop_domain:JP,financial_status:'paid',raw_payload:'{"test":false}'}));
  const row=db.prepare('SELECT cancelled_at,financial_status,raw_payload FROM shopify_orders').get();
  assert.equal(row.cancelled_at,'2026-12-22T04:00:00Z');assert.equal(row.financial_status,'refunded');assert.equal(row.raw_payload,'{"test":true}');
  assert.match(source,/typeof order\.test === 'boolean' \? JSON\.stringify\(\{test:order\.test\}\) : null/);
  db.close();
});

test('current adjusted total is separate; missing price cannot become zero',()=>{
  const a=summarizeOrders([live(1,{total_price:2000,current_total_price:1400}),live(2,{total_price:500,current_total_price:500})]);
  assert.equal(a.grossSales,2500);assert.equal(a.currentOrderTotal,1900);assert.equal(a.netSales,null);
  assert.equal(summarizeOrders([live(1),live(2,{current_total_price:500})]).currentOrderTotal,null);
});

test('excluded orders are still part of the observed ID coverage audit',()=>{
  const a=reconcileOrders([ledger(1),ledger(2,{financial_status:'refunded'})],[live(1),live(3,{financial_status:'refunded'})]);
  assert.equal(a.onlyD1Eligible,0);assert.equal(a.onlyShopifyEligible,0);
  assert.equal(a.onlyD1Observed,1);assert.equal(a.onlyShopifyObserved,1);
  assert.equal(a.recordMatched,false);
});
test('historical test metadata is never silently treated as verified',()=>{
  const a=reconcileOrders([ledger(1,{known_test:-1})],[live(1)]);
  assert.equal(a.unverifiedTestStatus,1);assert.equal(a.recordMatched,false);
  const db=dbFixture();insert(db,1,'111','2026-12-22T00:00:00Z');
  db.prepare('UPDATE shopify_orders SET raw_payload=NULL').run();
  const q=ledgerReconciliationQuery('2026-12-22','2026-12-23',JP);
  assert.equal(db.prepare(q.sql).all(...q.binds)[0].known_test,-1);db.close();
});
test('same day is not necessarily the same instant and excluded state differences are audited',()=>{
  const a=reconcileOrders([ledger(1,{financial_status:'refunded',cancelled_at:'2026-12-23T00:00:00Z'})],[live(1,{financial_status:'voided',processed_at:'2026-12-22T03:00:00Z'})]);
  assert.equal(a.processedDayMismatch,0);assert.equal(a.processedInstantMismatch,1);
  assert.equal(a.financialStatusMismatch,1);assert.equal(a.cancellationStatusMismatch,1);
  assert.equal(a.recordMatched,false);
});
