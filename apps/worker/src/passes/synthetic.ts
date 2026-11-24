import type { Pool } from 'pg';

/**
 * Test/benchmark support: fills `transactions` of a campaign with ~`rows` synthetic rows in SQL
 * (generate_series, seconds for 1M rows). Units by `u % 100`: 0-54 exact pair, 55-60 amount diff,
 * 61-66 date shift, 67-80 bank reference empty, 81-85 ledger orphan, 86-90 bank orphan, 91-99 pair
 * without reference (190 rows per 100 units, ~58% in exact pairs). References are unique per unit
 * (bijection mod a prime), amounts log-uniform, 80% EUR, dates over 2024-2025, bank ids shuffled.
 * Both rows of a unit share `external_id = 'U<u>'`. Bucket = SQL hash of (currency, amount), not
 * core's `bucketOf`: only "same currency+amount => same bucket" matters here.
 */
export async function seedSynthetic(pool: Pool, campaignId: string, rows: number): Promise<{ exactPairs: number }> {
  const units = Math.ceil(rows / 1.9);
  const unitsCte = `
    WITH u AS (
      SELECT g AS u, g % 100 AS k,
        CASE WHEN abs(hashint8extended(g, 1)) % 100 < 80 THEN 'EUR'
             ELSE (ARRAY['USD','GBP','CHF','JPY'])[1 + abs(hashint8extended(g, 2)) % 4] END AS cur,
        1 + floor(exp((abs(hashint8extended(g, 3)) % 1000000) / 1000000.0 * ln(50000000)))::bigint AS amt,
        DATE '2024-01-01' + (abs(hashint8extended(g, 4)) % 731)::int AS d,
        'R' || lpad(((g * 48271) % 1000000007)::text, 10, '0') AS ref
      FROM generate_series(1, $2::bigint) g
    )`;
  const insert = (side: string) => `
    INSERT INTO transactions (campaign_id, side, external_id, amount_minor, currency, booked_on,
                              reference_norm, counterparty_norm, label_norm, bucket)
    SELECT $1, '${side}', 'U' || u, amt, cur, d, ref, 'cp ' || (u % 3000), 'label ' || u,
           (abs(hashtext(cur || '|' || amt)) % 64)::smallint
    FROM (`;
  await pool.query(
    `${unitsCte} ${insert('ledger')} SELECT u, k, cur, amt, d, CASE WHEN k >= 91 THEN '' ELSE ref END AS ref
       FROM u WHERE k NOT BETWEEN 86 AND 90 ORDER BY u) s`,
    [campaignId, units],
  );
  await pool.query(
    `${unitsCte} ${insert('bank')}
       SELECT u, k, cur,
              CASE WHEN k BETWEEN 55 AND 60 THEN amt + 1 + u % 100 ELSE amt END AS amt,
              CASE WHEN k BETWEEN 61 AND 66 THEN d + 1 + (u % 3)::int ELSE d END AS d,
              CASE WHEN k BETWEEN 67 AND 80 OR k >= 91 THEN '' ELSE ref END AS ref
       FROM u WHERE k NOT BETWEEN 81 AND 85 ORDER BY hashint8extended(u, 9)) s`,
    [campaignId, units],
  );
  let exactPairs = 0;
  for (let g = 1; g <= units; g++) if (g % 100 <= 54) exactPairs++;
  return { exactPairs };
}
