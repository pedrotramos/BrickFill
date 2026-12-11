import { describe, expect, it } from 'vitest';
import { DEFAULT_APP_CONFIG, parseAppConfig } from './app-config';

describe('parseAppConfig evidenceRoot', () => {
  it('is unknown (undefined) until /api/config has loaded', () => {
    expect(DEFAULT_APP_CONFIG.evidenceRoot).toBeUndefined();
  });

  it('keeps an absolute Volume root', () => {
    expect(parseAppConfig({ evidenceRoot: '/Volumes/main/brickfill/evidence' }).evidenceRoot).toBe(
      '/Volumes/main/brickfill/evidence'
    );
  });

  it('is null when the server has none or sends something else', () => {
    for (const value of [
      undefined,
      null,
      '',
      'main.brickfill.evidence',
      '/Volumes/a/b',
      '/Volumes/a/b/c/d',
      '/tmp/a/b/c',
      7,
    ]) {
      expect(parseAppConfig({ evidenceRoot: value }).evidenceRoot, String(value)).toBeNull();
    }
    expect(parseAppConfig(null).evidenceRoot).toBeNull();
  });
});
