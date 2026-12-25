export async function ensureLoyaltyCancellationReviews(db: D1Database): Promise<void> {
  await db.prepare(`CREATE TABLE IF NOT EXISTS loyalty_cancellation_reviews (
    order_id TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at TEXT NOT NULL
  )`).run();
}

export async function countLoyaltyCancellationReviews(db: D1Database): Promise<number> {
  await ensureLoyaltyCancellationReviews(db);
  const result = await db.prepare('SELECT COUNT(*) AS count FROM loyalty_cancellation_reviews')
    .first<{ count: number }>();
  if (!result || !Number.isSafeInteger(result.count)) throw new Error('Cancellation review count unavailable');
  return result.count;
}

/**
 * 注文取消の既存ポイント付与を一度だけ精算する。
 * 残高不足や複数候補は自動で負残高・ランク変更せず、確認待ちにする。
 */
export async function reverseCancelledOrderPoints(db: D1Database, orderId: string): Promise<{
  status: 'applied' | 'already_refunded' | 'no_award_tx' | 'requires_review';
  refundedPoints?: number;
  balance?: number;
}> {
  const previous = await db.prepare(`SELECT 1 FROM loyalty_transactions
    WHERE order_id = ? AND type = 'adjust' AND (reason LIKE '%キャンセル%' OR idempotency_key = ?)`)
    .bind(orderId, 'orders-cancelled:' + orderId).first();
  if (previous) return { status: 'already_refunded' };

  const awards = await db.prepare(`SELECT id, friend_id, points, idempotency_key FROM loyalty_transactions
    WHERE order_id = ? AND type = 'award' ORDER BY created_at DESC`).bind(orderId)
    .all<{ id: string; friend_id: string; points: number; idempotency_key: string | null }>();
  if (!awards.results.length) return { status: 'no_award_tx' };
  const matchingPaid = awards.results.filter(a => a.idempotency_key === 'orders-paid:' + orderId);
  const award = matchingPaid.length === 1 ? matchingPaid[0] : awards.results.length === 1 ? awards.results[0] : null;
  const review = async (reason: string) => {
    await ensureLoyaltyCancellationReviews(db);
    await db.prepare(`INSERT OR IGNORE INTO loyalty_cancellation_reviews (order_id, reason, created_at)
      VALUES (?, ?, ?)`).bind(orderId, reason, new Date().toISOString()).run();
    return { status: 'requires_review' as const };
  };

  // Once held, only staff review may resolve it; webhook retry must not consume later awards.
  await ensureLoyaltyCancellationReviews(db);
  if (await db.prepare('SELECT 1 FROM loyalty_cancellation_reviews WHERE order_id = ?').bind(orderId).first()) {
    return { status: 'requires_review' };
  }
  if (!award || !Number.isSafeInteger(award.points) || award.points <= 0) return review('ambiguous_award');

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const key = 'orders-cancelled:' + orderId;
  // D1 batch runs as a transaction. Insert the unique adjustment using the current balance,
  // then subtract only if this exact adjustment was inserted. Historical adjustments are respected.
  const [inserted] = await db.batch([
    db.prepare(`INSERT INTO loyalty_transactions
      (id, friend_id, type, points, balance_after, reason, order_id, created_at, source_tx_id, idempotency_key)
      SELECT ?, lp.friend_id, 'adjust', -?, lp.balance - ? + COALESCE(lp.limited_balance,0),
        ?, ?, ?, ?, ?
      FROM loyalty_points lp WHERE lp.friend_id = ? AND lp.balance >= ?
        AND NOT EXISTS (SELECT 1 FROM loyalty_cancellation_reviews WHERE order_id = ?)
        AND NOT EXISTS (SELECT 1 FROM loyalty_transactions
          WHERE order_id = ? AND type = 'adjust' AND (reason LIKE '%キャンセル%' OR idempotency_key = ?))`)
      .bind(id, award.points, award.points, '注文キャンセルによるポイント返還（注文#' + orderId + '）',
        orderId, now, award.id, key, award.friend_id, award.points, orderId, orderId, key),
    db.prepare(`UPDATE loyalty_points SET balance = balance - ?, updated_at = ?
      WHERE friend_id = ? AND EXISTS (SELECT 1 FROM loyalty_transactions WHERE id = ?)`)
      .bind(award.points, now, award.friend_id, id),
  ]);
  if ((inserted.meta?.changes ?? 0) === 1) {
    const current = await db.prepare('SELECT balance FROM loyalty_points WHERE friend_id = ?')
      .bind(award.friend_id).first<{ balance: number }>();
    return { status: 'applied', refundedPoints: award.points, balance: current?.balance };
  }
  if (await db.prepare(`SELECT 1 FROM loyalty_transactions WHERE order_id = ? AND type = 'adjust'
    AND (reason LIKE '%キャンセル%' OR idempotency_key = ?)`).bind(orderId, key).first()) {
    return { status: 'already_refunded' };
  }
  return review('insufficient_balance_or_missing_member');
}
