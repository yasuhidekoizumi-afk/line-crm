/** Read-only source fetcher. No credentials, network implementation, customer
 * contact fields, generic query input, mutation or retry. Trusted authenticated
 * query callback must use the independently verified Admin API store/version.
 */
const MAX_IDS=1000,MAX_ITEMS=8000,NODE_CHUNK=10,PAGE=25,MAX_PAGES=80,MAX_MS=5*60_000;
const require=(ok,msg)=>{if(!ok)throw new Error(msg);};
const orderFields=`id name createdAt processedAt updatedAt cancelledAt test displayFinancialStatus displayFulfillmentStatus
 customer { id } totalPriceSet { shopMoney { amount currencyCode } } subtotalPriceSet { shopMoney { amount currencyCode } }
 totalTaxSet { shopMoney { amount currencyCode } } totalDiscountsSet { shopMoney { amount currencyCode } }
 totalShippingPriceSet { shopMoney { amount currencyCode } }`;
const itemFields=`nodes { id title quantity originalUnitPriceSet { shopMoney { amount currencyCode } }
 totalDiscountSet { shopMoney { amount currencyCode } } product { id productType } variant { id title }
 sku vendor taxable requiresShipping } pageInfo { hasNextPage endCursor }`;
const initial=`query RepairOrders($ids:[ID!]!) { shop { myshopifyDomain } nodes(ids:$ids) { ... on Order { ${orderFields} lineItems(first:${PAGE}) { ${itemFields} } } } }`;
const next=`query RepairOrderItems($id:ID!,$after:String!) { shop { myshopifyDomain } node(id:$id) { ... on Order { id updatedAt lineItems(first:${PAGE},after:$after) { ${itemFields} } } } }`;
const gid=n=>`gid://shopify/Order/${n}`;
function checkPage(page){
 require(page&&Array.isArray(page.nodes)&&page.nodes.length<=PAGE&&typeof page.pageInfo?.hasNextPage==='boolean','invalid_item_page');
 for(const i of page.nodes)require(typeof i?.id==='string'&&/^gid:\/\/shopify\/LineItem\/[1-9]\d*$/.test(i.id),'invalid_item_id');
 if(page.pageInfo.hasNextPage)require(page.nodes.length>0&&typeof page.pageInfo.endCursor==='string'&&page.pageInfo.endCursor.length>0,'missing_item_cursor');
}
export function createShopifyRepairSourceReader({authenticatedQuery}){
 require(typeof authenticatedQuery==='function','authenticated_source_required');
 return async function readSource(targets,expectedShop){
  try{
   require(Array.isArray(targets)&&targets.length<=MAX_IDS&&targets.every(t=>typeof t.id==='string'&&/^[1-9]\d*$/.test(t.id)&&['insert','status','hold'].includes(t.kind))&&new Set(targets.map(t=>t.id)).size===targets.length,'invalid_targets');
   const ids=targets.filter(t=>t.kind!=='hold').map(t=>gid(t.id)),source=[],uniqueItems=new Set();
   require(ids.length>0&&typeof expectedShop==='string','invalid_shop_or_targets');
   const observedAt=Date.now();
   async function query(doc,variables){
    require(Date.now()-observedAt<=MAX_MS,'source_capture_expired');
    const response=await authenticatedQuery(doc,variables);
    require(response&&(!Object.hasOwn(response,'errors')||Array.isArray(response.errors)&&response.errors.length===0)&&response.data?.shop?.myshopifyDomain===expectedShop,'source_response_failed');
    require(Date.now()-observedAt<=MAX_MS,'source_capture_expired');
    return response.data;
   }
   for(let offset=0;offset<ids.length;offset+=NODE_CHUNK){
    const wanted=ids.slice(offset,offset+NODE_CHUNK),data=await query(initial,{ids:wanted});
    require(Array.isArray(data.nodes)&&data.nodes.length===wanted.length&&data.nodes.every(o=>o&&wanted.includes(o.id))&&new Set(data.nodes.map(o=>o.id)).size===wanted.length,'missing_or_duplicate_order');
    for(const raw of data.nodes){
     const node=structuredClone(raw);
     require(typeof node.updatedAt==='string','missing_source_version');
     let page=node.lineItems,pages=1;const items=[],cursors=new Set();
     while(true){
      checkPage(page);
      for(const item of page.nodes){require(!uniqueItems.has(item.id),'duplicate_item');uniqueItems.add(item.id);require(uniqueItems.size<=MAX_ITEMS,'too_many_items');items.push(item);}
      if(!page.pageInfo.hasNextPage)break;
      const after=page.pageInfo.endCursor;
      require(!cursors.has(after)&&pages++<MAX_PAGES,'pagination_loop_or_budget');cursors.add(after);
      const more=await query(next,{id:node.id,after});
      require(more.node?.id===node.id&&more.node.updatedAt===node.updatedAt,'source_changed_during_pagination');
      page=more.node.lineItems;
     }
     require(items.length>0,'missing_items');
     node.lineItems={nodes:items,pageInfo:{hasNextPage:false}};
     source.push(node);
    }
   }
   require(source.length===ids.length,'incomplete_source');
   return {sourceComplete:true,sourceShop:expectedShop,observedAt,source};
  }catch{throw new Error('shopify_source_incomplete_reaudit');}
 };
}
