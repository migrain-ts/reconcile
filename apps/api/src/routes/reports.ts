import { Readable } from 'node:stream';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ANOMALY_TYPES } from '@reconcile/core';
import { getReport, type MatchRow, matchesPage } from '@reconcile/db';
import type { Pool } from 'pg';
import { z } from 'zod';
import { type Deps, HttpError, idParams, requireCampaign } from '../http.js';

/** Export page size: keyset pages of at most 5 000 matches, one query each (no client held between pages). */
export const EXPORT_PAGE = 5000;

export const CSV_COLUMNS = [
  'match_id',
  'status',
  'kind',
  'pass',
  'score',
  'ledger_ids',
  'bank_ids',
  'ledger_external_ids',
  'bank_external_ids',
  'currency',
  'ledger_amount_minor',
  'bank_amount_minor',
] as const;

/**
 * One CSV cell (RFC 4180): quoted when it holds a comma, quote, CR or LF, quotes doubled. Formula
 * injection hardening: a cell starting with = + - @ (or tab/CR) gets a leading single quote, unless
 * it is a plain number (e.g. a negative amount), which a spreadsheet never evaluates as a formula.
 */
export function csvCell(v: string): string {
  let s = v;
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvLine(m: MatchRow): string {
  const ledger = m.items.filter((i) => i.side === 'ledger');
  const bank = m.items.filter((i) => i.side === 'bank');
  const sum = (xs: typeof ledger) => xs.reduce((a, i) => a + BigInt(i.amountMinor), 0n).toString();
  const cells = [
    m.id,
    m.status,
    m.kind,
    String(m.pass),
    String(m.score),
    ledger.map((i) => i.transactionId).join('|'),
    bank.map((i) => i.transactionId).join('|'),
    ledger.map((i) => i.externalId ?? '').join('|'),
    bank.map((i) => i.externalId ?? '').join('|'),
    [...new Set(m.items.map((i) => i.currency))].join('|'),
    sum(ledger),
    sum(bank),
  ];
  return cells.map(csvCell).join(',') + '\n';
}

/** Pulls keyset pages lazily: Readable.from only asks for the next chunk when the socket drains. */
async function* exportChunks(pool: Pool, campaignId: string, format: 'csv' | 'json'): AsyncGenerator<string> {
  if (format === 'csv') yield CSV_COLUMNS.join(',') + '\n';
  else yield '[';
  let cursor: string | undefined;
  let first = true;
  for (;;) {
    const rows = await matchesPage(pool, campaignId, { cursor, limit: EXPORT_PAGE });
    if (rows.length === 0) break;
    let chunk = '';
    for (const m of rows) {
      if (format === 'csv') chunk += csvLine(m);
      else {
        chunk += (first ? '\n' : ',\n') + JSON.stringify(m);
        first = false;
      }
    }
    yield chunk;
    if (rows.length < EXPORT_PAGE) break;
    cursor = rows[rows.length - 1]!.id;
  }
  if (format === 'json') yield '\n]\n';
}

export const reportsRoutes: FastifyPluginAsyncZod<Deps> = async (app, { pool }) => {
  app.get(
    '/campaigns/:id/report',
    {
      schema: {
        tags: ['reports'],
        params: idParams,
        response: {
          200: z.object({
            imported: z.number(),
            matched: z.number(),
            unmatched: z.number(),
            proposed: z.number(),
            anomalies: z.record(z.enum(ANOMALY_TYPES), z.number()),
            matchRate: z.number(),
            durationMs: z.number().nullable(),
          }),
        },
      },
    },
    async (req) => getReport(pool, req.params.id),
  );

  app.get(
    '/campaigns/:id/export',
    {
      schema: {
        tags: ['reports'],
        description: `Streams every match of the campaign with its items. csv: one line per match, columns ${CSV_COLUMNS.join(', ')} (multi-valued cells joined with |). json: a JSON array of the same objects as GET /campaigns/{id}/matches items.`,
        params: idParams,
        querystring: z.object({ format: z.enum(['csv', 'json']).default('csv') }),
        produces: ['text/csv', 'application/json'],
      },
    },
    async (req, reply) => {
      const id = req.params.id;
      const { status } = await requireCampaign(pool, id);
      // No snapshot: pages read while passes rewrite matches could mix two states.
      if (status === 'running') throw new HttpError(409, 'campaign_running', `campaign ${id} is running; export it once the run ended`);
      const { format } = req.query;
      // A query error mid-stream (headers already sent) destroys the stream; Fastify then destroys the
      // socket and logs it, so the client sees an aborted transfer, never a clean truncated 200.
      reply
        .header('content-type', format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8')
        .header('content-disposition', `attachment; filename="campaign-${id}-matches.${format}"`);
      // Byte mode (not object mode): the buffer holds about one page, not 16 of them.
      return reply.send(Readable.from(exportChunks(pool, id, format), { objectMode: false }));
    },
  );
};
