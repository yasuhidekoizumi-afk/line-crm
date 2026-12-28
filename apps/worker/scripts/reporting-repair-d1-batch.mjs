/** Development-only compiler for an independently approved, fresh repair plan.
 * No environment bindings, runtime route, credentials, network, DB execution,
 * or recovery/production command. All real plan contents are restricted data.
 */
import { statementsFor, statusCondition, MAX_TARGETS } from './reporting-repair-plan.mjs';

// Conservative internal budget, not the service maximum. An order and all
// of its items always stay in one batch. No automatic retry/checkpoint replay.
export const BATCH_LIMIT=40;
export const ORDER_LIMIT=12;
const assert=(ok,reason)=>{if(!ok)throw new Error(reason);};
const fail="json('reporting_repair_guard_failed')";
const guard=(sql,binds)=>({sql:`SELECT CASE WHEN (${sql}) THEN 1 ELSE ${fail} END AS guard_ok`,binds,kind:'guard'});
const write=s=>({...s,kind:'write'});
const rowId=action=>action.kind==='insert'?action.order.shopify_order_id:action.before.shopify_order_id;
const bytes=s=>new TextEncoder().encode(s).length;

function compileAction(action){
  assert(action&&['insert','status'].includes(action.kind),'unsupported_action');
  const id=rowId(action);
  assert(typeof id==='string'&&/^[1-9]\d*$/.test(id),'invalid_order_id');
  if(action.kind==='insert'){
    assert(Array.isArray(action.items)&&action.items.length>0,'missing_items');
    assert(action.items.every(i=>i.shopify_order_id===id),'item_owner_mismatch');
    const itemIds=action.items.map(i=>i.shopify_line_item_id);
    assert(itemIds.every(k=>typeof k==='string'&&/^[1-9]\d*$/.test(k))&&new Set(itemIds).size===itemIds.length,'item_id_conflict');
    return [
      guard('NOT EXISTS(SELECT 1 FROM shopify_orders WHERE shopify_order_id=?)',[id]),
      guard('NOT EXISTS(SELECT 1 FROM shopify_order_items WHERE shopify_order_id=?)',[id]),
      ...statementsFor(action).map(write),
      guard('(SELECT COUNT(*) FROM shopify_order_items WHERE shopify_order_id=?)=?',[id,itemIds.length]),
      guard('EXISTS(SELECT 1 FROM shopify_orders WHERE shopify_order_id=? AND shop_domain=? AND customer_id IS NULL AND friend_id IS NULL)',[id,action.order.shop_domain]),
    ];
  }
  const pre=statusCondition(action.before);
  const marker=JSON.parse(action.patch.test_marker);
  assert(typeof marker?.test==='boolean'&&Object.keys(marker).length===1,'invalid_test_marker');
  const after={...action.before,financial_status:action.patch.financial_status,cancelled_at:action.patch.cancelled_at,raw_payload_is_null:0,known_test:action.before.raw_payload_is_null===1?Number(marker.test):action.before.known_test};
  const post=statusCondition(after);
  return [
    guard(`EXISTS(SELECT 1 FROM shopify_orders WHERE ${pre.sql})`,pre.binds),
    ...statementsFor(action).map(write),
    guard(`EXISTS(SELECT 1 FROM shopify_orders WHERE ${post.sql})`,post.binds),
  ];
}

export function compileD1RepairBatches(plan,{maxStatements=BATCH_LIMIT,maxOrders=ORDER_LIMIT}={}){
  assert(plan&&Array.isArray(plan.actions)&&plan.actions.length<=MAX_TARGETS,'invalid_plan');
  assert(Array.isArray(plan.holds),'invalid_holds');
  assert(Number.isSafeInteger(maxStatements)&&maxStatements>=1&&maxStatements<=BATCH_LIMIT&&Number.isSafeInteger(maxOrders)&&maxOrders>=1&&maxOrders<=ORDER_LIMIT,'invalid_budget');
  // Compile every action before handing back any SQL. Reject rather than split
  // an oversized order. A separate reviewed plan is required for those orders.
  const seenOrders=new Set(),seenItems=new Set(),groups=[];
  for(const a of plan.actions){
    const id=rowId(a);
    assert(!seenOrders.has(id),'duplicate_order');seenOrders.add(id);
    for(const item of a.items??[]){assert(!seenItems.has(item.shopify_line_item_id),'duplicate_item');seenItems.add(item.shopify_line_item_id);}
    const statements=compileAction(a);
    assert(statements.length<=maxStatements,'order_exceeds_batch_budget');
    for(const s of statements){
      assert(s.binds.length<=100&&bytes(s.sql)<100000,'statement_exceeds_budget');
      assert(s.binds.every(x=>x===null||typeof x==='string'||typeof x==='number'&&Number.isFinite(x)),'invalid_bind_value');
      assert(s.binds.every(x=>typeof x!=='string'||bytes(x)<=65536),'bind_exceeds_budget');
    }
    groups.push({id,statements});
  }
  const batches=[];
  let batch={orderIds:[],statements:[]};
  for(const g of groups){
    if(batch.orderIds.length&&(batch.orderIds.length>=maxOrders||batch.statements.length+g.statements.length>maxStatements)){
      batches.push(batch);batch={orderIds:[],statements:[]};
    }
    batch.orderIds.push(g.id);batch.statements.push(...g.statements);
  }
  if(batch.orderIds.length)batches.push(batch);
  return batches;
}

/** After a D1 batch returns, this validates the receipt; it is not a retry
 * signal. A missing/ambiguous response requires fresh reconciliation.
 * The guards are inside the transaction; response checks are additional.
 */
export function assessD1Receipt(batch,results){
  if(!Array.isArray(results)||results.length!==batch.statements.length)return 'unknown_reaudit';
  for(let i=0;i<results.length;i++){
    const row=results[i],s=batch.statements[i];
    if(row?.success!==true)return 'unknown_reaudit';
    if(s.kind==='guard'&&row.results?.[0]?.guard_ok!==1)return 'unknown_reaudit';
    if(s.kind==='write'&&row.meta?.changes!==1)return 'unknown_reaudit';
  }
  return 'committed_reaudit_required';
}
