import { z } from 'zod';
import { DEFAULT_MAX_UPLOAD_BYTES } from './routes/imports.js';

const posInt = (def: number) => z.coerce.number().int().min(1).default(def);

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  UPLOAD_DIR: z.string().min(1, 'UPLOAD_DIR is required'),
  UPLOAD_MAX_BYTES: posInt(DEFAULT_MAX_UPLOAD_BYTES),
  /** Comma-separated allowed origins; empty = CORS disabled. */
  CORS_ORIGIN: z.string().default(''),
  API_POOL_MAX: posInt(10),
});

export interface ApiConfig {
  databaseUrl: string;
  host: string;
  port: number;
  uploadDir: string;
  maxUploadBytes: number;
  corsOrigin: string[];
  poolMax: number;
}

/** Validates the environment; throws an Error naming every invalid variable. */
export function parseApiConfig(env: NodeJS.ProcessEnv): ApiConfig {
  const blank = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')); // '' = unset
  const r = envSchema.safeParse(blank);
  if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const e = r.data;
  return {
    databaseUrl: e.DATABASE_URL,
    host: e.HOST,
    port: e.PORT,
    uploadDir: e.UPLOAD_DIR,
    maxUploadBytes: e.UPLOAD_MAX_BYTES,
    corsOrigin: e.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean),
    poolMax: e.API_POOL_MAX,
  };
}
