/** Marketing email consent must be explicit for the recipient's exact Shopify customer and email. */
export async function hasVerifiedMarketingConsent(
  db: D1Database,
  customer: { email: string | null; shopify_customer_id_jp: string | null; region: string },
): Promise<boolean> {
  const email = customer.email?.trim().toLowerCase();
  const customerId = customer.shopify_customer_id_jp?.trim();
  // The current consent ledger belongs to the JP Shopify store only.
  if (!email || !customerId || customer.region !== 'JP') return false;
  const row = await db.prepare(
    `SELECT 1 AS allowed FROM email_contacts e
       WHERE e.shopify_customer_id = ? AND lower(trim(e.email)) = ?
         AND e.email_state = 'SUBSCRIBED'
         AND NOT EXISTS (SELECT 1 FROM email_contacts x
           WHERE lower(trim(x.email)) = lower(trim(e.email))
             AND COALESCE(x.email_state, '') <> 'SUBSCRIBED')`,
  ).bind(customerId, email).first<{ allowed: number }>();
  return row?.allowed === 1;
}
