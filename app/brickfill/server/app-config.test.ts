import { describe, expect, it } from 'vitest';
import { readPublicConfig } from './app-config';

describe('readPublicConfig evidenceRoot', () => {
  it('exposes the absolute evidence Volume root, so the client can build absolute evidence paths', () => {
    expect(readPublicConfig({ DATABRICKS_VOLUME_EVIDENCE: '/Volumes/main/brickfill/evidence/' }).evidenceRoot).toBe(
      '/Volumes/main/brickfill/evidence'
    );
    expect(readPublicConfig({ DATABRICKS_VOLUME_EVIDENCE: 'main.brickfill.evidence' }).evidenceRoot).toBe(
      '/Volumes/main/brickfill/evidence'
    );
  });

  it('is null when unset or not a Volume', () => {
    expect(readPublicConfig({}).evidenceRoot).toBeNull();
    expect(readPublicConfig({ DATABRICKS_VOLUME_EVIDENCE: '/tmp/x' }).evidenceRoot).toBeNull();
  });
});
