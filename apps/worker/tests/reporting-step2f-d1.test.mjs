import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createRequire} from 'node:module';
import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildRepairPlan} from '../scripts/reporting-repair-plan.mjs';
import {compileD1RepairBatches,assessD1Receipt,BATCH_LIMIT} from '../scripts/reporting-repair-d1-batch.mjs';

const SHOP='fixture-shop.example.invalid';
const at='2024-05-10T00:00:00Z',updated='2024-05-12T00:00:00Z';
const money=n=>({shopMoney:{amount:String(n),currencyCode:'JPY'}});
const source=(n,patch={})=>({id:`gid://shopify/Order/${n}`,name:`#${n}`,createdAt:at,processedAt:at,updatedAt:updated,cancelledAt:null,test:false,displayFinancialStatus:'PAID',displayFulfillmentStatus:'FULFILLED',customer:{id:'gid://shopify/Customer/88'},totalPriceSet:money(800),subtotalPriceSet:money(750),totalTaxSet:money(50),totalDiscountsSet:money(0),totalShippingPriceSet:money(0),lineItems:{pageInfo:{hasNextPage:false},nodes:[{id:`gid://shopify/LineItem/${n+20000}`,title:'Fixture product',quantity:1,originalUnitPriceSet:money(750),totalDiscountSet:money(0),product:{id:'gid://shopify/Product/1',productType:'Food'},variant:{id:'gid://shopify/ProductVariant/1',title:'Fixture'},sku:'FIXTURE',vendor:'FIXTURE',taxable:true,requiresShipping:true}]},...patch});
const ins=n=>({id:String(n),kind:'insert'}),status=n=>({id:String(n),kind:'status'}),hold=n=>({id:String(n),kind:'hold'});
const plan=(targets,source,ledger=[],existingItemIds=[])=>buildRepairPlan({expectedShop:SHOP,sourceShop:SHOP,sourceComplete:true,targets,source,ledger,existingItemIds});
const schema=`
CREATE TABLE shopify_orders(shopify_order_id TEXT PRIMARY KEY,shopify_order_number TEXT,shop_domain TEXT NOT NULL,customer_id TEXT,friend_id TEXT,shopify_customer_id TEXT,email TEXT,phone TEXT,total_price REAL NOT NULL,subtotal_price REAL,total_tax REAL,total_discounts REAL,total_shipping REAL,currency TEXT NOT NULL,financial_status TEXT,fulfillment_status TEXT,cancelled_at TEXT,processed_at TEXT NOT NULL,created_at_shopify TEXT NOT NULL,updated_at_shopify TEXT,ingested_via TEXT NOT NULL,customer_name TEXT,raw_payload TEXT);
CREATE TABLE shopify_order_items(shopify_line_item_id TEXT PRIMARY KEY,shopify_order_id TEXT NOT NULL,shopify_product_id TEXT,shopify_variant_id TEXT,sku TEXT,title TEXT,variant_title TEXT,product_type TEXT,vendor TEXT,quantity INTEGER NOT NULL,price REAL NOT NULL,total_discount REAL,taxable INTEGER,requires_shipping INTEGER,FOREIGN KEY(shopify_order_id) REFERENCES shopify_orders(shopify_order_id) ON DELETE CASCADE);
CREATE TABLE unrelated(id TEXT PRIMARY KEY,points INTEGER,consent TEXT,delivery TEXT);
INSERT INTO unrelated VALUES('fixture-user',17,'unknown','not_sent');
`;
// SQL fixture is constant development-only code. No arbitrary SQL input.
const statements=schema.trim().split(';').map(s=>s.trim()).filter(Boolean);
const realD1=process.env.REPORTING_D1_TEST==='1';
let Miniflare;
if(realD1){
  // Resolve the lockfile-pinned simulator already installed by Wrangler. In
  // pnpm layouts its real package path gives access to its own dependencies.
  const wranglerPackage=realpathSync(fileURLToPath(new URL('../node_modules/wrangler/package.json',import.meta.url)));
  const req=createRequire(wranglerPackage);
  ({Miniflare}=req('miniflare'));
  assert.equal(typeof Miniflare,'function','local D1 simulator required');
}
const engine=realD1?'local D1 binding':'SQLite model';
async function lab(){
  if(realD1){
    const mf=new Miniflare({modules:true,script:'export default {fetch(){return new Response("fixture only")}}',compatibilityDate:'2024-12-01',d1Databases:{DB:'00000000-0000-4000-8000-000000000099'},d1Persist:false});
    try{const db=await mf.getD1Database('DB');await db.batch(statements.map(s=>db.prepare(s)));return {db,close:()=>mf.dispose()};}catch(e){await mf.dispose();throw e;}
  }
  // Optional fast local model. CI separately requires the real D1 binding.
  const sq=new DatabaseSync(':memory:');sq.exec('PRAGMA foreign_keys=ON');
  for(const s of statements)sq.exec(s);
  const db={
    prepare(sql){const stmt=sq.prepare(sql);const bound=(args)=>({sql,args,async all(){return {success:true,results:stmt.all(...args)};},async run(){const r=stmt.run(...args);return {success:true,meta:{changes:Number(r.changes)}};}});return {...bound([]),bind:(...args)=>bound(args)};},
    async batch(list){sq.exec('BEGIN IMMEDIATE');try{const out=[];for(const s of list){const prepared=sq.prepare(s.sql);if(/^SELECT\b/i.test(s.sql))out.push({success:true,results:prepared.all(...s.args),meta:{changes:0}});else{const r=prepared.run(...s.args);out.push({success:true,meta:{changes:Number(r.changes)},results:[]});}}sq.exec('COMMIT');return out;}catch(e){sq.exec('ROLLBACK');throw e;}}
  };
  return {db,close:async()=>sq.close()};
}
const first=async(db,sql,...args)=>(await db.prepare(sql).bind(...args).all()).results[0];
const ledger=(db,n)=>first(db,'SELECT * FROM shopify_orders WHERE shopify_order_id=?',String(n));
const count=async(db,table)=>(await first(db,`SELECT COUNT(*) AS n FROM ${table}`)).n;
const send=async(db,batch)=>db.batch(batch.statements.map(s=>db.prepare(s.sql).bind(...s.binds)));
const commit=async(db,batch)=>{const results=await send(db,batch);assert.equal(assessD1Receipt(batch,results),'committed_reaudit_required');};
async function seed(db,n){const [b]=compileD1RepairBatches(plan([ins(n)],[source(n)]));await commit(db,b);await db.prepare("UPDATE shopify_orders SET customer_id='fixture-user',friend_id='fixture-line',email='fixture@example.invalid',raw_payload=NULL WHERE shopify_order_id=?").bind(String(n)).run();}
async function withLab(fn){const {db,close}=await lab();try{await fn(db);}finally{await close();}}

