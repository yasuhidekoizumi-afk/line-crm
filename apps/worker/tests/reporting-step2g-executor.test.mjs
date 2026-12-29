import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createRequire} from 'node:module';
import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildRepairPlan,statementsFor} from '../scripts/reporting-repair-plan.mjs';
import {prepareD1Repair,reauditD1Evidence} from '../scripts/reporting-repair-executor.mjs';

const SHOP='fixture-shop.example.invalid',at='2024-05-10T00:00:00Z',updated='2024-05-12T00:00:00Z';
const m=n=>({shopMoney:{amount:String(n),currencyCode:'JPY'}});
function source(n,patch={}){
  return {id:`gid://shopify/Order/${n}`,name:`#${n}`,createdAt:at,processedAt:at,updatedAt:updated,cancelledAt:null,test:false,displayFinancialStatus:'PAID',displayFulfillmentStatus:'FULFILLED',customer:{id:'gid://shopify/Customer/88'},totalPriceSet:m(800),subtotalPriceSet:m(750),totalTaxSet:m(50),totalDiscountsSet:m(0),totalShippingPriceSet:m(0),lineItems:{pageInfo:{hasNextPage:false},nodes:[{id:`gid://shopify/LineItem/${n+20000}`,title:'Fixture product',quantity:1,originalUnitPriceSet:m(750),totalDiscountSet:m(0),product:{id:'gid://shopify/Product/1',productType:'Food'},variant:{id:'gid://shopify/ProductVariant/1',title:'Fixture'},sku:'FIXTURE',vendor:'FIXTURE',taxable:true,requiresShipping:true}]},...patch};
}
const target=(n,kind='insert')=>({id:String(n),kind});
const schema=`
CREATE TABLE shopify_orders(shopify_order_id TEXT PRIMARY KEY,shopify_order_number TEXT,shop_domain TEXT NOT NULL,customer_id TEXT,friend_id TEXT,shopify_customer_id TEXT,email TEXT,phone TEXT,total_price REAL NOT NULL,subtotal_price REAL,total_tax REAL,total_discounts REAL,total_shipping REAL,currency TEXT NOT NULL,financial_status TEXT,fulfillment_status TEXT,cancelled_at TEXT,source_name TEXT,landing_site TEXT,referring_site TEXT,tags TEXT,customer_orders_count INTEGER,processed_at TEXT NOT NULL,created_at_shopify TEXT NOT NULL,updated_at_shopify TEXT,ingested_via TEXT NOT NULL,customer_name TEXT,raw_payload TEXT,ingested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')));
CREATE TABLE shopify_order_items(shopify_line_item_id TEXT PRIMARY KEY,shopify_order_id TEXT NOT NULL,shopify_product_id TEXT,shopify_variant_id TEXT,sku TEXT,title TEXT,variant_title TEXT,product_type TEXT,vendor TEXT,quantity INTEGER NOT NULL,price REAL NOT NULL,total_discount REAL,taxable INTEGER DEFAULT 1,requires_shipping INTEGER DEFAULT 1,FOREIGN KEY(shopify_order_id) REFERENCES shopify_orders(shopify_order_id) ON DELETE CASCADE);
CREATE TABLE unrelated(id TEXT PRIMARY KEY,points INTEGER,consent TEXT,delivery TEXT);
INSERT INTO unrelated VALUES('fixture-user',17,'unknown','not_sent');
`;
const statements=schema.trim().split(';').map(s=>s.trim()).filter(Boolean);
const realD1=process.env.REPORTING_D1_TEST==='1';
let Miniflare;
if(realD1){const req=createRequire(realpathSync(fileURLToPath(new URL('../node_modules/wrangler/package.json',import.meta.url))));({Miniflare}=req('miniflare'));}
const engine=realD1?'local D1 binding':'SQLite model';
async function lab(){
  if(realD1){
    const mf=new Miniflare({modules:true,script:'export default {fetch(){return new Response("fixture only")}}',compatibilityDate:'2024-12-01',d1Databases:{DB:'00000000-0000-4000-8000-000000000098'},d1Persist:false});
    try{const db=await mf.getD1Database('DB');await db.batch(statements.map(s=>db.prepare(s)));return {db,close:()=>mf.dispose()};}catch(e){await mf.dispose();throw e;}
  }
  const sq=new DatabaseSync(':memory:');sq.exec('PRAGMA foreign_keys=ON');
  for(const s of statements)sq.exec(s);
  const db={
    prepare(sql){const stmt=sq.prepare(sql);const bound=args=>({sql,args,async all(){return {success:true,results:stmt.all(...args)};},async run(){const r=stmt.run(...args);return {success:true,meta:{changes:Number(r.changes)}};}});return {...bound([]),bind:(...args)=>bound(args)};},
    async batch(list){sq.exec('BEGIN IMMEDIATE');try{const out=[];for(const s of list){const st=sq.prepare(s.sql);if(/^SELECT\b/i.test(s.sql))out.push({success:true,results:st.all(...s.args),meta:{changes:0}});else{const r=st.run(...s.args);out.push({success:true,meta:{changes:Number(r.changes)},results:[]});}}sq.exec('COMMIT');return out;}catch(e){sq.exec('ROLLBACK');throw e;}},
    withSession(bookmark){assert.equal(bookmark,'first-primary');return this;}
  };
  return {db,close:async()=>sq.close()};
}
async function withLab(fn){const {db,close}=await lab();try{await fn(db);}finally{await close();}}
const run=(db,sql,...args)=>db.prepare(sql).bind(...args).run();
const rows=async(db,sql,...args)=>(await db.prepare(sql).bind(...args).all()).results;
const order=async(db,n)=>(await rows(db,'SELECT * FROM shopify_orders WHERE shopify_order_id=?',String(n)))[0];
const count=async db=>(await rows(db,'SELECT COUNT(*) AS n FROM shopify_orders'))[0].n;
const scope=(targets)=>({runId:'fixture-repair-01',bindingTag:'fixture-binding',releaseSha:'a'.repeat(40),expectedShop:SHOP,targets});
const journalLog=()=>{const events=[];return {events,journal:async e=>{events.push(e);return true;}}};
function fetched(src){return {sourceShop:SHOP,sourceComplete:true,observedAt:Date.now(),source:structuredClone(src)};}
function approval(review,patch={}){
 const now=Date.now();
 return {reviewDigest:review.reviewDigest,runId:review.runId,bindingTag:review.bindingTag,releaseSha:review.releaseSha,approvalId:'fixture-approval',maintenanceStart:now-1000,maintenanceEnd:now+600_000,pendingWorkChecked:true,bindingVerified:true,recoveryEvidenceId:'fixture-recovery',recoveryCapturedAt:now-100,...patch};
}
async function seed(db,n){
 const p=buildRepairPlan({expectedShop:SHOP,sourceShop:SHOP,sourceComplete:true,targets:[target(n)],source:[source(n)],ledger:[]});
 await db.batch(statementsFor(p.actions[0]).map(s=>db.prepare(s.sql).bind(...s.binds)));
 await run(db,"UPDATE shopify_orders SET customer_id='fixture-user',friend_id='fixture-line',email='fixture@example.invalid',raw_payload=NULL WHERE shopify_order_id=?",String(n));
}
function instrument(db,{batch,all}={}){
 let calls=0;
 const wrapped={withSession(arg){
   assert.equal(arg,'first-primary');
   const session=db.withSession(arg);
   return {prepare(sql){const p=session.prepare(sql);return {bind(...args){const b=p.bind(...args);return {underlying:b,all:()=>all?all(()=>b.all(),sql,args):b.all()};}};},async batch(list){calls++;const send=()=>session.batch(list.map(s=>s.underlying));return batch?batch(send,calls):send();}};
 }};
 return {db:wrapped,calls:()=>calls};
}
async function prepare(db,targets,readSource,patch={}){
 const j=journalLog();let evidence;
 const op=await prepareD1Repair({db,scope:scope(targets),readSource,journal:j.journal,monitor:async()=>true,persistEvidence:async e=>{evidence=e;return true;},...patch});
 return {...op,events:j.events,evidence};
}

