import { z } from 'zod';

const windowDays = z.number().int().min(0).max(14);
const unit = z.number().min(0).max(1);

export const ruleSetSchema = z.object({
  version: z.literal(1),
  buckets: z.number().int().positive(),
  passes: z.object({
    exact: z.object({ enabled: z.boolean() }),
    tolerance: z.object({
      amountAbsMinor: z.number().int().min(0),
      amountPct: z.number().min(0),
      dateWindowDays: windowDays,
    }),
    fuzzy: z
      .object({
        dateWindowDays: windowDays,
        maxBlockSize: z.number().int().positive(),
        maxGroupSize: z.number().int().positive(),
        amountScaleMinor: z.number().int().positive(),
        weights: z.object({
          amount: unit,
          date: unit,
          reference: unit,
          counterparty: unit,
          label: unit,
        }),
        autoAcceptScore: unit,
        proposeScore: unit,
        ambiguityDelta: unit,
      })
      .refine(
        (f) => {
          const w = f.weights;
          return Math.abs(w.amount + w.date + w.reference + w.counterparty + w.label - 1) <= 1e-9;
        },
        { message: 'weights must sum to 1 (within 1e-9)' },
      )
      .refine((f) => f.proposeScore <= f.autoAcceptScore, {
        message: 'proposeScore must be <= autoAcceptScore',
      }),
  }),
});

export type RuleSet = z.infer<typeof ruleSetSchema>;

export const defaultRuleSet: RuleSet = {
  version: 1,
  buckets: 64,
  passes: {
    exact: { enabled: true },
    tolerance: { amountAbsMinor: 100, amountPct: 0, dateWindowDays: 3 },
    fuzzy: {
      dateWindowDays: 7,
      maxBlockSize: 2000,
      maxGroupSize: 5,
      amountScaleMinor: 500,
      weights: { amount: 0.35, date: 0.15, reference: 0.2, counterparty: 0.15, label: 0.15 },
      autoAcceptScore: 0.95,
      proposeScore: 0.7,
      ambiguityDelta: 0.05,
    },
  },
};

export function parseRuleSet(input: unknown): RuleSet {
  return ruleSetSchema.parse(input);
}
