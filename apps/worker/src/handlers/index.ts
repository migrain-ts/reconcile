import type { JobKind } from '@reconcile/db';
import { runPass1 } from '../passes/pass1.js';
import type { Handler } from '../runtime.js';
import { importHandler } from './import.js';

/** Handler registry; later tasks register their job kinds here. */
export const handlers: Partial<Record<JobKind, Handler>> = {
  import: importHandler,
  pass1: async (ctx, job) => {
    await runPass1(ctx, job);
  },
};
