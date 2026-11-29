/**
 * 顧客向けAPIの本人確認（customer-sig）の回帰テスト。
 *
 * 2026-11の事故は「署名が実装されていたのに一度も有効化されなかった」こと。
 * そのため、ここでは (1) モードの既定が fail-closed であること、
 * (2) 正しいhex/base64署名だけが通ること、(3) 期限切れ・他人IDが落ちること
 * を固定する。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { customerSigMode, verifyCustomerSignature } from '../src/utils/customer-sig-core.ts';

const SECRET = 'test-signing-secret';

function sign(id: string, expires: number, secret = SECRET): { hex: string; b64: string } {
  const msg = `${id}:${expires}`;
  return {
    hex: createHmac('sha256', secret).update(msg).digest('hex'),
    b64: createHmac('sha256', secret).update(msg).digest('base64'),
  };
}

const now = () => Math.floor(Date.now() / 1000);

test('モードは未設定でも enforce（設定し忘れで素通りしない）', () => {
  assert.equal(customerSigMode({}), 'enforce');
  assert.equal(customerSigMode({ CUSTOMER_SIG_MODE: '' }), 'enforce');
});

test('モードの明示指定を尊重する', () => {
  assert.equal(customerSigMode({ CUSTOMER_SIG_MODE: 'off' }), 'off');
  assert.equal(customerSigMode({ CUSTOMER_SIG_MODE: 'log' }), 'log');
  assert.equal(customerSigMode({ CUSTOMER_SIG_MODE: 'ENFORCE' }), 'enforce');
});

test('想定外の値は enforce に倒す（タイポで穴が開かない）', () => {
  assert.equal(customerSigMode({ CUSTOMER_SIG_MODE: 'enfroce' }), 'enforce');
});

test('旧フラグ REQUIRE_CUSTOMER_SIG=1 との後方互換', () => {
  assert.equal(customerSigMode({ REQUIRE_CUSTOMER_SIG: '1' }), 'enforce');
});

test('正しい hex 署名は通る', async () => {
  const id = '23905701986463';
  const expires = String(now() + 300);
  const { hex } = sign(id, Number(expires));
  assert.equal(await verifyCustomerSignature(SECRET, id, expires, hex), true);
});

test('正しい base64 署名も通る（テーマ実装の揺れを吸収）', async () => {
  const id = '23905701986463';
  const expires = String(now() + 300);
  const { b64 } = sign(id, Number(expires));
  assert.equal(await verifyCustomerSignature(SECRET, id, expires, b64), true);
});

test('他人の顧客IDには無効', async () => {
  const expires = String(now() + 300);
  const { hex } = sign('23905701986463', Number(expires));
  assert.equal(await verifyCustomerSignature(SECRET, '99999999999999', expires, hex), false);
});

test('期限切れは無効', async () => {
  const id = '23905701986463';
  const expires = String(now() - 1);
  const { hex } = sign(id, Number(expires));
  assert.equal(await verifyCustomerSignature(SECRET, id, expires, hex), false);
});

test('30分以上先の期限は無効（時計ずれの上限）', async () => {
  const id = '23905701986463';
  const expires = String(now() + 60 * 31);
  const { hex } = sign(id, Number(expires));
  assert.equal(await verifyCustomerSignature(SECRET, id, expires, hex), false);
});

test('別シークレットの署名は通らない', async () => {
  const id = '23905701986463';
  const expires = String(now() + 300);
  const { hex } = sign(id, Number(expires), 'other-secret');
  assert.equal(await verifyCustomerSignature(SECRET, id, expires, hex), false);
});
