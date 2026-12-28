/** One-shot, dependency-injected D1 repair operator, NOT a request handler.
 * No credentials, remote transport, CLI, environment binding, or automation.
 * The reviewed private operator must supply the actual DB binding, trusted
 * source fetch, monitoring and durable journal. Approval here binds content;
 * it is not authentication and does not independently grant permissions.
 */
import {buildRepairPlan,canonicalSource,MAX_TARGETS} from './reporting-repair-plan.mjs';
import {compileD1RepairBatches,assessD1Receipt,BATCH_LIMIT,ORDER_LIMIT} from './reporting-repair-d1-batch.mjs';

const MAX_FRESH_MS=5*60_000, MAX_APPROVAL_MS=10*60_000, MAX_WINDOW_MS=45*60_000;
const CHUNK=60, MAX_ITEMS=8000, MAX_BIND_BYTES=65536;
const check=(v,code)=>{if(!v)throw new Error(code);};
const id=v=>typeof v==='string'&&/^[1-9]\d*$/.test(v);
const tag=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(v);
const integer=v=>Number.isSafeInteger(v);
const scalar=v=>v===null||typeof v==='string'||typeof v==='number'&&Number.isFinite(v);
const utf8=v=>new TextEncoder().encode(v);
const keys=o=>Object.keys(o).sort();
const stable=o=>Array.isArray(o)?o.map(stable):o&&typeof o==='object'?Object.fromEntries(keys(o).map(k=>[k,stable(o[k])])):o;
const serialize=o=>JSON.stringify(stable(o));
const same=(a,b)=>serialize(a)===serialize(b);
const digest=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',utf8(serialize(v)))),b=>b.toString(16).padStart(2,'0')).join('');
const actionId=a=>a.kind==='insert'?a.order.shopify_order_id:a.before.shopify_order_id;
const byId=(r,k)=>String(r[k]);
const sortRows=(r,k)=>[...r].sort((a,b)=>byId(a,k).localeCompare(byId(b,k),'en'));
const chunk=a=>Array.from({length:Math.ceil(a.length/CHUNK)},(_,i)=>a.slice(i*CHUNK,(i+1)*CHUNK));
const orderKey='shopify_order_id',itemKey='shopify_line_item_id';
const protectedNull={customer_id:null,friend_id:null,email:null,phone:null,customer_name:null};
const triggers="SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('shopify_orders','shopify_order_items')";
const tableSchemaQuery="SELECT name,sql FROM sqlite_schema WHERE type='table' AND name IN ('shopify_orders','shopify_order_items') ORDER BY name";
const catalogMetadata=new Set(['product_type','variant_title']);
const guardFail="json('reporting_repair_guard_failed')";
const guard=(predicate,binds=[])=>({kind:'guard',sql:`SELECT CASE WHEN (${predicate}) THEN 1 ELSE ${guardFail} END AS guard_ok`,binds});
const noTriggers=()=>guard(`NOT EXISTS(${triggers})`);
const schemaGuard=rows=>guard(rows.map(()=>"(EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=? AND sql IS ?))").join(' AND '),rows.flatMap(r=>[r.name,r.sql]));
const insertExpected=a=>({...a.order,...protectedNull});
function rowGuard(table,row){
  check(['shopify_orders','shopify_order_items'].includes(table),'invalid_table');
  const cols=keys(row);
  check(cols.length>0&&cols.length<=100&&cols.every(k=>/^[a-z][a-z0-9_]*$/.test(k)),'unexpected_schema');
  return guard(`EXISTS(SELECT 1 FROM ${table} WHERE ${cols.map(k=>`"${k}" IS ?`).join(' AND ')})`,cols.map(k=>row[k]));
}
function countGuard(orderId,n){
  return guard('(SELECT COUNT(*) FROM shopify_order_items WHERE shopify_order_id=?)=?',[orderId,n]);
}
function validateStatements(statements){
  for(const s of statements){
    check(s.binds.length<=100&&utf8(s.sql).length<100000&&s.binds.every(x=>scalar(x)&& (typeof x!=='string'||utf8(x).length<=MAX_BIND_BYTES)),'statement_exceeds_safe_budget');
  }
}
async function all(db,sql,binds=[]){
  const r=await db.prepare(sql).bind(...binds).all();
  check(r?.success===true&&Array.isArray(r.results),'read_failed');
  return r.results;
}
function primary(db){
  check(typeof db?.withSession==='function','primary_session_required');
  const session=db.withSession('first-primary');
  check(typeof session?.prepare==='function'&&typeof session?.batch==='function','invalid_d1_session');
  return session;
}
async function fetchBy(db,table,key,ids,maxRows){
  // Fixed identifiers only. Every external identifier is a bound parameter.
  check((table==='shopify_orders'&&key===orderKey)||(table==='shopify_order_items'&&[orderKey,itemKey].includes(key)),'invalid_read_scope');
  check(ids.every(id)&&new Set(ids).size===ids.length,'invalid_read_ids');
  const out=[];
  for(const group of chunk(ids)){
    const placeholders=group.map(()=>'?').join(',');
    const rows=await all(db,`SELECT * FROM ${table} WHERE ${key} IN (${placeholders}) LIMIT ${maxRows+1}`,group);
    check(rows.every(r=>group.includes(r[key])),'out_of_scope_read');
    out.push(...rows);
    check(out.length<=maxRows,'read_budget_exceeded');
  }
  const pk=table==='shopify_orders'?orderKey:itemKey;
  check(out.every(r=>id(r[pk])&&keys(r).every(k=>/^[a-z][a-z0-9_]*$/.test(k)&&scalar(r[k])))&&new Set(out.map(r=>r[pk])).size===out.length,'unexpected_row_shape');
  return sortRows(out,pk);
}
async function readTargetState(db,ids){
  return {orders:await fetchBy(db,'shopify_orders',orderKey,ids,MAX_TARGETS),items:await fetchBy(db,'shopify_order_items',orderKey,ids,MAX_ITEMS)};
}
const matches=(r,expected)=>!!r&&keys(expected).every(k=>Object.hasOwn(r,k)&&r[k]===expected[k]);
const itemsFor=(state,id)=>state.items.filter(r=>r[orderKey]===id);
const orderFor=(state,id)=>state.orders.find(r=>r[orderKey]===id);
const statusExpected=(a,before)=>({...before,financial_status:a.patch.financial_status,cancelled_at:a.patch.cancelled_at,raw_payload:before.raw_payload??a.patch.test_marker});
function targetStateMatches(actual,spec,which){
  for(const entry of spec){
    const row=orderFor(actual,entry.id),items=itemsFor(actual,entry.id);
    const expected=entry[which];
    if(expected.order===null){if(row||items.length)return false;continue;}
    if(expected.exact?!same(row,expected.order):!matches(row,expected.order))return false;
    if(items.length!==expected.items.length)return false;
    for(const item of expected.items){
      const actualItem=items.find(i=>i[itemKey]===item[itemKey]);
      if(expected.exact?!same(actualItem,item):!matches(actualItem,item))return false;
    }
  }
  return true;
}
function stateDigestInput(state){
  return {orders:sortRows(state.orders,orderKey),items:sortRows(state.items,itemKey)};
}
function makeSpecs(plan,baseline,canonical){
  return plan.actions.map(a=>{
    const key=actionId(a),old=orderFor(baseline,key),items=itemsFor(baseline,key);
    if(a.kind==='insert'){
      check(!old&&items.length===0,'unexpected_existing_rows');
      return {id:key,kind:a.kind,before:{order:null,items:[],exact:true},after:{order:insertExpected(a),items:a.items,exact:false}};
    }
    check(old&&items.length>0,'status_items_missing');
    // Product type and current variant title come from the mutable catalog,
    // unlike historical transaction IDs, quantities, prices and discounts.
    // A status-only patch preserves ALL existing item columns exactly. It
    // reports catalog drift without substituting current catalog metadata.
    const sourceItems=canonical.get(key)?.items;
    check(sourceItems&&sourceItems.length===items.length,'status_items_differ');
    let metadataDrift=false;
    for(const i of sourceItems){
      const r=items.find(x=>x[itemKey]===i[itemKey]);
      check(r&&keys(i).filter(k=>!catalogMetadata.has(k)).every(k=>Object.hasOwn(r,k)&&r[k]===i[k]),'status_items_differ');
      if([...catalogMetadata].some(k=>r[k]!==i[k]))metadataDrift=true;
    }
    return {id:key,kind:a.kind,metadataDrift,before:{order:old,items,exact:true},after:{order:statusExpected(a,old),items,exact:true}};
  });
}
function compileExactBatches(plan,spec,tableSchema){
  const batches=[];
  let current=null;
  for(let i=0;i<plan.actions.length;i++){
    const a=plan.actions[i],s=spec[i];
    const [base]=compileD1RepairBatches({actions:[a],holds:[]});
    const before=a.kind==='status'?[rowGuard('shopify_orders',s.before.order),countGuard(s.id,s.before.items.length),...s.before.items.map(r=>rowGuard('shopify_order_items',r))]:[];
    const after=[rowGuard('shopify_orders',s.after.order),countGuard(s.id,s.after.items.length),...s.after.items.map(r=>rowGuard('shopify_order_items',r))];
    const statements=[...before,...base.statements,...after];
    validateStatements(statements);
    check(statements.length+2<=BATCH_LIMIT,'exact_order_exceeds_budget');
    // Status changes are separate from missing-order inserts.
    if(!current||current.kind!==a.kind||current.orderIds.length>=ORDER_LIMIT||current.statements.length+statements.length>BATCH_LIMIT){
      current={kind:a.kind,orderIds:[],statements:[noTriggers(),schemaGuard(tableSchema)],spec:[]};batches.push(current);
    }
    current.orderIds.push(s.id);current.statements.push(...statements);current.spec.push(s);
  }
  for(const b of batches)validateStatements(b.statements);
  return batches;
}
function aggregate(spec,which){
  const out={orders:0,items:0,units:0,originalOrderJPY:0,nonTestOrders:0,knownTestOrders:0,cancelledOrders:0,statuses:{}};
  for(const s of spec){const p=s[which];if(!p.order)continue;out.orders++;out.items+=p.items.length;out.units+=p.items.reduce((n,i)=>n+i.quantity,0);out.originalOrderJPY+=p.order.total_price;
    let test=null;try{const parsed=JSON.parse(p.order.raw_payload);if(typeof parsed?.test==='boolean')test=parsed.test;}catch{}
    if(test!==null)out.knownTestOrders++;if(test===false)out.nonTestOrders++;
    if(p.order.cancelled_at!==null)out.cancelledOrders++;
    const st=p.order.financial_status;out.statuses[st]=(out.statuses[st]??0)+1;
  }
  check([out.orders,out.items,out.units,out.originalOrderJPY].every(integer),'aggregate_overflow');
  return out;
}
function normalizeScope(input){
  const s=structuredClone(input);
  check(s&&tag(s.runId)&&tag(s.bindingTag)&&typeof s.releaseSha==='string'&&/^[0-9a-f]{40}$/.test(s.releaseSha)&&typeof s.expectedShop==='string','invalid_operator_scope');
  check(Array.isArray(s.targets)&&s.targets.length>0&&s.targets.length<=MAX_TARGETS&&s.targets.every(t=>id(t.id)&&['insert','status','hold'].includes(t.kind))&&new Set(s.targets.map(t=>t.id)).size===s.targets.length,'invalid_target_scope');
  // Canonical order of operations; no arbitrary SQL/plan from caller.
  return {runId:s.runId,bindingTag:s.bindingTag,releaseSha:s.releaseSha,expectedShop:s.expectedShop,targets:s.targets.map(t=>({id:t.id,kind:t.kind})).sort((a,b)=>({insert:0,status:1,hold:2}[a.kind]-{insert:0,status:1,hold:2}[b.kind])||a.id.localeCompare(b.id,'en'))};
}
async function inspect(db,scope,readSource){
  const fetched=await readSource(Object.freeze(scope.targets.map(t=>Object.freeze({...t}))),scope.expectedShop);
  check(fetched?.sourceComplete===true&&fetched.sourceShop===scope.expectedShop&&integer(fetched.observedAt)&&fetched.observedAt<=Date.now()&&Date.now()-fetched.observedAt<=MAX_FRESH_MS,'source_not_fresh_or_complete');
  const source=structuredClone(fetched.source);
  check(Array.isArray(source)&&source.length<=MAX_TARGETS,'invalid_source');
  const canonical=new Map();
  for(const obj of source){const c=canonicalSource(obj,scope.expectedShop),key=c.order[orderKey];check(!canonical.has(key),'duplicate_source_id');canonical.set(key,c);}
  const writeTargets=scope.targets.filter(t=>t.kind!=='hold');
  for(const t of writeTargets){check(canonical.has(t.id)&&JSON.parse(canonical.get(t.id).order.raw_payload).test===false,'missing_or_test_source');}
  const itemIds=[...new Set([...canonical.values()].flatMap(c=>c.items.map(i=>i[itemKey])))];
  check(itemIds.length<=MAX_ITEMS,'source_items_exceed_budget');
  const session=primary(db);
  check((await all(session,triggers)).length===0,'unexpected_reporting_trigger');
  const tableSchema=await all(session,tableSchemaQuery);
  check(tableSchema.length===2&&tableSchema.map(r=>r.name).join(',')==='shopify_order_items,shopify_orders'&&tableSchema.every(r=>typeof r.sql==='string'&&r.sql.length>0),'unexpected_reporting_schema');
  const baseline=await readTargetState(session,scope.targets.map(t=>t.id));
  const collisions=await fetchBy(session,'shopify_order_items',itemKey,itemIds,MAX_ITEMS);
  const plan=buildRepairPlan({expectedShop:scope.expectedShop,sourceShop:fetched.sourceShop,sourceComplete:fetched.sourceComplete,targets:scope.targets,source,ledger:baseline.orders,existingItemIds:collisions.map(i=>i[itemKey])});
  // Only explicit out-of-scope holds can coexist with an executable review.
  check(plan.holds.every(h=>h.reason==='manual_review')&&plan.summary.unchanged===0&&plan.actions.length===writeTargets.length,'unexpected_hold_or_already_changed');
  check(plan.actions.length>0,'nothing_to_execute');
  const spec=makeSpecs(plan,baseline,canonical);
  const batches=compileExactBatches(plan,spec,tableSchema);
  const holdIds=scope.targets.filter(t=>t.kind==='hold').map(t=>t.id);
  const holds={orders:baseline.orders.filter(r=>holdIds.includes(r[orderKey])),items:baseline.items.filter(r=>holdIds.includes(r[orderKey]))};
  const before=aggregate(spec,'before'),after=aggregate(spec,'after');
  // The approval covers only the normalized source fields, full targeted D1
  // snapshot and compiled SQL, never unneeded source fields or raw SQL input.
  const approvalDigest=await digest({scope,canonical:[...canonical.entries()].sort(([a],[b])=>a.localeCompare(b,'en')),baseline:stateDigestInput(baseline),collisions,plan,batches:batches.map(b=>({kind:b.kind,orderIds:b.orderIds,statements:b.statements})),before,after});
  return {approvalDigest,plan,batches,spec,holds,holdIds,before,after};
}

