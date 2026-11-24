import pg from 'pg';

export type { Pool } from 'pg';

/** int8 stays a string (pg default): ids are strings, amounts go through BigInt(str). */
export function createPool(url: string | undefined = process.env.DATABASE_URL): pg.Pool {
  if (!url) throw new Error('DATABASE_URL is not set');
  return new pg.Pool({ connectionString: url });
}
