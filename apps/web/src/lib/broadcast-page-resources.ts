/**
 * 各 API は独立している。管理者専用/障害時の補助 API が
 * 正常な一覧・タグ・セグメントの読み込みを打ち消さないようにする。
 */
export function settleBroadcastPageResources<B, T, S, E>(
  broadcasts: Promise<B>,
  tags: Promise<T>,
  segments: Promise<S>,
  safety: Promise<E>,
) {
  return Promise.allSettled([broadcasts, tags, segments, safety] as const)
}
