// Standalone profile service. No CRM bindings, triggers, or public CORS.
const fields = 'firstName lastName defaultPhoneNumber { phoneNumber } defaultAddress { id countryCodeV2 provinceCode city zip address1 address2 }';
const provinces = new Set(Array.from({length:47},(_,i)=>'JP-'+String(i+1).padStart(2,'0')));
const json = (body,status=200) => new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
const equal = (a,b) => { if(a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a.charCodeAt(i)^b.charCodeAt(i);return d===0; };
export async function authenticate(url,env,now=Math.floor(Date.now()/1000)){
  const p=url.searchParams, required=['signature','shop','logged_in_customer_id','timestamp','path_prefix'];
  if(!env.SHOPIFY_CLIENT_SECRET || !env.SHOPIFY_SHOP_DOMAIN || !env.STAGING_CUSTOMER_IDS || required.some(k=>p.getAll(k).length!==1))return null;
  const id=p.get('logged_in_customer_id'), ts=p.get('timestamp'), sig=p.get('signature');
  if(!/^\d+$/.test(id)||!/^\d+$/.test(ts)||Math.abs(now-Number(ts))>300||! /^[0-9a-f]{64}$/.test(sig)||p.get('shop')!==env.SHOPIFY_SHOP_DOMAIN||p.get('path_prefix')!=='/apps/oryzae-profile-stage'||!env.STAGING_CUSTOMER_IDS.split(',').map(x=>x.trim()).includes(id))return null;
  const message=[...new Set(p.keys())].filter(k=>k!=='signature').map(k=>k+'='+p.getAll(k).join(',')).sort().join('');
  const enc=new TextEncoder(),key=await crypto.subtle.importKey('raw',enc.encode(env.SHOPIFY_CLIENT_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signed=Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',key,enc.encode(message))),x=>x.toString(16).padStart(2,'0')).join('');
  return equal(sig,signed)?'gid://shopify/Customer/'+id:null;
}
export function validate(raw){
  if(!raw || typeof raw!=='object'||Array.isArray(raw))throw Error('入力内容を確認してください。');
  const get=(k,max,required=false)=>{let v=raw[k];if(typeof v!=='string'||v.length>max||/[\u0000-\u001f\u007f]/.test(v))throw Error('入力内容を確認してください。');v=v.trim();if(required&&!v)throw Error('必須項目を入力してください。');return v;};
  const firstName=get('firstName',100,true),lastName=get('lastName',100,true);
  let phone=get('phone',40).normalize('NFKC').replace(/[\s()-]/g,'');
  if(phone.startsWith('0'))phone='+81'+phone.slice(1);
  if(phone&&!/^\+[1-9]\d{7,14}$/.test(phone))throw Error('電話番号の形式を確認してください。');
  const zip=get('zip',20,true).normalize('NFKC').replace(/-/g,'');
  if(!/^\d{7}$/.test(zip))throw Error('郵便番号は7桁で入力してください。');
  const provinceCode=get('provinceCode',8,true);
  if(!provinces.has(provinceCode))throw Error('都道府県を選択してください。');
  return {firstName,lastName,phone:phone||null,address:{countryCode:'JP',provinceCode,city:get('city',100,true),zip:zip.slice(0,3)+'-'+zip.slice(3),address1:get('address1',200,true),address2:get('address2',200)}};
}
function publicProfile(c){return {firstName:c.firstName||'',lastName:c.lastName||'',phone:c.defaultPhoneNumber?.phoneNumber||'',address:c.defaultAddress||null};}
async function admin(env,query,variables){
  let token=env.SHOPIFY_ADMIN_TOKEN;
  if(!token && env.SHOPIFY_CLIENT_ID && env.SHOPIFY_CLIENT_SECRET){
    const t=await fetch('https://'+env.SHOPIFY_SHOP_DOMAIN+'/admin/oauth/access_token',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({client_id:env.SHOPIFY_CLIENT_ID,client_secret:env.SHOPIFY_CLIENT_SECRET,grant_type:'client_credentials'})});
    if(!t.ok)throw Error('token');token=(await t.json()).access_token;
  }
  if(!token)throw Error('token');
  const r=await fetch('https://'+env.SHOPIFY_SHOP_DOMAIN+'/admin/api/2026-10/graphql.json',{method:'POST',headers:{'Content-Type':'application/json','X-Shopify-Access-Token':token},body:JSON.stringify({query,variables})});
  if(!r.ok)throw Error('admin');const j=await r.json();if(j.errors?.length||!j.data)throw Error('graphql');return j.data;
}
export async function handle(req,env,call=admin){
  const url=new URL(req.url);
  if(url.pathname!=='/profile')return json({success:false,error:'Not found'},404);
  const id=await authenticate(url,env);
  if(!id)return json({success:false,error:'本人確認ができません。'},401);
  if(!['GET','POST'].includes(req.method))return json({success:false,error:'Method not allowed'},405);
  if(req.method==='POST'&&!(req.headers.get('Content-Type')||'').toLowerCase().startsWith('application/json'))return json({success:false,error:'入力形式が正しくありません。'},415);
  const read=async()=>{let r=await call(env,'query($id:ID!){customer(id:$id){'+fields+'}}',{id});if(!r.customer)throw Error('customer');return r.customer;};
  let current;try{current=await read();}catch{return json({success:false,error:'顧客情報を取得できませんでした。'},502);}
  if(req.method==='GET')return json({success:true,profile:publicProfile(current)});
  let v;try{const body=await req.text();if(body.length>4096)throw Error('入力が長すぎます。');v=validate(JSON.parse(body));}catch(e){return json({success:false,error:e instanceof SyntaxError?'入力形式が正しくありません。':e.message},400);}
  if(current.defaultAddress && current.defaultAddress.countryCodeV2!=='JP')return json({success:false,error:'日本以外のお届け先はサポートへお問い合わせください。'},400);
  let profileDone=false,addressDone=false;
  try{
    const changed=v.firstName!==(current.firstName||'')||v.lastName!==(current.lastName||'')||(v.phone||'')!==(current.defaultPhoneNumber?.phoneNumber||'');
    if(changed){
      const p=await call(env,'mutation($input:CustomerInput!){customerUpdate(input:$input){customer{id} userErrors{field message}}}',{input:{id,firstName:v.firstName,lastName:v.lastName,phone:v.phone}});
      if(p.customerUpdate.userErrors.length||!p.customerUpdate.customer)return json({success:false,error:'名前または電話番号を保存できません。電話番号が他のアカウントに登録済みでないか確認してください。'},422);
    }
    profileDone=true;
    const a=current.defaultAddress;
    const changedAddress=!a||['provinceCode','city','zip','address1','address2'].some(k=>(a[k]||'')!==v.address[k] && !(k==='zip'&&(a[k]||'').replace(/-/g,'')===v.address[k].replace(/-/g,'')));
    if(changedAddress){
      const result=a?await call(env,'mutation($customerId:ID!,$addressId:ID!,$address:MailingAddressInput!){customerAddressUpdate(customerId:$customerId,addressId:$addressId,address:$address){address{id} userErrors{field message}}}',{customerId:id,addressId:a.id,address:v.address}):await call(env,'mutation($customerId:ID!,$address:MailingAddressInput!){customerAddressCreate(customerId:$customerId,address:$address,setAsDefault:true){address{id} userErrors{field message}}}',{customerId:id,address:{...v.address,firstName:v.firstName,lastName:v.lastName,phone:v.phone}});
      const ar=result.customerAddressUpdate||result.customerAddressCreate;
      if(ar.userErrors.length||!ar.address)return json({success:false,partial:true,error:'名前・電話番号は保存済みですが、住所を保存できませんでした。住所を確認して再度保存してください。'},422);
    }
    addressDone=true;
    const persisted=await read(), a2=persisted.defaultAddress;
    if(persisted.firstName!==v.firstName||persisted.lastName!==v.lastName||(persisted.defaultPhoneNumber?.phoneNumber||'')!==(v.phone||'')||!a2||a2.countryCodeV2!=='JP'||['provinceCode','city','address1','address2'].some(k=>(a2[k]||'')!==v.address[k])||(a2.zip||'').replace(/-/g,'')!==v.address.zip.replace(/-/g,''))return json({success:false,partial:true,error:'保存結果を確認できませんでした。画面を再読み込みして登録内容を確認してください。'},502);
    return json({success:true,profile:publicProfile(persisted)});
  }catch{return json({success:false,partial:profileDone||addressDone,error:'保存結果を確認できませんでした。画面を再読み込みして登録内容を確認してください。'},502);}
}
export default {fetch(req,env){return handle(req,env);}};