// A restart-safe private evidence envelope has only targeted IDs, projection
// column names and row digests, not raw payloads, order amounts or PII.
const project=(row,fields)=>row==null||fields===null?row??null:Object.fromEntries(fields.map(k=>[k,row[k]]));
const fingerprint=async (order,items,projection)=>digest({order:project(order,projection.order),items:sortRows(items,itemKey).map(r=>project(r,projection.items))});
async function createEvidence(scope,p){
  const batches=[];
  for(let index=0;index<p.batches.length;index++){
    const b=p.batches[index],entries=[];
    for(const s of b.spec){
      const beforeProjection={order:null,items:null};
      const afterProjection=s.after.exact?beforeProjection:{order:keys(s.after.order),items:keys(s.after.items[0])};
      // Every expected item must use the same fixed canonical fields.
      check(s.after.exact||s.after.items.every(r=>same(keys(r),afterProjection.items)),'inconsistent_projection');
      entries.push({id:s.id,before:await fingerprint(s.before.order,s.before.items,beforeProjection),after:await fingerprint(s.after.order,s.after.items,afterProjection),afterProjection});
    }
    batches.push({index,entries});
  }
  const payload={format:1,runId:scope.runId,bindingTag:scope.bindingTag,releaseSha:scope.releaseSha,reviewDigest:p.approvalDigest,batches,holdIds:p.holdIds,holdDigest:await digest(stateDigestInput(p.holds))};
  return {...payload,evidenceDigest:await digest(payload)};
}
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const columns=v=>v===null||Array.isArray(v)&&v.length>0&&v.length<=100&&new Set(v).size===v.length&&v.every(k=>typeof k==='string'&&/^[a-z][a-z0-9_]*$/.test(k));
/** Read-only re-audit after a process restart using private evidence. Never
 * submits, replays, restores or concludes that this operator made a change. */
