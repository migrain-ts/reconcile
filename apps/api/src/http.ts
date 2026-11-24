import type { FastifyInstance, RawServerDefault, FastifyBaseLogger } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import { z } from 'zod';

export interface Deps {
  pool: Pool;
  uploadDir: string;
  /** Upload size limit in bytes (default 10 GiB). */
  maxUploadBytes?: number;
  /** SSE run progress: poll period (default 1 s) and keep-alive ping period (default 20 s). Test hooks. */
  progressPollMs?: number;
  progressPingMs?: number;
}

export type App = FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse, FastifyBaseLogger, ZodTypeProvider>;

/** An error with an HTTP status and a public body (`error` code + message). */
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly error: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const notFound = (what: string, id: string): HttpError => new HttpError(404, 'not_found', `${what} ${id} not found`);

const INT8_MAX = 9223372036854775807n;

/** int8 id as a decimal string (R6): /^\d+$/ and within bigint range. */
export const idString = z
  .string()
  .regex(/^\d+$/, 'must be a positive integer string')
  .refine((s) => !/^\d+$/.test(s) || (s.length <= 19 && BigInt(s) <= INT8_MAX), 'out of range');

export const idParams = z.object({ id: idString });

export const MAX_LIMIT = 500;

/** Keyset pagination: cursor = last id seen, limit 1..500 (default 100). */
export const pageQuery = z.object({
  cursor: idString.optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(100),
});

export const page = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), nextCursor: z.string().nullable() });

/**
 * Builds a page from rows fetched with LIMIT limit + 1: the extra row only signals that more
 * exist; nextCursor is the id of the last returned item.
 */
export function toPage<T extends { id: string }>(rows: T[], limit: number): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.id : null };
}

export async function requireCampaign(pool: Pool, id: string): Promise<{ status: string }> {
  const { rows } = await pool.query('SELECT status FROM campaigns WHERE id = $1', [id]);
  if (!rows[0]) throw notFound('campaign', id);
  return rows[0];
}

/** Public error body. */
export const errorBody = z.object({ error: z.string(), message: z.string() }).catchall(z.unknown());
