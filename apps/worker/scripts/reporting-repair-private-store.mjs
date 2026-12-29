/** Operator-side only, never imported by the Worker.
 * Stores restart evidence and acknowledgement records in a NEW private local
 * run directory. Caller is responsible for choosing a private encrypted disk,
 * retention, and backup. No default path, file upload, or production config.
 */
import {mkdir,stat,realpath,open} from 'node:fs/promises';
import {resolve,isAbsolute,join} from 'node:path';
const check=(ok,msg)=>{if(!ok)throw new Error(msg);};
const runTag=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(v);
const hash=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const events=new Set(['approved_start','intent','unknown_reaudit','postcondition_mismatch','postcondition_unavailable','verified','verified_complete']);
async function syncDir(path){
 const dir=await open(path,'r');try{await dir.sync();}finally{await dir.close();}
}
async function createPrivateFile(path){
 const f=await open(path,'wx',0o600);
 try{const s=await f.stat();check(s.isFile()&&(s.mode&0o777)===0o600&&s.uid===process.getuid(),'unsafe_private_file');return f;}catch(e){await f.close();throw e;}
}
/** Creates an exclusive run directory. Never resumes a previous run. */
export async function createPrivateRepairStore({privateRoot,runId}){
 check(typeof process.getuid==='function'&&typeof privateRoot==='string'&&isAbsolute(privateRoot)&&runTag(runId),'invalid_private_store');
 const root=resolve(privateRoot),actual=await realpath(root),s=await stat(root);
 check(actual===root&&s.isDirectory()&&s.uid===process.getuid()&&(s.mode&0o777)===0o700,'unsafe_private_root');
 const path=join(root,runId);
 await mkdir(path,{mode:0o700}); // EEXIST is deliberately never recovered.
 await syncDir(root);
 let evidenceDigest=null;
 let reviewDigest=null,closed=false,writing=false;
 const journalFile=await createPrivateFile(join(path,'receipts.ndjson'));
 await syncDir(path);
 return Object.freeze({
  async persistEvidence(evidence){
   if(closed||evidenceDigest!==null||writing||evidence?.runId!==runId||!hash(evidence.evidenceDigest)||!hash(evidence.reviewDigest))return false;
   writing=true;
   try{
    const f=await createPrivateFile(join(path,'evidence.json'));
    try{await f.writeFile(JSON.stringify(evidence)+'\n','utf8');await f.sync();}finally{await f.close();}
    await syncDir(path);
    evidenceDigest=evidence.evidenceDigest;reviewDigest=evidence.reviewDigest;
    return true;
   }catch{return false;}finally{writing=false;}
  },
  async journal(e){
   if(closed||writing||evidenceDigest===null||e?.runId!==runId||e.reviewDigest!==reviewDigest||!events.has(e.event)||!Number.isSafeInteger(e.batch)||!Number.isSafeInteger(e.orders)||e.orders<0)return false;
   writing=true;
   try{
    // Explicit projection prevents caller-supplied extra fields in log files.
    await journalFile.writeFile(JSON.stringify({runId,reviewDigest,evidenceDigest,event:e.event,batch:e.batch,orders:e.orders,recordedAt:new Date().toISOString()})+'\n','utf8');
    await journalFile.sync();
    return true;
   }catch{return false;}finally{writing=false;}
  },
  async close(){check(!writing,'private_store_busy');if(!closed){closed=true;await journalFile.close();}}
 });
}
