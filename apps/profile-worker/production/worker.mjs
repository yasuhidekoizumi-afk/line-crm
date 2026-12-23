// Standalone profile service. No CRM bindings, triggers, or public CORS.
const fields = 'firstName lastName defaultPhoneNumber { phoneNumber } defaultAddress { id countryCodeV2 provinceCode city zip address1 address2 }';
const provinces = new Set(Array.from({length:47},(_,i)=>'JP-'+String(i+1).padStart(2,'0')));
const json = (body,status=200) => new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store, max-age=0','X-Content-Type-Options':'nosniff'}});
const equal = (a,b) => { if(a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a.charCodeAt(i)^b.charCodeAt(i);return d===0; };
const production = env => env.PROFILE_MODE === 'production';
async function hmac(secret,message){
  const enc=new TextEncoder(),key=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',key,enc.encode(message))),x=>x.toString(16).padStart(2,'0')).join('');
}
export async function authenticate(url,env,now=Math.floor(Date.now()/1000)){
  const p=url.searchParams, required=['signature','shop','logged_in_customer_id','timestamp','path_prefix'];
  const allowed=new Set([...required,...(production(env)?[]:['stagecheck'])]);
  if(!env.SHOPIFY_CLIENT_SECRET || !env.SHOPIFY_SHOP_DOMAIN || !/^([a-z0-9-]+)\.myshopify\.com$/.test(env.SHOPIFY_SHOP_DOMAIN) || (!production(env)&&(!env.STAGING_CUSTOMER_IDS || (env.PROFILE_MODE && env.PROFILE_MODE!=='staging'))) || required.some(k=>p.getAll(k).length!==1) || [...p.keys()].some(k=>!allowed.has(k)||p.getAll(k).length!==1) || (p.has('stagecheck')&&p.get('stagecheck')!=='1'))return null;
  const id=p.get('logged_in_customer_id'), ts=p.get('timestamp'), sig=p.get('signature');
  if(!/^[1-9]\d{0,19}$/.test(id)||!/^\d{1,12}$/.test(ts)||Math.abs(now-Number(ts))>300||! /^[0-9a-f]{64}$/.test(sig)||p.get('shop')!==env.SHOPIFY_SHOP_DOMAIN||p.get('path_prefix')!=='/apps/oryzae-profile-stage'||(!production(env)&&!env.STAGING_CUSTOMER_IDS.split(',').map(x=>x.trim()).includes(id)))return null;
  const message=[...p.keys()].filter(k=>k!=='signature').map(k=>k+'='+p.get(k)).sort().join('');
  return equal(sig,await hmac(env.SHOPIFY_CLIENT_SECRET,message))?'gid://shopify/Customer/'+id:null;
}
async function issueEditToken(env,id,now=Math.floor(Date.now()/1000)){
  const expires=now+1800;
  return expires+'.'+await hmac(env.SHOPIFY_CLIENT_SECRET,'oryzae-profile-edit-v1|'+env.SHOPIFY_SHOP_DOMAIN+'|'+id+'|'+expires);
}
async function validEditToken(env,id,token,now=Math.floor(Date.now()/1000)){
  if(typeof token!=='string'||!/^\d{1,12}\.[0-9a-f]{64}$/.test(token))return false;
  const [expires,sig]=token.split('.');
  if(Number(expires)<now||Number(expires)>now+1800)return false;
  return equal(sig,await hmac(env.SHOPIFY_CLIENT_SECRET,'oryzae-profile-edit-v1|'+env.SHOPIFY_SHOP_DOMAIN+'|'+id+'|'+expires));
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
    const t=await fetch('https://'+env.SHOPIFY_SHOP_DOMAIN+'/admin/oauth/access_token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:env.SHOPIFY_CLIENT_ID,client_secret:env.SHOPIFY_CLIENT_SECRET,grant_type:'client_credentials'})});
    if(!t.ok)throw Error('token_http_'+t.status);token=(await t.json()).access_token;
  }
  if(!token)throw Error('token');
  const r=await fetch('https://'+env.SHOPIFY_SHOP_DOMAIN+'/admin/api/2026-10/graphql.json',{method:'POST',headers:{'Content-Type':'application/json','X-Shopify-Access-Token':token},body:JSON.stringify({query,variables})});
  if(!r.ok)throw Error('admin_http_'+r.status);const j=await r.json();if(j.errors?.length||!j.data){const c=j.errors?.[0]?.extensions?.code;throw Error(c==='ACCESS_DENIED'?'graphql_access_denied':'graphql');}return j.data;
}
export async function handle(req,env,call=admin){
  const url=new URL(req.url);
  if(!['/profile','/profile/','/'].includes(url.pathname))return json({success:false,error:'Not found'},404);
  const id=await authenticate(url,env);
  const check=!production(env)&&req.method==='GET'&&url.searchParams.get('stagecheck')==='1';
  if(!id)return json({success:false,error:'本人確認ができません。'},check?200:401);
  if(!['GET','POST'].includes(req.method))return json({success:false,error:'Method not allowed'},405);
  if(req.method==='POST'&&(req.headers.get('Content-Type')||'').split(';')[0].trim().toLowerCase()!=='application/json')return json({success:false,error:'入力形式が正しくありません。'},415);
  let v;
  if(req.method==='POST'){
    try{
      const reader=req.body?.getReader();if(!reader)throw Error('入力形式が正しくありません。');
      const parts=[];let size=0;
      for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>8192){await reader.cancel();throw Error('入力が長すぎます。');}parts.push(value);}
      const bytes=new Uint8Array(size);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.length;}
      const raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
      if(production(env)&&!await validEditToken(env,id,raw?.editToken))return json({success:false,error:'本人確認の有効期限が切れました。画面を再読み込みしてください。'},403);
      if(!raw||Object.keys(raw).some(k=>!['firstName','lastName','phone','zip','provinceCode','city','address1','address2','editToken'].includes(k)))return json({success:false,error:'入力形式が正しくありません。'},400);
      v=validate(raw);
    }catch(e){return json({success:false,error:e instanceof SyntaxError||e instanceof TypeError?'入力形式が正しくありません。':e.message},400);}
  }
  const read=async()=>{let r=await call(env,'query($id:ID!){customer(id:$id){'+fields+'}}',{id});if(!r.customer)throw Error('customer');return r.customer;};
  let current;try{current=await read();}catch(e){const m=e?.message||'';const reason=/^(token|admin)_http_[1-5][0-9]{2}$/.test(m)||['token','admin','graphql','graphql_access_denied','customer'].includes(m)?m:'unknown';return json({success:false,error:'顧客情報を取得できませんでした。',...(check?{reason}:{})},check?200:502);}
  if(check)return json({success:true,profileRead:true});
  if(req.method==='GET')return json({success:true,profile:publicProfile(current),editToken:await issueEditToken(env,id)});
  if(current.defaultAddress && current.defaultAddress.countryCodeV2!=='JP')return json({success:false,error:'日本以外のお届け先はサポートへお問い合わせください。'},400);
  const failures={}, saved=[];
  const mutation='mutation($input:CustomerInput!){customerUpdate(input:$input){customer{id} userErrors{field message}}}';
  const writeProfile=async (field,input,error)=>{
    const {customerUpdate:p}=await call(env,mutation,{input:{id,...input}});
    if(p.userErrors.length||!p.customer)failures[field]=error;
    else saved.push(field);
  };
  try{
    const name={};
    if(v.firstName!==(current.firstName||''))name.firstName=v.firstName;
    if(v.lastName!==(current.lastName||''))name.lastName=v.lastName;
    if(Object.keys(name).length)await writeProfile('name',name,'名前を保存できませんでした。');
    if((v.phone||'')!==(current.defaultPhoneNumber?.phoneNumber||''))await writeProfile('phone',{phone:v.phone},'電話番号を保存できません。別のアカウントに登録済みでないかご確認ください。');
    const a=current.defaultAddress;
    const changedAddress=!a||['provinceCode','city','zip','address1','address2'].some(k=>(a[k]||'')!==v.address[k] && !(k==='zip'&&(a[k]||'').replace(/-/g,'')===v.address[k].replace(/-/g,'')));
    if(changedAddress){
      const result=a?await call(env,'mutation($customerId:ID!,$addressId:ID!,$address:MailingAddressInput!){customerAddressUpdate(customerId:$customerId,addressId:$addressId,address:$address){address{id} userErrors{field message}}}',{customerId:id,addressId:a.id,address:v.address}):await call(env,'mutation($customerId:ID!,$address:MailingAddressInput!){customerAddressCreate(customerId:$customerId,address:$address,setAsDefault:true){address{id} userErrors{field message}}}',{customerId:id,address:{...v.address,firstName:v.firstName,lastName:v.lastName}});
      const ar=result.customerAddressUpdate||result.customerAddressCreate;
      if(ar.userErrors.length||!ar.address)failures.address='住所を保存できませんでした。入力内容をご確認ください。';
      else saved.push('address');
    }
    const persisted=await read(), a2=persisted.defaultAddress;
    if(persisted.firstName!==v.firstName||persisted.lastName!==v.lastName)failures.name??='名前の保存結果を確認できませんでした。';
    if((persisted.defaultPhoneNumber?.phoneNumber||'')!==(v.phone||''))failures.phone??='電話番号の保存結果を確認できませんでした。';
    if(!a2||a2.countryCodeV2!=='JP'||['provinceCode','city','address1','address2'].some(k=>(a2[k]||'')!==v.address[k])||(a2.zip||'').replace(/-/g,'')!==v.address.zip.replace(/-/g,''))failures.address??='住所の保存結果を確認できませんでした。';
    const confirmed=saved.filter(k=>!failures[k]);
    if(Object.keys(failures).length){
      const labels={name:'名前',phone:'電話番号',address:'住所'};
      const prefix=confirmed.length?confirmed.map(k=>labels[k]).join('・')+'は保存済みです。':'';
      return json({success:false,partial:confirmed.length>0,error:prefix+Object.values(failures).join(' '),fieldErrors:failures,saved:confirmed,profile:publicProfile(persisted)},422);
    }
    return json({success:true,profile:publicProfile(persisted)});
  }catch{return json({success:false,partial:saved.length>0,error:'保存結果を確認できませんでした。画面を再読み込みして登録内容を確認してください。'},502);}
}
export default {fetch(req,env){return handle(req,env);}};
