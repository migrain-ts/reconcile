import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { createCampaign, refreshRunStatus, RunAlreadyActiveError, startRun } from './campaigns.js';
import { NotFoundError, rejectMatch, relaunchCampaign, resolveAnomaly, ReviewStateError, validateMatch } from './review.js';
import { withTestDb } from './testing.js';

async function tx(pool: Pool, campaignId: string, side: 'ledger' | 'bank'): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO transactions (campaign_id, side, amount_minor, currency, booked_on, bucket)
     VALUES ($1, $2, 1000, 'EUR', '2025-02-10', 0) RETURNING id`,
    [campaignId, side],
  );
  return rows[0].id;
}

/** A match of campaignId/runId with one ledger and one bank item (active unless rejected). */
async function match(pool: Pool, campaignId: string, runId: string | null, status: string, l: string, b: string): Promise<string> {
  const m = await pool.query(
    `INSERT INTO matches (campaign_id, run_id, job_id, pass, score, status, kind)
     VALUES ($1, $2, 1, 3, 0.8, $3, 'one_to_one') RETURNING id`,
    [campaignId, runId, status],
  );
  await pool.query(
    `INSERT INTO match_items (match_id, transaction_id, campaign_id, side, active)
     VALUES ($1, $2, $4, 'ledger', $5), ($1, $3, $4, 'bank', $5)`,
    [m.rows[0].id, l, b, campaignId, status !== 'rejected'],
  );
  return m.rows[0].id;
}

async function anomaly(pool: Pool, campaignId: string, runId: string | null, status = 'open'): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO anomalies (campaign_id, run_id, type, status, transaction_ids) VALUES ($1, $2, 'orphan_ledger', $3, '{1}') RETURNING id`,
    [campaignId, runId, status],
  );
  return rows[0].id;
}

async function matchState(pool: Pool, id: string) {
  const { rows } = await pool.query(
    `SELECT m.status, array_agg(mi.active ORDER BY mi.side) AS active FROM matches m
     JOIN match_items mi ON mi.match_id = m.id WHERE m.id = $1 GROUP BY m.status`,
    [id],
  );
  return rows[0];
}

/** Invariant: transaction ids in more than one active match_item (must be empty). */
async function duplicatedActiveItems(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query(`SELECT transaction_id FROM match_items WHERE active GROUP BY 1 HAVING count(*) > 1`);
  return rows.map((r) => r.transaction_id);
}

async function campaign(pool: Pool): Promise<string> {
  const { id } = await createCampaign(pool, { name: 'review' });
  return id;
}

/** Campaign with one transaction per side, a run started and completed (all jobs marked done). */
async function completedRun(pool: Pool): Promise<{ campaignId: string; runId: string }> {
  const campaignId = await campaign(pool);
  await tx(pool, campaignId, 'ledger');
  await tx(pool, campaignId, 'bank');
  await pool.query(`UPDATE campaigns SET status = 'ready' WHERE id = $1`, [campaignId]);
  const { runId } = await startRun(pool, campaignId);
  await pool.query(`UPDATE jobs SET status = 'done' WHERE run_id = $1`, [runId]);
  expect(await refreshRunStatus(pool, runId)).toBe('completed');
  return { campaignId, runId };
}

