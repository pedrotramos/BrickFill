import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FAILURE_CODES, failureInfo } from './failure-codes';

interface Entry {
  code: string;
  scope: string;
  retryable: boolean;
  retryCredits: number | null;
  action: string;
}

const registry = JSON.parse(
  readFileSync(path.resolve(__dirname, '../../../config/failure-codes.json'), 'utf8')
) as Entry[];

describe('failure codes', () => {
  it('match the registry the server exports (config/failure-codes.json), code for code', () => {
    expect(Object.keys(FAILURE_CODES).sort()).toEqual(registry.map((entry) => entry.code).sort());
    for (const entry of registry) {
      expect(FAILURE_CODES[entry.code], entry.code).toEqual({
        scope: entry.scope,
        retryable: entry.retryable,
        retryCredits: entry.retryCredits,
        action: entry.action,
      });
    }
  });

  it('treats a code the registry lacks as not retryable, with no action', () => {
    expect(failureInfo('NEVER_SEEN')).toEqual({
      scope: 'PRODUCT',
      retryable: false,
      retryCredits: 0,
      action: 'NONE',
      known: false,
    });
  });
});