test(`${engine}: bounded batches, exact insertion and narrow forward status update`,()=>withLab(async db=>{
  await seed(db,900);
  const src=Array.from({length:50},(_,i)=>source(i+1));
  const p=plan([...src.map((_,i)=>ins(i+1)),status(900),hold(901)],[...src,source(900,{displayFinancialStatus:'REFUNDED',cancelledAt:updated})],[await ledger(db,900)]);
  const batches=compileD1RepairBatches(p);
  assert.ok(batches.length>1);
  for(const b of batches){assert.ok(b.statements.length<=BATCH_LIMIT);await commit(db,b);}
  assert.equal(await count(db,'shopify_orders'),51);
  assert.equal(await count(db,'shopify_order_items'),51);
  const old=await ledger(db,900);
  assert.equal(old.financial_status,'refunded');assert.equal(old.customer_id,'fixture-user');assert.equal(old.friend_id,'fixture-line');assert.equal(old.email,'fixture@example.invalid');assert.equal(JSON.parse(old.raw_payload).test,false);
  assert.equal((await ledger(db,1)).customer_id,null);
  assert.deepEqual({...await first(db,'SELECT * FROM unrelated')},{id:'fixture-user',points:17,consent:'unknown',delivery:'not_sent'});
}));
test(`${engine}: stale status precondition rolls back earlier order and items`,()=>withLab(async db=>{
  await seed(db,900);const [b]=compileD1RepairBatches(plan([ins(1),status(900)],[source(1),source(900,{displayFinancialStatus:'REFUNDED'})],[await ledger(db,900)]));
  await db.prepare('UPDATE shopify_orders SET total_price=801 WHERE shopify_order_id=?').bind('900').run();
  await assert.rejects(()=>send(db,b));assert.equal(await count(db,'shopify_orders'),1);assert.equal(await count(db,'shopify_order_items'),1);assert.equal((await ledger(db,900)).financial_status,'paid');
}));
test(`${engine}: item uniqueness failure rolls back earlier orders in the same batch`,()=>withLab(async db=>{
  await seed(db,900);await db.prepare('UPDATE shopify_order_items SET shopify_line_item_id=? WHERE shopify_order_id=?').bind('20002','900').run();
  const [b]=compileD1RepairBatches(plan([ins(1),ins(2)],[source(1),source(2)]));await assert.rejects(()=>send(db,b));assert.equal(await count(db,'shopify_orders'),1);assert.equal(await count(db,'shopify_order_items'),1);
}));
test(`${engine}: an already-arrived order stops the whole batch, no overwrite`,()=>withLab(async db=>{
  const [b]=compileD1RepairBatches(plan([ins(1),ins(2)],[source(1),source(2)]));await seed(db,2);
  await assert.rejects(()=>send(db,b));assert.equal(await count(db,'shopify_orders'),1);assert.equal((await ledger(db,2)).friend_id,'fixture-line');
}));
test(`${engine}: payload is preserved and changed test metadata stops batch`,()=>withLab(async db=>{
  await seed(db,900);await db.prepare('UPDATE shopify_orders SET raw_payload=? WHERE shopify_order_id=?').bind('{"test":false,"opaque":"fixture-a"}','900').run();
  const p=plan([status(900)],[source(900,{displayFinancialStatus:'PARTIALLY_REFUNDED'})],[await ledger(db,900)]);
  assert.ok(!JSON.stringify(p).includes('fixture-a'));
  const [b]=compileD1RepairBatches(p);await db.prepare('UPDATE shopify_orders SET raw_payload=? WHERE shopify_order_id=?').bind('{"test":false,"opaque":"fixture-b"}','900').run();
  await commit(db,b);assert.equal((await ledger(db,900)).raw_payload,'{"test":false,"opaque":"fixture-b"}');
  const [later]=compileD1RepairBatches(plan([ins(1),status(900)],[source(1),source(900,{displayFinancialStatus:'REFUNDED'})],[await ledger(db,900)]));
  await db.prepare('UPDATE shopify_orders SET raw_payload=? WHERE shopify_order_id=?').bind('{"test":true}','900').run();
  await assert.rejects(()=>send(db,later));assert.equal(await count(db,'shopify_orders'),1);assert.equal((await ledger(db,900)).financial_status,'partially_refunded');
}));
test(`${engine}: postcondition violation rolls back even a successful INSERT`,()=>withLab(async db=>{
  // Intentionally adversarial synthetic trigger, never a production schema change.
  await db.prepare("CREATE TRIGGER fixture_bad AFTER INSERT ON shopify_orders BEGIN UPDATE shopify_orders SET friend_id='bad' WHERE shopify_order_id=NEW.shopify_order_id; END").run();
  const [b]=compileD1RepairBatches(plan([ins(1)],[source(1)]));await assert.rejects(()=>send(db,b));assert.equal(await count(db,'shopify_orders'),0);assert.equal(await count(db,'shopify_order_items'),0);
}));
test(`${engine}: earlier committed batch is not undone or blindly replayed after later failure`,()=>withLab(async db=>{
  const batches=compileD1RepairBatches(plan([ins(1),ins(2)],[source(1),source(2)]),{maxOrders:1});
  await commit(db,batches[0]);await seed(db,2);await assert.rejects(()=>send(db,batches[1]));
  assert.equal(await count(db,'shopify_orders'),2);
  const retry=plan([ins(1),ins(2)],[source(1),source(2)],[await ledger(db,1),await ledger(db,2)]);
  assert.equal(retry.actions.length,0);assert.equal(retry.holds.length,2);
}));
test('compiler rejects oversize order, repeated action, wrong ownership and unsafe bound values',()=>{
  const s=source(1);s.lineItems.nodes=Array.from({length:50},(_,i)=>({...s.lineItems.nodes[0],id:`gid://shopify/LineItem/${30000+i}`}));
  assert.throws(()=>compileD1RepairBatches(plan([ins(1)],[s])),/order_exceeds_batch_budget/);
  const p=plan([ins(1)],[source(1)]);assert.throws(()=>compileD1RepairBatches({...p,actions:[...p.actions,...p.actions]}),/duplicate_order/);
  assert.throws(()=>compileD1RepairBatches({...p,actions:[{...p.actions[0],items:[{...p.actions[0].items[0],shopify_order_id:'2'}]}]}),/item_owner_mismatch/);
  assert.throws(()=>compileD1RepairBatches({...p,actions:[{...p.actions[0],order:{...p.actions[0].order,total_price:NaN}}]}),/invalid_bind_value/);
});
test('receipt lost, malformed, partial or zero-change is unknown and requires re-audit',()=>{
  const [b]=compileD1RepairBatches(plan([ins(1)],[source(1)]));
  const good=b.statements.map(s=>s.kind==='guard'?{success:true,results:[{guard_ok:1}]}:{success:true,meta:{changes:1}});
  assert.equal(assessD1Receipt(b,good),'committed_reaudit_required');
  for(const r of [undefined,[],good.slice(1),good.map((x,i)=>i===0?{success:true,results:[{guard_ok:0}]}:x),good.map((x,i)=>b.statements[i].kind==='write'?{success:true,meta:{changes:0}}:x)])assert.equal(assessD1Receipt(b,r),'unknown_reaudit');
});
