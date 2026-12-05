/**
 * ガチャ・抽選の抽選ロジック（純粋関数のみ）。
 *
 * なぜ純粋関数にするか:
 *   当選確率は「設定した通りに出ているか」を後から検証する必要がある。
 *   DBや乱数源に依存しない形にしておくと、確率の偏りをテストで固定できる。
 */

export interface GachaPrizeLike {
  id: string;
  name: string;
  weight: number;
}

/**
 * 重み付き抽選。rand は [0,1) を返す関数（既定 Math.random）。
 * 重みが0以下・負値の賞は抽選対象から外す（設定ミスで当たらないように）。
 * 有効な賞が無い場合は null。
 */
export function pickGachaPrize<T extends GachaPrizeLike>(
  prizes: readonly T[],
  rand: () => number = Math.random,
): T | null {
  const valid = prizes.filter((p) => Number.isFinite(p.weight) && p.weight > 0);
  if (valid.length === 0) return null;

  const total = valid.reduce((sum, p) => sum + p.weight, 0);
  let point = rand() * total;
  if (!Number.isFinite(point) || point < 0) point = 0;

  for (const prize of valid) {
    point -= prize.weight;
    if (point < 0) return prize;
  }
  // 浮動小数の誤差で最後まで残った場合は最後の賞に倒す（nullを返して止まらない）
  return valid[valid.length - 1];
}

/** 設定上の当選確率（%）を返す。画面表示と実測の比較に使う */
export function gachaOdds(prizes: readonly GachaPrizeLike[]): Array<{ id: string; name: string; pct: number }> {
  const valid = prizes.filter((p) => Number.isFinite(p.weight) && p.weight > 0);
  const total = valid.reduce((sum, p) => sum + p.weight, 0);
  if (total <= 0) return [];
  return valid.map((p) => ({
    id: p.id,
    name: p.name,
    pct: Math.round((p.weight / total) * 10000) / 100,
  }));
}