test(`${engine}: full dry-run, exact batches, status isolation, identities and KPI proof`,()=>withLab(async db=>{
 await seed(db,900);await seed(db,901);
 const heldBefore=await order(db,901),statusBefore=await order(db,900);
 const src=Array.from({length:25},(_,i)=>source(i+1));src[0].lineItems.nodes.push({...src[0].lineItems.nodes[0],id:'gid://shopify/LineItem/40000',quantity:2});
 src.push(source(900,{displayFinancialStatus:'REFUNDED'}));
 const watched=instrument(db);
 const op=await prepare(watched.db,[...Array.from({length:25},(_,i)=>target(i+1)),target(900,'status'),target(901,'hold')],async()=>fetched(src));
 assert.equal(watched.calls(),0);assert.equal(await count(db),2);assert.equal(op.review.summary.inserts,25);assert.equal(op.review.summary.items,26);assert.equal(op.review.summary.statusUpdates,1);assert.equal(op.review.summary.held,1);assert.ok(op.review.summary.maxStatements<=40);
 assert.equal(op.review.expectedAfter.originalOrderJPY,20800);assert.equal(op.review.expectedAfter.items,27);assert.equal(op.review.expectedAfter.statuses.refunded,1);
 const result=await op.execute(approval(op.review));assert.equal(result.status,'verified_complete');assert.equal(result.submittedBatches,op.review.summary.batches);assert.equal(result.verifiedBatches,result.submittedBatches);assert.deepEqual(result.targetOrderMetrics,op.review.expectedAfter);
 assert.equal(await count(db),27);assert.equal((await order(db,1)).friend_id,null);
 const later=await order(db,900);assert.deepEqual({...later},{...statusBefore,financial_status:'refunded',raw_payload:'{"test":false}'});
 assert.deepEqual(await order(db,901),heldBefore);
 assert.deepEqual({...((await rows(db,'SELECT * FROM unrelated'))[0])},{id:'fixture-user',points:17,consent:'unknown',delivery:'not_sent'});
 assert.equal(op.events.filter(e=>e.event==='intent').length,result.verifiedBatches);assert.ok(!JSON.stringify(op.events).includes('fixture@example.invalid'));assert.ok(!JSON.stringify(op.review).includes('fixture@example.invalid'));
 assert.ok((await op.reaudit()).batches.every(b=>b.state==='matches_expected_after'));
 assert.deepEqual(await reauditD1Evidence({db:watched.db,evidence:op.evidence,verifiedBindingTag:op.review.bindingTag}),await op.reaudit());
 assert.equal((await op.execute(approval(op.review))).status,'already_consumed');
}));
test(`${engine}: invalid approval, binding, maintenance, recovery and expiry do not submit`,()=>withLab(async db=>{
 const watched=instrument(db);
 for(const patch of [{reviewDigest:'bad'},{bindingTag:'wrong'},{releaseSha:'b'.repeat(40)},{pendingWorkChecked:false},{recoveryCapturedAt:0},{maintenanceEnd:Date.now()-1},{approvalId:''}]){
  const op=await prepare(watched.db,[target(1)],async()=>fetched([source(1)]));
  assert.equal((await op.execute(approval(op.review,patch))).status,'approval_rejected');
 }
 assert.equal(watched.calls(),0);assert.equal(await count(db),0);
}));
test(`${engine}: source revision between preview and execution changes digest and blocks writes`,()=>withLab(async db=>{
 const watched=instrument(db);let calls=0;
 const op=await prepare(watched.db,[target(1)],async()=>fetched([source(1,++calls===1?{}:{totalPriceSet:m(801)})]));
 assert.equal((await op.execute(approval(op.review))).status,'preflight_changed_reaudit');assert.equal(watched.calls(),0);
}));
test(`${engine}: unexpected item collision or incomplete source blocks preview`,()=>withLab(async db=>{
 await seed(db,900);const src=source(1);src.lineItems.nodes[0].id='gid://shopify/LineItem/20900';
 const watched=instrument(db);
 await assert.rejects(()=>prepare(watched.db,[target(1)],async()=>fetched([src])),/preflight_failed_reaudit/);
 await assert.rejects(()=>prepare(watched.db,[target(2)],async()=>({...fetched([source(2)]),sourceComplete:false})),/preflight_failed_reaudit/);
 await assert.rejects(()=>prepare(watched.db,[target(3)],async()=>fetched([source(3,{test:true})])),/preflight_failed_reaudit/);
 await assert.rejects(()=>prepare(watched.db,[target(4)],async()=>({...fetched([source(4)]),observedAt:0})),/preflight_failed_reaudit/);
 assert.equal(watched.calls(),0);
}));
test(`${engine}: status-only repair refuses disagreement in existing item money or quantity`,()=>withLab(async db=>{
 await seed(db,900);
 await run(db,'UPDATE shopify_order_items SET quantity=2 WHERE shopify_order_id=?','900');
 const watched=instrument(db);
 await assert.rejects(()=>prepare(watched.db,[target(900,'status')],async()=>fetched([source(900,{displayFinancialStatus:'REFUNDED'})])),/preflight_failed_reaudit/);
 assert.equal(watched.calls(),0);
}));
test(`${engine}: explicit hold is not repaired and unexpected already present order blocks preview`,()=>withLab(async db=>{
 await seed(db,900);
 const watched=instrument(db);
 await assert.rejects(()=>prepare(watched.db,[target(900)],async()=>fetched([source(900)])),/preflight_failed_reaudit/);
 const op=await prepare(watched.db,[target(900,'hold'),target(1)],async()=>fetched([source(1)]));
 assert.equal((await op.execute(approval(op.review))).status,'verified_complete');assert.equal((await order(db,900)).friend_id,'fixture-line');
}));
test(`${engine}: preflight detects production-style schema triggers rather than executing them`,()=>withLab(async db=>{
 await run(db,"CREATE TRIGGER fixture_guard AFTER INSERT ON shopify_orders BEGIN UPDATE unrelated SET points=0; END");
 const watched=instrument(db);
 await assert.rejects(()=>prepare(watched.db,[target(1)],async()=>fetched([source(1)])),/preflight_failed_reaudit/);
 assert.equal(watched.calls(),0);assert.equal((await rows(db,'SELECT points FROM unrelated'))[0].points,17);
}));
test(`${engine}: trigger appearing after review fails transaction; no side effects`,()=>withLab(async db=>{
 const watched=instrument(db,{batch:async send=>{await run(db,"CREATE TRIGGER fixture_guard AFTER INSERT ON shopify_orders BEGIN UPDATE unrelated SET points=0; END");return send();}});
 const op=await prepare(watched.db,[target(1)],async()=>fetched([source(1)]));
 assert.equal((await op.execute(approval(op.review))).status,'unknown_reaudit');
 assert.equal(await count(db),0);assert.equal((await rows(db,'SELECT points FROM unrelated'))[0].points,17);
 assert.equal((await op.reaudit()).batches[0].state,'matches_before');
}));
test(`${engine}: changed protected status row at submission rolls back without overwriting`,()=>withLab(async db=>{
 await seed(db,900);
 const watched=instrument(db,{batch:async send=>{await run(db,"UPDATE shopify_orders SET friend_id='fixture-new' WHERE shopify_order_id=?",'900');return send();}});
 const op=await prepare(watched.db,[target(900,'status')],async()=>fetched([source(900,{displayFinancialStatus:'REFUNDED'})]));
 assert.equal((await op.execute(approval(op.review))).status,'unknown_reaudit');
 assert.equal((await order(db,900)).friend_id,'fixture-new');assert.equal((await order(db,900)).financial_status,'paid');
 assert.equal((await op.reaudit()).batches[0].state,'mixed_or_changed');
}));
test(`${engine}: lost response after commit stops later batches; read-only audit distinguishes before/after`,()=>withLab(async db=>{
 const src=Array.from({length:12},(_,i)=>source(i+1));
 const watched=instrument(db,{batch:async send=>{await send();throw new Error('fixture response lost with private marker');}});
 const op=await prepare(watched.db,src.map((_,i)=>target(i+1)),async()=>fetched(src));
 const result=await op.execute(approval(op.review));assert.equal(result.status,'unknown_reaudit');assert.equal(watched.calls(),1);assert.equal(result.verifiedBatches,0);
 assert.ok(!JSON.stringify(result).includes('private marker'));
 const audit=await op.reaudit();assert.equal(audit.batches[0].state,'matches_expected_after');assert.ok(audit.batches.slice(1).every(x=>x.state==='matches_before'));
 assert.deepEqual(await reauditD1Evidence({db:watched.db,evidence:op.evidence,verifiedBindingTag:op.review.bindingTag}),audit);
 assert.equal((await reauditD1Evidence({db:watched.db,evidence:op.evidence,verifiedBindingTag:'wrong'})).status,'reaudit_unavailable');
 assert.equal((await op.execute(approval(op.review))).status,'already_consumed');assert.equal(watched.calls(),1);
}));
test(`${engine}: failure to persist intent or receipt stops without automatic retry`,()=>withLab(async db=>{
 const watched=instrument(db);
 let op=await prepare(watched.db,[target(1)],async()=>fetched([source(1)]),{journal:async e=>e.event!=='intent'});
 assert.equal((await op.execute(approval(op.review))).status,'journal_unavailable');assert.equal(watched.calls(),0);assert.equal(await count(db),0);
 op=await prepare(watched.db,[target(1),target(2)],async()=>fetched([source(1),source(2)]),{journal:async e=>e.event!=='verified'});
 assert.equal((await op.execute(approval(op.review))).status,'receipt_persistence_failed_reaudit');assert.equal(watched.calls(),1);assert.equal(await count(db),2);
}));
test(`${engine}: maintenance monitor stops after first batch; completion not claimed`,()=>withLab(async db=>{
 let applications=0;
 const watched=instrument(db,{batch:async send=>{applications++;return send();}});
 const src=Array.from({length:8},(_,i)=>source(i+1));
 const op=await prepare(watched.db,src.map((_,i)=>target(i+1)),async()=>fetched(src),{monitor:async()=>applications===0});
 const result=await op.execute(approval(op.review));assert.equal(result.status,'maintenance_not_healthy');assert.equal(result.verifiedBatches,1);assert.equal(watched.calls(),1);
}));
test(`${engine}: exact read-back catches postcommit row drift and stops later batches`,()=>withLab(async db=>{
 const src=Array.from({length:8},(_,i)=>source(i+1));
 const watched=instrument(db,{batch:async send=>{const result=await send();await run(db,'UPDATE shopify_order_items SET price=999 WHERE shopify_order_id=?','1');return result;}});
 const op=await prepare(watched.db,src.map((_,i)=>target(i+1)),async()=>fetched(src));
 const r=await op.execute(approval(op.review));assert.equal(r.status,'postcondition_mismatch_reaudit');assert.equal(r.verifiedBatches,0);assert.equal(watched.calls(),1);
 assert.equal((await op.reaudit()).batches[0].state,'mixed_or_changed');
}));
test(`${engine}: simultaneous submit cannot consume an approval twice`,()=>withLab(async db=>{
 const watched=instrument(db);const op=await prepare(watched.db,[target(1)],async()=>fetched([source(1)]));
 const a=approval(op.review),r=await Promise.all([op.execute(a),op.execute(a)]);
 assert.deepEqual(r.map(x=>x.status),['verified_complete','already_consumed']);assert.equal(watched.calls(),1);
}));
test(`${engine}: final audit catches drift to a held order even if all submitted batches succeeded`,()=>withLab(async db=>{
 await seed(db,900);const watched=instrument(db);
 const op=await prepare(watched.db,[target(1),target(900,'hold')],async()=>fetched([source(1)]),{journal:async e=>{if(e.event==='verified')await run(db,'UPDATE shopify_orders SET customer_name=? WHERE shopify_order_id=?','fixture-changed','900');return true;}});
 const r=await op.execute(approval(op.review));assert.equal(r.status,'final_audit_mismatch');assert.equal(r.verifiedBatches,1);
 assert.equal((await op.reaudit()).holdsUnchanged,false);
}));
test('no session fallback; unsupported database adapter fails closed',async()=>{
 await assert.rejects(()=>prepare({prepare(){throw Error('should not be used');}},[target(1)],async()=>fetched([source(1)])),/preflight_failed_reaudit/);
});
test(`${engine}: missing private evidence persistence blocks approval generation`,()=>withLab(async db=>{
 const watched=instrument(db);
 await assert.rejects(()=>prepare(watched.db,[target(1)],async()=>fetched([source(1)]),{persistEvidence:async()=>false}),/private_evidence_not_retained/);
 assert.equal(watched.calls(),0);
}));
test(`${engine}: sizable synthetic data retains exact totals and restart evidence`,()=>withLab(async db=>{
 const n=480,extra=60;
 const src=Array.from({length:n},(_,i)=>source(i+1));
 for(let i=0;i<extra;i++)src[i].lineItems.nodes.push({...src[i].lineItems.nodes[0],id:`gid://shopify/LineItem/${50000+i}`,quantity:2});
 const watched=instrument(db);
 const op=await prepare(watched.db,src.map((_,i)=>target(i+1)),async()=>fetched(src));
 assert.equal(watched.calls(),0);assert.equal(op.review.summary.inserts,n);assert.equal(op.review.summary.items,n+extra);assert.ok(op.review.summary.maxStatements<=40);
 const r=await op.execute(approval(op.review));assert.equal(r.status,'verified_complete');
 assert.equal(r.targetOrderMetrics.orders,n);assert.equal(r.targetOrderMetrics.items,n+extra);assert.equal(r.targetOrderMetrics.units,n+2*extra);assert.equal(r.targetOrderMetrics.originalOrderJPY,n*800);
 assert.ok((await reauditD1Evidence({db:watched.db,evidence:op.evidence,verifiedBindingTag:op.review.bindingTag})).batches.every(b=>b.state==='matches_expected_after'));
 assert.ok(!JSON.stringify(op.evidence).includes('fixture@example.invalid'));
 const damaged=structuredClone(op.evidence);damaged.batches[0].entries[0].after='0'.repeat(64);
 assert.equal((await reauditD1Evidence({db:watched.db,evidence:damaged,verifiedBindingTag:op.review.bindingTag})).status,'reaudit_unavailable');
}));

