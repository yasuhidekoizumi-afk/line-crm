/** Marketing email consent must be explicit for the recipient's exact Shopify customer and email. */
export async function hasVerifiedMarketingConsent(
  db: D1Database,
  customer: { email: string | null; shopify_customer_id_jp: string | null; region: string },
): Promise<boolean> {
  const email = customer.email?.trim().toLowerCase();
  const customerId = customer.shopify_customer_id_jp?.trim();
  // The current consent ledger belongs to the JP Shopify store only.
  // Require a complete refresh and a per-recipient timestamp within 24 hours (stored as JST).
  if (!email || !customerId || customer.region !== 'JP') return false;
  const row = await db.prepare(
    `SELECT 1 AS allowed FROM email_contacts e
       WHERE e.shopify_customer_id = ? AND lower(trim(e.email)) = ?
         AND e.email_state = 'SUBSCRIBED'
         AND EXISTS (SELECT 1 FROM email_sync_state WHERE id = 1 AND completed = 1)
         AND e.synced_at >= strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours', '-24 hours')
         AND e.synced_at <= strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')
         AND NOT EXISTS (SELECT 1 FROM email_contacts x
           WHERE lower(trim(x.email)) = lower(trim(e.email))
             AND COALESCE(x.email_state, '') <> 'SUBSCRIBED')`,
  ).bind(customerId, email).first<{ allowed: number }>();
  return row?.allowed === 1;
}
