import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createShopifyRepairSourceReader} from '../scripts/reporting-repair-shopify-source.mjs';
const SHOP='fixture-shop.example.invalid',updatedAt='2024-01-02T00:00:00Z';
const gid=n=>`gid://shopify/Order/${n}`,item=n=>({id:`gid://shopify/LineItem/${n}`});
const page=(nodes,hasNextPage=false,endCursor=null)=>({nodes,pageInfo:{hasNextPage,endCursor}});
const node=(id,items)=>({id,updatedAt,lineItems:items});
const target=(n,kind='insert')=>({id:String(n),kind});
const result=data=>({data:{shop:{myshopifyDomain:SHOP},...data}});
test('source reader uses fixed read queries, exact target IDs, complete cursor pages, and ignores explicit holds',async()=>{
 let calls=0;
 const read=createShopifyRepairSourceReader({authenticatedQuery:async(doc,v)=>{
  assert.match(doc,/^query /);assert.doesNotMatch(doc,/\bmutation\b|\bemail\b|\bphone\b|\bbillingAddress\b/);
  calls++;
  if(v.ids){assert.deepEqual(v.ids,[gid(1),gid(2)]);return result({nodes:[node(gid(2),page([item(20)])),node(gid(1),page([item(10)],true,'fixture-cursor'))]});}
  assert.deepEqual(v,{id:gid(1),after:'fixture-cursor'});return result({node:node(gid(1),page([item(11)]))});
 }});
 const r=await read([target(1),target(2),target(3,'hold')],SHOP);
 assert.equal(calls,2);assert.equal(r.sourceComplete,true);assert.equal(r.sourceShop,SHOP);assert.equal(r.source.find(o=>o.id===gid(1)).lineItems.nodes.length,2);assert.equal(r.source.find(o=>o.id===gid(1)).lineItems.pageInfo.hasNextPage,false);
});
test('source reader rejects partial, wrong-store, duplicate and missing node responses without raw errors',async()=>{
 for(const response of [null,{...result({nodes:[node(gid(1),page([item(10)]))]}),errors:[{message:'private marker'}]},result({nodes:[null]}),result({nodes:[node(gid(2),page([item(10)]))]}),{data:{shop:{myshopifyDomain:'wrong.invalid'},nodes:[node(gid(1),page([item(10)]))]}}]){
  const read=createShopifyRepairSourceReader({authenticatedQuery:async()=>response});
  await assert.rejects(()=>read([target(1)],SHOP),{message:'shopify_source_incomplete_reaudit'});
 }
});
test('source reader rejects cursor loops, duplicate item, version drift and incomplete pagination',async()=>{
 for(const invalid of ['loop','duplicate','version','missing']){
  const read=createShopifyRepairSourceReader({authenticatedQuery:async(_,v)=>{
   if(v.ids)return result({nodes:[node(gid(1),page([item(10)],true,'fixture-cursor'))]});
   const n=node(gid(1),page([item(invalid==='duplicate'?10:11)],invalid==='loop'||invalid==='missing',invalid==='loop'?'fixture-cursor':null));
   if(invalid==='version')n.updatedAt='2024-01-03T00:00:00Z';return result({node:n});
  }});
  await assert.rejects(()=>read([target(1)],SHOP),{message:'shopify_source_incomplete_reaudit'});
 }
});
test('source reader splits ID lookup into bounded requests, never silently truncates',async()=>{
 let calls=0;const read=createShopifyRepairSourceReader({authenticatedQuery:async(_,v)=>{calls++;assert.ok(v.ids.length<=10);return result({nodes:v.ids.map((id)=>node(id,page([item(Number(id.split('/').at(-1))+1000)])))});}});
 const r=await read(Array.from({length:23},(_,i)=>target(i+1)),SHOP);assert.equal(calls,3);assert.equal(r.source.length,23);
});
