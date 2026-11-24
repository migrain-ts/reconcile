import type { JobKind } from '@reconcile/db';
import { runFinalize } from '../passes/finalize.js';
import { runPass1 } from '../passes/pass1.js';
import { runPass2 } from '../passes/pass2.js';
import { runPass3 } from '../passes/pass3.js';
import type { Handler } from '../runtime.js';
import { importHandler } from './import.js';

/** Handler registry; later tasks register their job kinds here. */
export const handlers: Partial<Record<JobKind, Handler>> = {
  import: importHandler,
  pass1: async (ctx, job) => {
    await runPass1(ctx, job);
  },
  pass2: async (ctx, job) => {
    await runPass2(ctx, job);
  },
  pass3: async (ctx, job) => {
    await runPass3(ctx, job);
  },
  finalize: runFinalize,
};
