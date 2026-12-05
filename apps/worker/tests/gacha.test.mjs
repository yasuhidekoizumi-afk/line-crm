/**
 * 抽選ロジックの回帰テスト。
 * 「設定した確率通りに出るか」を固定する。ここが狂うと、
 * 当選率の実測と設定が食い違って原因を追えなくなる。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickGachaPrize, gachaOdds } from '../src/utils/gacha.ts';

const prizes = [
  { id: 'a', name: '大当たり', weight: 1 },
  { id: 'b', name: '中当たり', weight: 9 },
  { id: 'c', name: 'はずれ', weight: 90 },
];

test('設定上の確率を返す', () => {
  assert.deepEqual(gachaOdds(prizes), [
    { id: 'a', name: '大当たり', pct: 1 },
    { id: 'b', name: '中当たり', pct: 9 },
    { id: 'c', name: 'はずれ', pct: 90 },
  ]);
});

test('rand=0 は最初の賞、rand→1 は最後の賞', () => {
  assert.equal(pickGachaPrize(prizes, () => 0)?.name, '大当たり');
  assert.equal(pickGachaPrize(prizes, () => 0.999999)?.name, 'はずれ');
});

test('重み0・負値は抽選対象から外す', () => {
  const withBroken = [...prizes, { id: 'd', name: '無効', weight: 0 }, { id: 'e', name: '負', weight: -5 }];
  assert.equal(pickGachaPrize(withBroken, () => 0.999999)?.name, 'はずれ');
  assert.deepEqual(gachaOdds(withBroken).map((o) => o.name), ['大当たり', '中当たり', 'はずれ']);
});

test('有効な賞が無ければ null（止めない）', () => {
  assert.equal(pickGachaPrize([], () => 0.5), null);
  assert.equal(pickGachaPrize([{ id: 'x', name: 'x', weight: 0 }], () => 0.5), null);
});

test('1万回引くと設定確率に近い（±1.5pt）', () => {
  // 決定的なLCGで再現性を持たせる
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const counts = new Map();
  for (let i = 0; i < 10000; i += 1) {
    const p = pickGachaPrize(prizes, rand);
    if (p) counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
  }
  const pct = (n) => ((counts.get(n) ?? 0) / 10000) * 100;
  assert.ok(Math.abs(pct('大当たり') - 1) < 1.5, `大当たり=${pct('大当たり')}`);
  assert.ok(Math.abs(pct('中当たり') - 9) < 1.5, `中当たり=${pct('中当たり')}`);
  assert.ok(Math.abs(pct('はずれ') - 90) < 1.5, `はずれ=${pct('はずれ')}`);
});