export async function reauditD1Evidence({db,evidence:input,verifiedBindingTag}){
  try{
    const e=structuredClone(input);
    check(e?.format===1&&tag(e.runId)&&tag(e.bindingTag)&&e.bindingTag===verifiedBindingTag&&sha(e.reviewDigest)&&sha(e.holdDigest)&&sha(e.evidenceDigest)&&typeof e.releaseSha==='string'&&/^[0-9a-f]{40}$/.test(e.releaseSha),'invalid_evidence');
    const {evidenceDigest,...payload}=e;
    check(await digest(payload)===evidenceDigest,'evidence_checksum_mismatch');
    check(Array.isArray(e.batches)&&e.batches.length>0&&e.batches.length<=MAX_TARGETS&&Array.isArray(e.holdIds),'invalid_evidence');
    check(e.batches.every((b,i)=>b.index===i&&Array.isArray(b.entries)&&b.entries.length>0&&b.entries.length<=ORDER_LIMIT&&b.entries.every(x=>id(x.id)&&sha(x.before)&&sha(x.after)&&columns(x.afterProjection?.order)&&columns(x.afterProjection?.items))),'invalid_evidence');
    const ids=[...e.batches.flatMap(b=>b.entries.map(x=>x.id)),...e.holdIds];
    check(ids.length<=MAX_TARGETS&&ids.every(id)&&new Set(ids).size===ids.length,'invalid_evidence_scope');
    const state=await readTargetState(primary(db),ids),batches=[];
    for(const b of e.batches){
      let before=true,after=true;
      for(const x of b.entries){
        const o=orderFor(state,x.id),i=itemsFor(state,x.id);
        before=before&&await fingerprint(o,i,{order:null,items:null})===x.before;
        after=after&&await fingerprint(o,i,x.afterProjection)===x.after;
      }
      batches.push({index:b.index,orders:b.entries.length,state:after?'matches_expected_after':before?'matches_before':'mixed_or_changed'});
    }
    const held={orders:state.orders.filter(r=>e.holdIds.includes(r[orderKey])),items:state.items.filter(r=>e.holdIds.includes(r[orderKey]))};
    return {status:'read_only_reaudit',batches,holdsUnchanged:await digest(stateDigestInput(held))===e.holdDigest};
  }catch{return {status:'reaudit_unavailable'};}
}

