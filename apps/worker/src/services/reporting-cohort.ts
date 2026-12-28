import { reportingIdentityCtes } from './reporting-identity.ts';

/** Observed-first-order cohorts only. No name, email, phone or cross-store IDs. */
export const COHORT_DEFINITION='observed_first_order_mature_f2_v1';
export function matureCohortSql(orderPredicate:string){
  return `WITH ${reportingIdentityCtes(orderPredicate)},
  ranked AS (
    SELECT shopify_customer_id AS sid, julianday(processed_at) AS jd,
      date(processed_at,'+9 hours') AS jst_day, total_price, identity_state,
      ROW_NUMBER() OVER(PARTITION BY shopify_customer_id ORDER BY julianday(processed_at),shopify_order_id) AS seq
    FROM report_orders
    WHERE COALESCE(trim(shopify_customer_id),'')<>'' AND shopify_customer_id NOT GLOB '*[^0-9]*'
  ),
  journeys AS (
    SELECT sid,
      MAX(CASE WHEN seq=1 THEN jd END) first_jd,
      MAX(CASE WHEN seq=1 THEN jst_day END) first_day,
      MAX(CASE WHEN seq=2 THEN jd END) second_jd,
      SUM(total_price) observed_order_total,
      SUM(CASE WHEN total_price IS NULL OR total_price<0 OR total_price<>CAST(total_price AS INTEGER) THEN 1 ELSE 0 END) invalid_amounts,
      CASE WHEN SUM(identity_state IN ('conflict','ambiguous','no_shopify_id'))>0 THEN 'uncertain'
           WHEN SUM(identity_state='confirmed_line')=COUNT(*) THEN 'confirmed_current_line'
           WHEN SUM(identity_state IN ('placeholder_only','no_evidence'))=COUNT(*) THEN 'not_confirmed'
           ELSE 'uncertain' END AS identity_segment
    FROM ranked GROUP BY sid
  ),
  chosen AS (
    SELECT substr(first_day,1,7) AS month,identity_segment,first_jd,second_jd,observed_order_total,invalid_amounts,
      julianday(?) AS cutoff
    FROM journeys WHERE substr(first_day,1,7)>=? AND substr(first_day,1,7)<=?
  )
  SELECT month,identity_segment,COUNT(*) AS observed_first_customers,
    SUM(second_jd IS NOT NULL) AS observed_repeat_customers,
    SUM(first_jd+30<cutoff) AS matured_30,
    SUM(CASE WHEN first_jd+30<cutoff AND second_jd IS NOT NULL AND second_jd<=first_jd+30 THEN 1 ELSE 0 END) AS f2_30,
    SUM(first_jd+90<cutoff) AS matured_90,
    SUM(CASE WHEN first_jd+90<cutoff AND second_jd IS NOT NULL AND second_jd<=first_jd+90 THEN 1 ELSE 0 END) AS f2_90,
    CASE WHEN SUM(invalid_amounts)=0 THEN SUM(observed_order_total) ELSE NULL END AS observed_order_total,
    SUM(invalid_amounts) AS invalid_amounts
  FROM chosen GROUP BY month,identity_segment ORDER BY month,identity_segment`;
}
