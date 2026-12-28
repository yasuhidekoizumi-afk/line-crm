import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,chmod,stat,readFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPrivateRepairStore} from '../scripts/reporting-repair-private-store.mjs';
const runId='fixture-run',reviewDigest='a'.repeat(64),evidenceDigest='b'.repeat(64);
const evidence={format:1,runId,reviewDigest,evidenceDigest,batches:[]};
const event={runId,reviewDigest,event:'intent',batch:0,orders:1};
test('private operator store creates exclusive 0700 directory and durable 0600 evidence/receipt files',async()=>{
 const root=await mkdtemp(join(tmpdir(),'reporting-fixture-'));await chmod(root,0o700);
 try{
  const store=await createPrivateRepairStore({privateRoot:root,runId});
  try{
   assert.equal(await store.journal(event),false,'journal cannot precede evidence');
   assert.equal(await store.persistEvidence(evidence),true);
   assert.equal(await store.persistEvidence(evidence),false);
   assert.equal(await store.journal({...event,doNotLog:'fixture secret'}),true);
   assert.equal(await store.journal({...event,event:'verified'}),true);
   assert.equal(await store.journal({...event,reviewDigest:'wrong'}),false);
   await assert.rejects(()=>createPrivateRepairStore({privateRoot:root,runId}));
  }finally{await store.close();}
  const dir=join(root,runId);
  assert.equal((await stat(dir)).mode&0o777,0o700);
  for(const f of ['evidence.json','receipts.ndjson'])assert.equal((await stat(join(dir,f))).mode&0o777,0o600);
  assert.deepEqual(JSON.parse(await readFile(join(dir,'evidence.json'),'utf8')),evidence);
  const log=(await readFile(join(dir,'receipts.ndjson'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(log.map(x=>x.event),['intent','verified']);assert.ok(!JSON.stringify(log).includes('fixture secret'));
  assert.equal(await store.journal(event),false);
 }finally{await rm(root,{recursive:true,force:true});}
});
test('private operator store refuses shared directory, unsafe tag and symlink alias',async()=>{
 const root=await mkdtemp(join(tmpdir(),'reporting-fixture-'));
 try{
  await chmod(root,0o755);await assert.rejects(()=>createPrivateRepairStore({privateRoot:root,runId}),/unsafe_private_root/);
  await chmod(root,0o700);await assert.rejects(()=>createPrivateRepairStore({privateRoot:root,runId:'../escape'}),/invalid_private_store/);
  const alias=join(root,'alias');await symlink(root,alias);await assert.rejects(()=>createPrivateRepairStore({privateRoot:alias,runId}),/unsafe_private_root/);
 }finally{await rm(root,{recursive:true,force:true});}
});