function validateApproval(a,scope,review){
  const now=Date.now();
  check(a&&a.reviewDigest===review.reviewDigest&&a.runId===scope.runId&&a.bindingTag===scope.bindingTag&&a.releaseSha===scope.releaseSha&&tag(a.approvalId),'approval_mismatch');
  check(now<=review.approvalExpiresAt&&integer(a.maintenanceStart)&&integer(a.maintenanceEnd)&&a.maintenanceStart<=now&&now<a.maintenanceEnd&&a.maintenanceEnd-a.maintenanceStart<=MAX_WINDOW_MS,'maintenance_or_approval_expired');
  check(a.pendingWorkChecked===true&&a.bindingVerified===true&&tag(a.recoveryEvidenceId)&&integer(a.recoveryCapturedAt)&&a.recoveryCapturedAt>=a.maintenanceStart&&a.recoveryCapturedAt<=now&&now-a.recoveryCapturedAt<=MAX_FRESH_MS,'recovery_or_preflight_not_verified');
}
function safeResult(status,verified,submitted,total,extra={}){
  return {status,verifiedBatches:verified,submittedBatches:submitted,totalBatches:total,...extra};
}

/** Returns a review and a single-use executor. It does not expose raw records,
 * SQL, configurable SQL, credentials or a replayable repair command. A private
 * manifest is independently retained by the operator for response loss audits.
 * journal(record) must durably acknowledge exactly true; monitor() must
 * independently check the active maintenance window and health.
 */
