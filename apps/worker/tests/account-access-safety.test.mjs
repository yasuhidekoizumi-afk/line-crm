import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === '@line-crm/db' && context.parentURL?.includes('/middleware/account-access.ts')) {
    return nextResolve(new URL('../../../packages/db/src/account-access.ts', import.meta.url).href, context);
  }
  return nextResolve(specifier, context);
}});
const { authorizeConfigRoute, requireChatScope, requireScopedAccess, SCOPED_CHAT_LIST_CONDITION } = await import('../src/middleware/account-access.ts');

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE staff_line_account_permissions(staff_member_id TEXT,line_account_id TEXT,account_role TEXT);
    CREATE TABLE scenarios(id TEXT PRIMARY KEY,line_account_id TEXT);
    CREATE TABLE scenario_steps(id TEXT PRIMARY KEY,scenario_id TEXT);
    CREATE TABLE friends(id TEXT PRIMARY KEY,line_account_id TEXT);
    CREATE TABLE chats(id TEXT PRIMARY KEY,friend_id TEXT,line_account_id TEXT,channel TEXT);
    INSERT INTO staff_line_account_permissions VALUES ('operator','a','operator'), ('admin-a','a','account_admin');
    INSERT INTO scenarios VALUES ('sa','a'),('sb','b'),('old',NULL);
    INSERT INTO scenario_steps VALUES ('step-a','sa'),('step-b','sb');
    INSERT INTO friends VALUES ('fa','a'),('fb','b'),('old-f',NULL);
    INSERT INTO chats VALUES ('ca','fa','a','line'),('cb','fb','b','line'),('bad','fb','a','line'),('email','old-f',NULL,'email_jp'),('email-a','fa','a','email_jp'),('mismatch','fa','b','line');`);
  const db = { prepare(query) { return { bind(...values) { return { async first() { return sql.prepare(query).get(...values) ?? null; } }; } }; } };
  function ctx(id, role, method='GET', params={}, query={}, body={}) {
    return { env: { DB: db }, get: () => ({ id, role }),
      req:{ method, param:key=>params[key], query:key=>query[key], async json(){ return body; } },
      json: (data,status)=>({data,status}) };
  }
  ctx.listScoped = account => sql.prepare(`SELECT id FROM (SELECT c.id,c.line_account_id AS chat_account_id,c.channel,f.line_account_id FROM chats c JOIN friends f ON f.id=c.friend_id) x WHERE x.line_account_id=? AND ${SCOPED_CHAT_LIST_CONDITION}`).all(account).map(row=>row.id);
  return ctx;
}
test('アカウント未指定の一般スタッフ・別アカウント・operatorの設定変更を拒否', async ()=>{
  const c=fixture();
  assert.equal((await requireScopedAccess(c('operator','staff'),null)).status,403);
  assert.equal((await requireScopedAccess(c('operator','staff'),'b')).status,403);
  assert.equal(await requireScopedAccess(c('operator','staff'),'a'),null);
  assert.equal((await authorizeConfigRoute(c('operator','staff','PUT',{id:'sa'}),'scenarios')).status,403);
  assert.equal(await authorizeConfigRoute(c('admin-a','staff','PUT',{id:'sa'}),'scenarios'),null);
  assert.equal((await authorizeConfigRoute(c('admin-a','staff','GET',{id:'sb'}),'scenarios')).status,403);
  assert.equal(await requireScopedAccess(c('owner','owner'),null),null);
});
test('管理画面の親IDと別のステップID、別アカウントの友だちを登録できない', async ()=>{
  const c=fixture();
  assert.equal((await authorizeConfigRoute(c('admin-a','staff','DELETE',{id:'sa',stepId:'step-b'}),'scenarios')).status,404);
  assert.equal((await authorizeConfigRoute(c('admin-a','staff','POST',{id:'sa',friendId:'fb'}),'scenarios')).status,403);
  assert.equal(await authorizeConfigRoute(c('admin-a','staff','POST',{id:'sa',friendId:'fa'}),'scenarios'),null);
  assert.equal((await authorizeConfigRoute(c('admin-a','staff','POST',{}, {}, {lineAccountId:'b'}),'scenarios')).status,403);
});
test('チャットは顧客の所属を検査し、矛盾した会話を停止する', async ()=>{
  const c=fixture();
  assert.equal(await requireChatScope(c('operator','staff'),'ca'),null);
  assert.equal((await requireChatScope(c('operator','staff'),'cb')).status,403);
  assert.equal((await requireChatScope(c('owner','owner'),'bad')).status,409);
  assert.equal((await requireChatScope(c('operator','staff'),'email')).status,403);
});

test('チャット一覧も別アカウント・メールの会話を除外する', ()=>{
  const c=fixture();
  assert.deepEqual(c.listScoped('a'),['ca']);
  assert.deepEqual(c.listScoped('b'),['cb']);
});
