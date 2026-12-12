/**
 * The thresholds of guarded batch approval (design 4.8). Defaults are the design's; a deployment may tighten them with
 * environment variables, within the bounds below. The values in force are stored with every batch (`rule_json`).
 */
export interface BatchPolicy {
  /** Share of the batch a person judges: 5 to 10 %. */
  sampleRate: number;
  sampleMin: number;
  sampleMax: number;
  /** Sample products judged DEFECT that still allow the release. */
  maxDefects: number;
  /** Products in one batch. */
  maxSize: number;
  /**
   * Minimum consistency score (0 to 100) of an image set the design lets in without a person's confirmation. Kept in
   * the rule snapshot, but not applied: the single approval blocks an unconfirmed set (IMAGES_NOT_CONFIRMED), and a
   * batch never takes a product the single approval would block.
   */
  minImageConsistency: number;
}

export const DEFAULT_BATCH_POLICY: BatchPolicy = {
  sampleRate: 0.1,
  sampleMin: 5,
  sampleMax: 25,
  maxDefects: 0,
  maxSize: 200,
  minImageConsistency: 80,
};

/** Version of the sampling rule; part of `rule_id = 'batch:<id>@<version>'`. Raise it when the rule changes. */
export const RULE_VERSION = 1;

function number(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** A value inside [min, max], or the default: a typo never widens the guard. */
function within(value: number | undefined, min: number, max: number, fallback: number, integer = true): number {
  if (value === undefined || value < min || value > max) return fallback;
  return integer ? Math.trunc(value) : value;
}

export function readBatchPolicy(env: NodeJS.ProcessEnv = process.env): BatchPolicy {
  const defaults = DEFAULT_BATCH_POLICY;
  return {
    ...defaults,
    sampleRate: within(number(env.BATCH_SAMPLE_RATE), 0.05, 0.1, defaults.sampleRate, false),
    maxDefects: within(number(env.BATCH_MAX_DEFECTS), 0, 25, defaults.maxDefects),
    maxSize: within(number(env.BATCH_MAX_SIZE), 1, defaults.maxSize, defaults.maxSize),
    minImageConsistency: within(number(env.BATCH_MIN_IMAGE_CONSISTENCY), 0, 100, defaults.minImageConsistency),
  };
}