test(`${engine}: catalog metadata drift is reported but preserved; changed variant ID is held`,()=>withLab(async db=>{
 await seed(db,900);await seed(db,901);
 await run(db,"UPDATE shopify_order_items SET product_type=NULL,variant_title='Legacy fixture' WHERE shopify_order_id=?",'900');
 await run(db,"UPDATE shopify_order_items SET shopify_variant_id='2' WHERE shopify_order_id=?",'901');
 const watched=instrument(db);
 await assert.rejects(()=>prepare(watched.db,[target(901,'status')],async()=>fetched([source(901,{displayFinancialStatus:'REFUNDED'})])),/preflight_failed_reaudit/);
 const op=await prepare(watched.db,[target(900,'status'),target(901,'hold')],async()=>fetched([source(900,{displayFinancialStatus:'REFUNDED'})]));
 assert.equal(op.review.summary.statusCatalogMetadataDrift,1);
 const r=await op.execute(approval(op.review));assert.equal(r.status,'verified_complete');
 const item=(await rows(db,'SELECT product_type,variant_title FROM shopify_order_items WHERE shopify_order_id=?','900'))[0];
 assert.equal(item.product_type,null);assert.equal(item.variant_title,'Legacy fixture');assert.equal((await order(db,901)).financial_status,'paid');
}));
test(`${engine}: changed table definition inside the submission race invalidates the transaction`,()=>withLab(async db=>{
 const watched=instrument(db,{batch:async send=>{await run(db,'ALTER TABLE shopify_orders ADD COLUMN fixture_new TEXT');return send();}});
 const op=await prepare(watched.db,[target(1)],async()=>fetched([source(1)]));
 assert.equal((await op.execute(approval(op.review))).status,'unknown_reaudit');assert.equal(await count(db),0);
}));
