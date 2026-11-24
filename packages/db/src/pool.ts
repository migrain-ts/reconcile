import pg from 'pg';

export type { Pool } from 'pg';

export interface PoolOptions {
  /** Called on idle-client errors (e.g. Postgres restart). Default: one-line console.error. */
  onError?: (err: Error) => void;
  /** Max pool size (pg default 10). */
  max?: number;
}

/** int8 stays a string (pg default): ids are strings, amounts go through BigInt(str). */
export function createPool(
  url: string | undefined = process.env.DATABASE_URL,
  opts: PoolOptions = {},
): pg.Pool {
  if (!url) throw new Error('DATABASE_URL is not set');
  const pool = new pg.Pool({ connectionString: url, max: opts.max });
  const onError = opts.onError ?? ((err) => console.error(`pg pool idle client error: ${err.message}`));
  pool.on('error', onError);
  return pool;
}