describe('validateMatch / rejectMatch', () => {
  it('validates a proposed (or auto) match; validating twice is a no-op', () =>
    withTestDb(async (pool) => {
      const c = await campaign(pool);
      const p = await match(pool, c, null, 'proposed', await tx(pool, c, 'ledger'), await tx(pool, c, 'bank'));
      const a = await match(pool, c, null, 'auto', await tx(pool, c, 'ledger'), await tx(pool, c, 'bank'));
      await validateMatch(pool, p);
      await validateMatch(pool, p);
      await validateMatch(pool, a);
      expect(await matchState(pool, p)).toEqual({ status: 'validated', active: [true, true] });
      expect(await matchState(pool, a)).toEqual({ status: 'validated', active: [true, true] });
    }));

  it('validating a rejected match -> ReviewStateError; unknown id -> NotFoundError', () =>
    withTestDb(async (pool) => {
      const c = await campaign(pool);
      const m = await match(pool, c, null, 'proposed', await tx(pool, c, 'ledger'), await tx(pool, c, 'bank'));
      await rejectMatch(pool, m);
      const err = await validateMatch(pool, m).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ReviewStateError);
      expect((err as ReviewStateError).code).toBe('MATCH_REJECTED');
      expect(await matchState(pool, m)).toEqual({ status: 'rejected', active: [false, false] });
      await expect(validateMatch(pool, '999999')).rejects.toBeInstanceOf(NotFoundError);
      await expect(rejectMatch(pool, '999999')).rejects.toBeInstanceOf(NotFoundError);
    }));

  it('rejecting frees the transactions for a rematch; rejecting twice is a no-op; a validated match can be rejected', () =>
    withTestDb(async (pool) => {
      const c = await campaign(pool);
      const [l, b] = [await tx(pool, c, 'ledger'), await tx(pool, c, 'bank')];
      const m = await match(pool, c, null, 'auto', l, b);
      // Taken: a second active match on the same transactions hits the unique index.
      await expect(match(pool, c, null, 'proposed', l, b)).rejects.toMatchObject({ code: '23505' });
      await rejectMatch(pool, m);
      await rejectMatch(pool, m);
      expect(await matchState(pool, m)).toEqual({ status: 'rejected', active: [false, false] });
      const again = await match(pool, c, null, 'proposed', l, b);
      expect(await matchState(pool, again)).toEqual({ status: 'proposed', active: [true, true] });

      await validateMatch(pool, again);
      await rejectMatch(pool, again);
      expect(await matchState(pool, again)).toEqual({ status: 'rejected', active: [false, false] });
      expect(await duplicatedActiveItems(pool)).toEqual([]);
    }));

  it('concurrent validate + reject on one match: one consistent final state, only ReviewStateError', () =>
    withTestDb(async (pool) => {
      const c = await campaign(pool);
      for (let i = 0; i < 10; i++) {
        const m = await match(pool, c, null, 'proposed', await tx(pool, c, 'ledger'), await tx(pool, c, 'bank'));
        const ops = i % 2 ? [validateMatch(pool, m), rejectMatch(pool, m)] : [rejectMatch(pool, m), validateMatch(pool, m)];
        const res = await Promise.allSettled(ops);
        for (const r of res) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ReviewStateError);
        const s = await matchState(pool, m);
        // validate-then-reject ends rejected; reject-then-validate ends rejected with a ReviewStateError.
        expect(s).toEqual({ status: 'rejected', active: [false, false] });
      }
      expect(await duplicatedActiveItems(pool)).toEqual([]);
    }));
});

describe('resolveAnomaly', () => {
  it('open -> accepted | dismissed with note and timestamp; same resolution again is a no-op, another one throws', () =>
    withTestDb(async (pool) => {
      const c = await campaign(pool);
      const a = await anomaly(pool, c, null);
      const d = await anomaly(pool, c, null);
      await resolveAnomaly(pool, a, 'accepted', 'vu avec la compta');
      await resolveAnomaly(pool, d, 'dismissed');
      await resolveAnomaly(pool, a, 'accepted', 'ignored note');
      const err = await resolveAnomaly(pool, d, 'accepted').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ReviewStateError);
      expect((err as ReviewStateError).code).toBe('ANOMALY_ALREADY_RESOLVED');
      const { rows } = await pool.query(
        `SELECT status, note, resolved_at IS NOT NULL AS resolved FROM anomalies WHERE id = ANY($1) ORDER BY id`,
        [[a, d]],
      );
      expect(rows).toEqual([
        { status: 'accepted', note: 'vu avec la compta', resolved: true },
        { status: 'dismissed', note: null, resolved: true },
      ]);
      await expect(resolveAnomaly(pool, '999999', 'accepted')).rejects.toBeInstanceOf(NotFoundError);
    }));
});

