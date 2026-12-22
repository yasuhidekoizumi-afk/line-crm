import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHmac,webcrypto} from 'node:crypto';
import {authenticate,validate,handle} from './worker.mjs';
if(!globalThis.crypto)globalThis.crypto=webcrypto;
const env={SHOPIFY_CLIENT_SECRET:'test-secret',SHOPIFY_SHOP_DOMAIN:'example.myshopify.com',STAGING_CUSTOMER_IDS:'123'};
function signed(id='123',now=Math.floor(Date.now()/1000)){
 const u=new URL('https://worker.example/profile');for(const [k,v] of Object.entries({shop:env.SHOPIFY_SHOP_DOMAIN,logged_in_customer_id:id,timestamp:String(now),path_prefix:'/apps/oryzae-profile-stage'}))u.searchParams.set(k,v);
 u.searchParams.set('signature',createHmac('sha256',env.SHOPIFY_CLIENT_SECRET).update([...u.searchParams].map(([k,v])=>k+'='+v).sort().join('')).digest('hex'));return u;
}
const data={firstName:'太郎',lastName:'試験',phone:'090-0000-0000',zip:'1000001',provinceCode:'JP-13',city:'千代田区',address1:'試験1',address2:''};
test('signed account only, forged and expired requests rejected',async()=>{assert.equal(await authenticate(signed(),env),'gid://shopify/Customer/123');assert.equal(await authenticate(signed('456'),env),null);assert.equal(await authenticate(signed('123',1),env),null);const u=signed();u.searchParams.set('logged_in_customer_id','456');assert.equal(await authenticate(u,env),null);assert.equal(await authenticate(signed(),{...env,STAGING_CUSTOMER_IDS:''}),null);});
test('normalize and validate phone/address',()=>{assert.equal(validate(data).phone,'+819000000000');assert.equal(validate(data).address.zip,'100-0001');assert.throws(()=>validate({...data,phone:'bad'}));assert.throws(()=>validate({...data,provinceCode:'US'}));});
function client(fail=false){let state={firstName:'旧',lastName:'姓',defaultPhoneNumber:{phoneNumber:'+819111111111'},defaultAddress:{id:'gid://shopify/MailingAddress/1',countryCodeV2:'JP',provinceCode:'JP-13',city:'旧市',zip:'100-0001',address1:'旧1',address2:''}};let calls=[];return {calls,call:async(_e,q,v)=>{calls.push({q,v});if(q.startsWith('query'))return {customer:state};if(q.includes('customerUpdate')){state={...state,firstName:v.input.firstName,lastName:v.input.lastName,defaultPhoneNumber:{phoneNumber:v.input.phone}};return {customerUpdate:{customer:{id:v.input.id},userErrors:[]}};}if(q.includes('customerAddressUpdate')){if(fail)return {customerAddressUpdate:{address:null,userErrors:[{message:'invalid'}]}};state={...state,defaultAddress:{...state.defaultAddress,...v.address}};return {customerAddressUpdate:{address:{id:v.addressId},userErrors:[]}};}throw Error('unexpected');}}}
const post=()=>new Request(signed(),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
test('save all fields, re-read and preserve recipient fields',async()=>{const c=client();let r=await handle(post(),env,c.call);assert.equal(r.status,200);assert.equal((await r.json()).profile.phone,'+819000000000');assert.equal(c.calls.length,4);assert.equal(c.calls[2].v.addressId,'gid://shopify/MailingAddress/1');assert.equal('phone' in c.calls[2].v.address,false);assert.equal('firstName' in c.calls[2].v.address,false);});
test('partial error on failed address save, no success message',async()=>{const c=client(true);const r=await handle(post(),env,c.call);assert.equal(r.status,422);const b=await r.json();assert.equal(b.success,false);assert.equal(b.partial,true);});
test('unauthenticated calls never reach API',async()=>{const c=client();const r=await handle(new Request('https://worker.example/profile'),env,c.call);assert.equal(r.status,401);assert.equal(c.calls.length,0);});
test('form content type rejected',async()=>{const c=client();const r=await handle(new Request(signed(),{method:'POST',body:'phone=x'}),env,c.call);assert.equal(r.status,415);assert.equal(c.calls.length,0);});
