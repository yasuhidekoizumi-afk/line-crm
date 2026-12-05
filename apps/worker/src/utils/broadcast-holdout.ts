/**
 * 配信の非配信対照群（holdout）の抽選。純粋関数のみ（DB・ネットワークに触らない）。
 *
 * 目的: 「配信した群」と「配信しなかった群」の購入率差でしか増分は測れない。
 * 配信後に遡って対照群を作ることはできないため、送信時に抽選して残す。
 *
 * 設計上の約束:
 *  - 抽選は broadcastId と友だちIDのハッシュで決まる。同じ配信を再送しても同じ人が外れる（監査可能）。
 *  - 配信ごとにハッシュの種が変わるので、特定の人が毎回外れ続けることはない（累積の機会損失を避ける）。
 *  - 母数が小さいと1人の差が数ptになり誤読するため、200人未満では抽選しない。
 *  - pct は最大50%。それ以上外すと「配信していない」と言えない。
 */

/** これ未満の母数では対照群を作らない（差が偶然で動くため） */
export const HOLDOUT_MIN_POOL = 200;

/** 外せる上限（%） */
export const HOLDOUT_MAX_PCT = 50;

/** 既定の外し率（%）。販促配信の推奨値 */
export const HOLDOUT_DEFAULT_PCT = 5;

/**
 * FNV-1a 32bit。SQLite にハッシュ関数が無いため、抽選はアプリ側で行う。
 * 暗号用途ではない（対照群の割付にだけ使う）。
 */
export function holdoutBucket(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 100;
}

/** 入力の pct を 0〜50 の整数に丸める。不正値は0（＝対照群なし）に倒す */
export function normalizeHoldoutPct(pct: unknown): number {
  const value = Number(pct);
  if (!Number.isFinite(value)) return 0;
  return Math.min(HOLDOUT_MAX_PCT, Math.max(0, Math.round(value)));
}

export interface HoldoutSplit<T> {
  /** 実際に配信する対象（順序は入力のまま） */
  send: T[];
  /** 配信しない対象 */
  held: T[];
  /** key → bucket（0-99）。記録用。抽選しなかった場合は空 */
  bucketByKey: Map<string, number>;
  /** 実際に適用した外し率（母数不足などで0になることがある） */
  appliedPct: number;
}

export interface SplitHoldoutOptions<T> {
  /** 配信ID。抽選の種に使う */
  broadcastId: string;
  /** 外し率（%）。normalizeHoldoutPct を通す */
  pct: number;
  /** 友だちを一意に識別するキー（friends.id を推奨） */
  key: (item: T) => string;
  /** 母数の下限。既定 HOLDOUT_MIN_POOL */
  minPool?: number;
}

/**
 * 対象を「配信する群」と「配信しない群」に分ける。
 * 外し率0・母数不足・抽選結果が全員内側だった場合は、全員配信（対照群なし）に倒す。
 * 対照群が空のまま「増分を測った」と言われるほうが危険なため、空なら作らなかったことを返す。
 */
export function splitHoldout<T>(
  items: readonly T[],
  options: SplitHoldoutOptions<T>,
): HoldoutSplit<T> {
  const pct = normalizeHoldoutPct(options.pct);
  const minPool = options.minPool ?? HOLDOUT_MIN_POOL;
  const all: HoldoutSplit<T> = {
    send: [...items],
    held: [],
    bucketByKey: new Map(),
    appliedPct: 0,
  };

  if (pct === 0 || items.length < minPool) return all;

  const send: T[] = [];
  const held: T[] = [];
  const bucketByKey = new Map<string, number>();

  for (const item of items) {
    const key = options.key(item);
    const bucket = holdoutBucket(`${options.broadcastId}:${key}`);
    bucketByKey.set(key, bucket);
    if (bucket < pct) held.push(item);
    else send.push(item);
  }

  if (held.length === 0 || send.length === 0) return all;

  return { send, held, bucketByKey, appliedPct: pct };
}

/**
 * 2群の比率差の検定（正規近似の両側z検定）。
 * 少人数では正規近似が荒れるため、p値は参考値として扱い、判断は購入率の差と母数で行う。
 */
export function twoProportionZ(
  buyersA: number,
  nA: number,
  buyersB: number,
  nB: number,
): { z: number | null; pValue: number | null } {
  if (nA <= 0 || nB <= 0) return { z: null, pValue: null };
  const pA = buyersA / nA;
  const pB = buyersB / nB;
  const pooled = (buyersA + buyersB) / (nA + nB);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / nA + 1 / nB));
  if (!Number.isFinite(se) || se === 0) return { z: null, pValue: null };
  const z = (pA - pB) / se;
  return { z, pValue: 2 * (1 - normalCdf(Math.abs(z))) };
}

/** 標準正規分布の累積分布関数（Abramowitz & Stegun 7.1.26 の近似） */
function normalCdf(z: number): number {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-ax * ax);
  return sign * y;
}
