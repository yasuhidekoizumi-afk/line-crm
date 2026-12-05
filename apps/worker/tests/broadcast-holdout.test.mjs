/**
 * 配信の対照群（holdout）抽選の回帰テスト。
 *
 * ここで守る性質:
 *  - 同じ配信IDと同じ友だちIDなら、何度実行しても同じ人が外れる（監査・再送で説明できる）
 *  - 配信IDが変われば外れる人が変わる（特定の人だけが毎回外れ続けない）
 *  - 母数が小さいとき・pct=0 のときは、対照群を作らず全員に送る
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  holdoutBucket,
  normalizeHoldoutPct,
  splitHoldout,
  twoProportionZ,
  HOLDOUT_MIN_POOL,
} from '../src/utils/broadcast-holdout.ts';

const BC = '11111111-2222-3333-4444-555555555555';
const BC2 = '99999999-8888-7777-6666-555555555555';

const people = (n) => Array.from({ length: n }, (_, i) => ({ id: `friend-${i}` }));
const key = (p) => p.id;

test('bucket は 0-99 に収まり、同じ入力で同じ値になる', () => {
  for (const seed of ['a', 'friend-1', BC + ':friend-9']) {
    const first = holdoutBucket(seed);
    assert.equal(first, holdoutBucket(seed));
    assert.ok(first >= 0 && first <= 99, `${seed} -> ${first}`);
  }
});

test('pct=0 なら誰も外さない', () => {
  const split = splitHoldout(people(1000), { broadcastId: BC, pct: 0, key });
  assert.equal(split.held.length, 0);
  assert.equal(split.send.length, 1000);
  assert.equal(split.appliedPct, 0);
});

test('母数が下限未満なら対照群を作らない', () => {
  const split = splitHoldout(people(HOLDOUT_MIN_POOL - 1), { broadcastId: BC, pct: 10, key });
  assert.equal(split.held.length, 0);
  assert.equal(split.send.length, HOLDOUT_MIN_POOL - 1);
  assert.equal(split.appliedPct, 0, '適用しなかったことを0で返す');
});

test('5%指定でおおよそ5%が外れ、全体は保存される', () => {
  const items = people(10_000);
  const split = splitHoldout(items, { broadcastId: BC, pct: 5, key });
  const rate = split.held.length / items.length;
  assert.ok(rate > 0.035 && rate < 0.065, `held rate=${rate}`);
  assert.equal(split.send.length + split.held.length, items.length);

  // 重複・取りこぼしが無い
  const seen = new Set([...split.send, ...split.held].map(key));
  assert.equal(seen.size, items.length);
  assert.equal(new Set(split.send.map(key)).size, split.send.length);
});

test('同じ配信IDなら抽選結果は再現する（再送・監査で同じ人を外す）', () => {
  const items = people(2000);
  const a = splitHoldout(items, { broadcastId: BC, pct: 10, key });
  const b = splitHoldout(items, { broadcastId: BC, pct: 10, key });
  assert.deepEqual(a.held.map(key).sort(), b.held.map(key).sort());
});

test('配信IDが変われば外れる人が変わる（毎回同じ人が外れ続けない）', () => {
  const items = people(2000);
  const a = new Set(splitHoldout(items, { broadcastId: BC, pct: 10, key }).held.map(key));
  const b = new Set(splitHoldout(items, { broadcastId: BC2, pct: 10, key }).held.map(key));
  const overlap = [...a].filter((id) => b.has(id)).length;
  const expected = (a.size * b.size) / items.length;
  assert.ok(overlap < expected * 2.5, `overlap=${overlap} expected≈${expected}`);
  assert.notDeepEqual([...a].sort(), [...b].sort());
});

test('pct は 0-50 に丸め、不正値は0に倒す', () => {
  assert.equal(normalizeHoldoutPct(999), 50);
  assert.equal(normalizeHoldoutPct(-3), 0);
  assert.equal(normalizeHoldoutPct(Number.NaN), 0);
  assert.equal(normalizeHoldoutPct('7'), 7);
  assert.equal(normalizeHoldoutPct(4.6), 5);
});

test('比率の差の検定: 同じ率なら差なし、大きな差は有意', () => {
  const same = twoProportionZ(100, 2000, 50, 1000);
  assert.ok(same.z !== null && Math.abs(same.z) < 0.01);
  assert.ok((same.pValue ?? 0) > 0.99);

  const clear = twoProportionZ(250, 5000, 150, 5000); // 5.0% vs 3.0%
  assert.ok((clear.z ?? 0) > 4);
  assert.ok((clear.pValue ?? 1) < 0.001);
});

test('どちらかの群が空なら検定しない', () => {
  assert.deepEqual(twoProportionZ(10, 0, 5, 100), { z: null, pValue: null });
});
