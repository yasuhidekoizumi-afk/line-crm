/** Read-only probe of the fields used by the existing consent sync job.
 * Never returns/logs credentials, customer IDs, email addresses or API bodies.
 * No synchronization, recipient selection, or marketing send occurs.
 */
export async function probeConsentRead(domain:string|undefined, token:string|undefined|null):Promise<string>{
  if(!domain||domain.toLowerCase()!=='yasuhide-koizumi.myshopify.com')return 'shop_unverified';
  if(!token)return 'credential_missing';
  try{
    const res=await fetch(`https://${domain}/admin/api/2026-10/graphql.json`,{
      method:'POST',redirect:'error',
      headers:{'X-Shopify-Access-Token':token,'Content-Type':'application/json'},
      body:JSON.stringify({query:'query ConsentReadDiagnostic { customers(first: 1) { edges { node { id defaultEmailAddress { emailAddress marketingState } numberOfOrders updatedAt } } pageInfo { hasNextPage endCursor } } }'}),
    });
    if(!res.ok)return res.status===401||res.status===403?'authorization_failed':res.status===429?'throttled':'http_failure';
    const body=await res.json() as {data?:{customers?:{edges?:unknown[];pageInfo?:{hasNextPage?:unknown}}};errors?:unknown[]};
    if(body.errors?.length)return 'graphql_error';
    if(!Array.isArray(body.data?.customers?.edges)||typeof body.data?.customers?.pageInfo?.hasNextPage!=='boolean')return 'invalid_response';
    return body.data.customers.edges.length?'read_ok':'empty_store';
  } catch{return 'connection_failed';}
}
