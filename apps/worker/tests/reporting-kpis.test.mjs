import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { period, jstDate, addDays, money, ratio, summarizeOrders, orderWhere, d1SalesSelect, fromD1, fetchOrderSnapshot } from '../src/services/reporting-kpis.ts';
import { reportingIdentityCtes, kpiBarSql } from '../src/services/reporting-identity.ts';

const makeOrder=(id,patch={})=>({id,processed_at:'2026-12-22T07:00:00+09:00',currency:'JPY',test:false,financial_status:'paid',cancelled_at:null,total_price:'1000',subtotal_price:'900',total_discounts:'200',customer:{id:11},...patch});
test('JST inclusive dates, leap day and invalid period',()=>{
  assert.equal(period('2026-02-29','2026-03-01'),null);
  assert.equal(period('2026-12-23','2026-12-22'),null);
  assert.equal(addDays('2028-02-29',1),'2028-03-01');
  assert.equal(jstDate('2026-12-22T15:00:00Z'),'2026-12-23');
  assert.deepEqual(period('2026-12-22','2026-12-22'),{start:'2026-12-22',end:'2026-12-22',endExclusive:'2026-12-23'});
});
test('order totals do not deduct discounts twice; accounting net sales is not inferred',()=>{
  const s=summarizeOrders([makeOrder(1),makeOrder(2,{customer:null,subtotal_price:null})]);
  assert.equal(s.grossSales,2000);assert.equal(s.netSales,null);assert.equal(s.productSubtotal,null);
  assert.equal(s.uniqueCustomers,1);assert.equal(s.totalDiscounts,400);assert.equal(s.discountRatio,16.67);assert.equal(s.aov,1000);
  assert.equal(ratio(50,200,1),25);assert.equal(ratio(0,0),0);assert.equal(money(''),null);assert.equal(money('10.25'),null);
  assert.throws(()=>summarizeOrders([makeOrder(3,{total_price:''})]));
});
const opts={domain:'test.myshopify.com',token:'fake-token',from:'2026-12-22',endExclusive:'2026-12-23'};
const response=(orders,link='')=>new Response(JSON.stringify({orders}),{status:200,headers:{link}});
const next='https://test.myshopify.com/admin/api/2024-10/orders.json?page_info=next';
function mock(t,fn){const original=globalThis.fetch;globalThis.fetch=fn;t.after(()=>globalThis.fetch=original);}
test('live pagination, cancelled/refunded/test/voided and end-exclusive',async t=>{
  let n=0;mock(t,async()=>++n===1?response([makeOrder(1),makeOrder(2,{test:true}),makeOrder(3,{financial_status:'refunded'}),makeOrder(4,{cancelled_at:'2026-12-22'})],`<${next}>; rel="next"`):
    response([makeOrder(5,{processed_at:'2026-12-21T15:00:00Z'}),makeOrder(6,{processed_at:'2026-12-22T15:00:00Z'}),makeOrder(7,{financial_status:'voided'})]));
  const r=await fetchOrderSnapshot(opts);assert.equal(r.status,'complete');assert.deepEqual(r.orders.map(o=>o.id),[1,5]);
});
test('page limit is not a complete snapshot',async t=>{
  mock(t,async()=>response([makeOrder(1)],`<${next}>; rel="next"`));
  assert.deepEqual(await fetchOrderSnapshot({...opts,maxPages:1}),{status:'incomplete',reason:'page_limit'});
});
test('unsafe cursor does not disclose token to another origin',async t=>{
  let n=0;mock(t,async()=>{n++;return response([makeOrder(1)],'<https://example.com/admin/api/2024-10/orders.json?page_info=next>; rel="next"')});
  assert.equal((await fetchOrderSnapshot(opts)).reason,'unsafe_cursor');assert.equal(n,1);
});
test('duplicate IDs are not successful',async t=>{
  mock(t,async()=>response([makeOrder(1),makeOrder(1)]));assert.equal((await fetchOrderSnapshot(opts)).status,'incomplete');
});
test('malformed data cannot turn into a zero or partial success',async t=>{
  mock(t,async()=>new Response('{}'));assert.equal((await fetchOrderSnapshot(opts)).status,'incomplete');
});
test('wrong currency is not a valid JPY snapshot',async t=>{
  mock(t,async()=>response([makeOrder(1,{currency:'USD'})]));assert.equal((await fetchOrderSnapshot(opts)).status,'incomplete');
});
test('HTTP failure is not a complete snapshot',async t=>{
  mock(t,async()=>new Response('',{status:503}));assert.equal((await fetchOrderSnapshot(opts)).status,'unavailable');
});
function dbFixture(){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE customers(customer_id TEXT,shopify_customer_id_jp TEXT,shopify_customer_id_us TEXT,line_user_id TEXT);
    CREATE TABLE friends(id TEXT,line_user_id TEXT,line_account_id TEXT);
    CREATE TABLE loyalty_points(shopify_customer_id TEXT,friend_id TEXT);
    CREATE TABLE customer_links(shopify_customer_id TEXT,line_friend_id TEXT);
    CREATE TABLE shopify_orders(shopify_order_id TEXT PRIMARY KEY,shopify_customer_id TEXT,friend_id TEXT,processed_at TEXT,currency TEXT,cancelled_at TEXT,financial_status TEXT,total_price REAL,subtotal_price REAL,total_discounts REAL,raw_payload TEXT,shop_domain TEXT,customer_id TEXT);
  `);
  return db;
}
function insertOrder(db,id,sid,friend,patch={}){
  const o=makeOrder(id,patch);
  db.prepare('INSERT INTO shopify_orders VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(String(id),sid,friend,o.processed_at,o.currency,o.cancelled_at,o.financial_status,Number(o.total_price),Number(o.subtotal_price),Number(o.total_discounts),JSON.stringify({test:o.test}),patch.shop_domain??'yasuhide-koizumi.myshopify.com',patch.customer_id??null);
}
test('D1 snapshot uses identical JST boundaries and amounts',()=>{
  const db=dbFixture();
  insertOrder(db,1,'11',null,{processed_at:'2026-12-21T15:00:00Z'});
  insertOrder(db,2,'11',null,{processed_at:'2026-12-22T23:59:59+09:00'});
  insertOrder(db,3,'11',null,{processed_at:'2026-12-22T15:00:00Z'});
  insertOrder(db,4,'22',null,{test:true});
  insertOrder(db,5,'22',null,{financial_status:'refunded'});
  insertOrder(db,6,'22',null,{cancelled_at:'2026-12-22'});
  insertOrder(db,7,'22',null,{financial_status:'voided'});
  const w=orderWhere('2026-12-22','2026-12-23');
  const s=fromD1(db.prepare(`SELECT ${d1SalesSelect()} FROM shopify_orders WHERE ${w.sql}`).get(...w.binds));
  const live=summarizeOrders([makeOrder(1),makeOrder(2)]);assert.deepEqual(s,live);
  db.exec('UPDATE shopify_orders SET total_price=NULL WHERE shopify_order_id=1');
  assert.throws(()=>fromD1(db.prepare(`SELECT ${d1SalesSelect()} FROM shopify_orders WHERE ${w.sql}`).get(...w.binds)));
  db.close();
});
test('identity: exact current agreement only; placeholders, conflicts and ambiguity never count as confirmed',()=>{
  const db=dbFixture();const f=db.prepare('INSERT INTO friends VALUES(?,?,?)');
  f.run('real1','U'+'1'.repeat(32),'account');f.run('real2','U'+'2'.repeat(32),'account');
  f.run('real3','U'+'3'.repeat(32),'account');f.run('real4','U'+'4'.repeat(32),'account');
  f.run('real5','U'+'5'.repeat(32),'account');f.run('p1','shopify:11',null);f.run('p2','shopify:22',null);
  const l=db.prepare('INSERT INTO loyalty_points VALUES(?,?)'),cl=db.prepare('INSERT INTO customer_links VALUES(?,?)');
  l.run('11','p1');cl.run('11','real1');l.run('22','p2');l.run('33','real3');cl.run('33','real4');l.run('44','real2');cl.run('55','real2');
  db.prepare('INSERT INTO customers VALUES(?,?,?,?)').run('c6','66',null,'U'+'5'.repeat(32));
  const fixtures=[
    ['11','real1','confirmed_line'],['11','p1','confirmed_line'],['11',null,'confirmed_line'],
    ['11','missing','conflict'],['11','real2','conflict'],['22','p2','placeholder_only'],
    ['22','real1','conflict'],['33','real3','ambiguous'],['44','real2','ambiguous'],['55',null,'ambiguous'],
    ['66',null,'confirmed_line'],['77',null,'no_evidence'],['77','real1','conflict'],[null,null,'no_shopify_id']];
  fixtures.forEach(([sid,friend],i)=>insertOrder(db,i+1,sid,friend));
  const before=db.prepare('SELECT * FROM shopify_orders ORDER BY CAST(shopify_order_id AS INT)').all();
  const w=orderWhere('2026-12-22','2026-12-23','o');
  const rows=db.prepare(`WITH ${reportingIdentityCtes(w.sql)} SELECT identity_state FROM report_orders ORDER BY CAST(shopify_order_id AS INT)`).all(...w.binds);
  assert.deepEqual(rows.map(r=>r.identity_state),fixtures.map(f=>f[2]));
  assert.deepEqual(db.prepare('SELECT * FROM shopify_orders ORDER BY CAST(shopify_order_id AS INT)').all(),before);
  db.close();
});

test('KPI bar uses confirmed amount divided by total, rejects other shop orders and future dates',()=>{
  const db=dbFixture();
  db.prepare('INSERT INTO friends VALUES(?,?,?)').run('real','U'+'a'.repeat(32),'account');
  db.prepare('INSERT INTO customer_links VALUES(?,?)').run('11','real');
  insertOrder(db,1,'11','real',{total_price:'500'});
  insertOrder(db,2,'22',null,{total_price:'1500'});
  insertOrder(db,3,'11','real',{total_price:'999',shop_domain:'another.myshopify.com'});
  insertOrder(db,4,'11','real',{total_price:'999',processed_at:'2026-12-23T00:00:00+09:00'});
  const w=orderWhere(undefined,'2026-12-23','o','yasuhide-koizumi.myshopify.com');
  const r=db.prepare(kpiBarSql(w.sql)).get('2026-12-22','2026-12-21','2026-12-21','2026-12-14','2026-12-01','2026-11-01','2026-09-24',...w.binds);
  assert.equal(r.today_orders,2); assert.equal(r.month_revenue,2000); assert.equal(r.month_line_revenue,500); assert.equal(ratio(r.month_line_revenue,r.month_revenue,1),25);
  db.prepare('INSERT INTO customers VALUES(?,?,?,?)').run('foreign',null,'11',null);
  const r2=db.prepare(kpiBarSql(w.sql)).get('2026-12-22','2026-12-21','2026-12-21','2026-12-14','2026-12-01','2026-11-01','2026-09-24',...w.binds);
  assert.equal(r2.month_line_revenue,0);
  db.exec("DELETE FROM customers; UPDATE shopify_orders SET customer_id='wrong' WHERE shopify_order_id='1'");
  const r3=db.prepare(kpiBarSql(w.sql)).get('2026-12-22','2026-12-21','2026-12-21','2026-12-14','2026-12-01','2026-11-01','2026-09-24',...w.binds);
  assert.equal(r3.month_line_revenue,0);
  db.close();
});
