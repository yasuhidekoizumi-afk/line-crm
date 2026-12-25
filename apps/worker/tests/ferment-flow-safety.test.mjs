import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { getDueEnrollments, claimEnrollmentForDelivery } from '../../../packages/db/src/ferment.ts';
test('停止中フローを配信せず、確認不明のステップを再取得しない', async ()=>{
  const sql=new DatabaseSync(':memory:');
  const date='2020-01-01T00:00:00Z';
  sql.exec(`CREATE TABLE email_flows(flow_id TEXT PRIMARY KEY,is_active INTEGER);
    CREATE TABLE email_flow_enrollments(enrollment_id TEXT PRIMARY KEY,flow_id TEXT,status TEXT,next_send_at TEXT);
    INSERT INTO email_flows VALUES ('on',1),('off',0);
    INSERT INTO email_flow_enrollments VALUES ('a','on','active','${date}'),('b','off','active','${date}');`);
  const db={prepare(query){return {bind(...values){return {
    async all(){return {results:sql.prepare(query).all(...values)}},
    async run(){return {meta:{changes:Number(sql.prepare(query).run(...values).changes)}}}
  }}}}};
  assert.deepEqual((await getDueEnrollments(db)).map(r=>r.enrollment_id),['a']);
  assert.equal(await claimEnrollmentForDelivery(db,'b',date),false);
  assert.equal(await claimEnrollmentForDelivery(db,'a',date),true);
  assert.equal(await claimEnrollmentForDelivery(db,'a',date),false);
  assert.equal(sql.prepare("SELECT status FROM email_flow_enrollments WHERE enrollment_id='a'").get().status,'paused');
  assert.equal((await getDueEnrollments(db)).length,0);
});