export async function prepareD1Repair({db,scope:input,readSource,journal,monitor,persistEvidence}){
  check(typeof readSource==='function'&&typeof journal==='function'&&typeof monitor==='function'&&typeof persistEvidence==='function','operator_callbacks_required');
  const scope=normalizeScope(input);
  let p;
  // Never propagate a DB/Shopify exception that may contain a private value.
  try{p=await inspect(db,scope,readSource);}catch{throw new Error('preflight_failed_reaudit');}
  const evidence=await createEvidence(scope,p);
  // The private evidence must survive process loss before any approval can
  // be accepted. Never include it in a public CI artifact or application log.
  let retained=false;
  try{retained=await persistEvidence(structuredClone(evidence))===true;}catch{}
  check(retained,'private_evidence_not_retained');
  const review=Object.freeze({runId:scope.runId,reviewDigest:p.approvalDigest,bindingTag:scope.bindingTag,releaseSha:scope.releaseSha,approvalExpiresAt:Date.now()+MAX_APPROVAL_MS,summary:Object.freeze({...p.plan.summary,statusCatalogMetadataDrift:p.spec.filter(s=>s.metadataDrift).length,batches:p.batches.length,maxStatements:Math.max(...p.batches.map(b=>b.statements.length)),maxOrders:Math.max(...p.batches.map(b=>b.orderIds.length))}),before:structuredClone(p.before),expectedAfter:structuredClone(p.after)});
  let used=false;
  const report=(state,verified,submitted,extra)=>safeResult(state,verified,submitted,p.batches.length,extra);
  // Journal carries only aggregate counts and an opaque manifest digest. No
  // IDs, data values, SQL, raw exceptions or recovery bookmark.
  const log=async (event,index,orders)=>{try{return await journal(Object.freeze({runId:scope.runId,reviewDigest:p.approvalDigest,event,batch:index,orders}))===true;}catch{return false;}};
  async function execute(approvalInput){
    if(used)return report('already_consumed',0,0);
    used=true; // also excludes simultaneous invocations before first await
    let approval;
    try{approval=structuredClone(approvalInput);validateApproval(approval,scope,review);}catch{return report('approval_rejected',0,0);}
    const healthy=async()=>{try{return Date.now()<approval.maintenanceEnd&&await monitor()===true;}catch{return false;}};
    if(!await healthy())return report('maintenance_not_healthy',0,0);
    let current;
    try{current=await inspect(db,scope,readSource);}catch{return report('preflight_changed_reaudit',0,0);}
    if(current.approvalDigest!==p.approvalDigest)return report('preflight_changed_reaudit',0,0);
    if(Date.now()>review.approvalExpiresAt||Date.now()-approval.recoveryCapturedAt>MAX_FRESH_MS)return report('approval_or_recovery_expired',0,0);
    if(!await log('approved_start',-1,0))return report('journal_unavailable',0,0);
    let verified=0,submitted=0;
    for(let i=0;i<current.batches.length;i++){
      const b=current.batches[i];
      if(!await healthy())return report('maintenance_not_healthy',verified,submitted);
      let session;
      try{
        session=primary(db);
        const now=await readTargetState(session,b.orderIds);
        if(!targetStateMatches(now,b.spec,'before'))return report('precondition_changed_reaudit',verified,submitted);
      }catch{return report('precondition_unavailable_reaudit',verified,submitted);}
      if(!await log('intent',i,b.orderIds.length))return report('journal_unavailable',verified,submitted);
      // No await between final time check and submission except the actual
      // batch. If the window closed during intent persistence, do not submit.
      if(!await healthy()||Date.now()>=approval.maintenanceEnd)return report('maintenance_not_healthy',verified,submitted);
      let receipt;
      submitted++;
      try{receipt=await session.batch(b.statements.map(s=>session.prepare(s.sql).bind(...s.binds)));}catch{
        await log('unknown_reaudit',i,b.orderIds.length);
        return report('unknown_reaudit',verified,submitted);
      }
      if(assessD1Receipt(b,receipt)!=='committed_reaudit_required'){
        await log('unknown_reaudit',i,b.orderIds.length);
        return report('unknown_reaudit',verified,submitted);
      }
      // Read through the same session for sequential consistency after the
      // atomic batch. Extra reads from newer primaries occur at final audit.
      try{
        const after=await readTargetState(session,b.orderIds);
        if(!targetStateMatches(after,b.spec,'after')){await log('postcondition_mismatch',i,b.orderIds.length);return report('postcondition_mismatch_reaudit',verified,submitted);}
      }catch{await log('postcondition_unavailable',i,b.orderIds.length);return report('postcondition_unavailable_reaudit',verified,submitted);}
      if(!await log('verified',i,b.orderIds.length))return report('receipt_persistence_failed_reaudit',verified,submitted);
      verified++;
    }
    // Audit *all* targets, including explicit holds and earlier batches.
    if(!await healthy())return report('final_audit_required',verified,submitted);
    try{
      const final=await readTargetState(primary(db),scope.targets.map(t=>t.id));
      const held={orders:final.orders.filter(r=>current.holdIds.includes(r[orderKey])),items:final.items.filter(r=>current.holdIds.includes(r[orderKey]))};
      if(!targetStateMatches(final,current.spec,'after')||!same(stateDigestInput(held),stateDigestInput(current.holds)))return report('final_audit_mismatch',verified,submitted);
      const observed=current.spec.map(s=>({...s,after:{order:orderFor(final,s.id),items:itemsFor(final,s.id)}}));
      const after=aggregate(observed,'after');
      if(!same(after,current.after))return report('final_kpi_mismatch',verified,submitted);
      if(!await log('verified_complete',current.batches.length,current.plan.summary.inserts+current.plan.summary.statusUpdates))return report('receipt_persistence_failed_reaudit',verified,submitted);
      return report('verified_complete',verified,submitted,{targetOrderMetrics:after});
    }catch{return report('final_audit_unavailable',verified,submitted);}
  }
  // Read-only reconciliation, including after an ambiguous receipt. Exact
  // after-state resemblance is evidence, not proof about who committed it.
  // It never grants permission to resume or returns a command to do so.
  async function reaudit(){
    try{
      const state=await readTargetState(primary(db),scope.targets.map(t=>t.id));
      const batches=p.batches.map((b,index)=>{
        const before=targetStateMatches(state,b.spec,'before'),after=targetStateMatches(state,b.spec,'after');
        return {index,orders:b.orderIds.length,state:after?'matches_expected_after':before?'matches_before':'mixed_or_changed'};
      });
      const held={orders:state.orders.filter(r=>p.holdIds.includes(r[orderKey])),items:state.items.filter(r=>p.holdIds.includes(r[orderKey]))};
      return {status:'read_only_reaudit',batches,holdsUnchanged:same(stateDigestInput(held),stateDigestInput(p.holds))};
    }catch{return {status:'reaudit_unavailable'};}
  }
  return Object.freeze({review,execute,reaudit});
}