describe('relaunchCampaign', () => {
  it('after a complete run: keeps validated and rejected matches and resolved anomalies, new run', () =>
    withTestDb(async (pool) => {
      const { campaignId: c, runId } = await completedRun(pool);
      const pair = async () => [await tx(pool, c, 'ledger'), await tx(pool, c, 'bank')] as const;
      const validated = await match(pool, c, runId, 'proposed', ...(await pair()));
      await validateMatch(pool, validated);
      const rejected = await match(pool, c, runId, 'auto', ...(await pair()));
      await rejectMatch(pool, rejected);
      const auto = await match(pool, c, runId, 'auto', ...(await pair()));
      const proposed = await match(pool, c, runId, 'proposed', ...(await pair()));
      const open = await anomaly(pool, c, runId);
      const dismissed = await anomaly(pool, c, runId);
      await resolveAnomaly(pool, dismissed, 'dismissed');

      const { runId: next } = await relaunchCampaign(pool, c);
      expect(next).not.toBe(runId);
      const ms = await pool.query(`SELECT id, status FROM matches WHERE campaign_id = $1 ORDER BY id`, [c]);
      expect(ms.rows).toEqual([
        { id: validated, status: 'validated' },
        { id: rejected, status: 'rejected' },
      ]);
      expect(await matchState(pool, validated)).toEqual({ status: 'validated', active: [true, true] });
      const orphanItems = await pool.query(`SELECT count(*)::int AS n FROM match_items WHERE match_id = ANY($1)`, [[auto, proposed]]);
      expect(orphanItems.rows[0].n).toBe(0);
      const an = await pool.query(`SELECT id FROM anomalies WHERE campaign_id = $1 ORDER BY id`, [c]);
      expect(an.rows.map((r) => r.id)).toEqual([dismissed]);
      expect(open).not.toBe(dismissed);
      const st = await pool.query(`SELECT status FROM campaigns WHERE id = $1`, [c]);
      expect(st.rows[0].status).toBe('running');
      const jobs = await pool.query(`SELECT count(*)::int AS n FROM jobs WHERE run_id = $1`, [next]);
      expect(jobs.rows[0].n).toBeGreaterThan(0);
      expect(await duplicatedActiveItems(pool)).toEqual([]);
    }));

  it('while a run is active -> RunAlreadyActiveError, nothing deleted', () =>
    withTestDb(async (pool) => {
      const { campaignId: c } = await completedRun(pool);
      const { runId } = await relaunchCampaign(pool, c);
      const m = await match(pool, c, runId, 'auto', await tx(pool, c, 'ledger'), await tx(pool, c, 'bank'));
      await expect(relaunchCampaign(pool, c)).rejects.toBeInstanceOf(RunAlreadyActiveError);
      expect(await matchState(pool, m)).toEqual({ status: 'auto', active: [true, true] });
      const runs = await pool.query(`SELECT count(*)::int AS n FROM campaign_runs WHERE campaign_id = $1`, [c]);
      expect(runs.rows[0].n).toBe(2);
    }));
});

describe('M2: no manual review while the campaign has an active run', () => {
  it('validate, reject and resolve throw ReviewStateError(RUN_ACTIVE) and change nothing; allowed again once the run ended', () =>
    withTestDb(async (pool) => {
      const c = await campaign(pool);
      const m = await match(pool, c, null, 'proposed', await tx(pool, c, 'ledger'), await tx(pool, c, 'bank'));
      const a = await anomaly(pool, c, null);
      await pool.query(`UPDATE campaigns SET status = 'running' WHERE id = $1`, [c]);
      for (const act of [() => validateMatch(pool, m), () => rejectMatch(pool, m), () => resolveAnomaly(pool, a, 'dismissed')]) {
        await expect(act()).rejects.toMatchObject({ name: 'ReviewStateError', code: 'RUN_ACTIVE' });
      }
      expect(await matchState(pool, m)).toEqual({ status: 'proposed', active: [true, true] });
      expect((await pool.query('SELECT status FROM anomalies WHERE id = $1', [a])).rows[0].status).toBe('open');
      await pool.query(`UPDATE campaigns SET status = 'completed' WHERE id = $1`, [c]);
      await rejectMatch(pool, m);
      await resolveAnomaly(pool, a, 'dismissed');
      expect(await matchState(pool, m)).toEqual({ status: 'rejected', active: [false, false] });
    }));

  it('unknown ids stay NotFoundError', () =>
    withTestDb(async (pool) => {
      await expect(validateMatch(pool, '999')).rejects.toThrow(NotFoundError);
      await expect(resolveAnomaly(pool, '999', 'accepted')).rejects.toThrow(NotFoundError);
    }));
});
