import type { FilePolicy } from '@databricks/appkit';
import { describe, expect, it } from 'vitest';
import { createEvidenceReadPolicy, resolveEvidenceVolumePath } from './evidence-policy';

const root = '/Volumes/main/brickfill/evidence';
const manualRoot = '/Volumes/main/brickfill/manual';
const run = '0b8f5d3e-7c1a-4f0e-9a52-1d2c3b4a5e6f';
const capture = '9a1f2e3d-4c5b-4a69-8788-99aabbccddee';
const user = { id: 'u', isServicePrincipal: false } as Parameters<FilePolicy>[2];
const allows = (policy: FilePolicy, action: string, path: string, volume = 'evidence') =>
  policy(action as never, { volume, path } as never, user) as boolean;

describe('evidence read policy', () => {
  const policy = createEvidenceReadPolicy(root);

  it('allows reading the layout the job writes', () => {
    for (const rel of [
      `${run}/pilot.json`,
      `${run}/${capture}/source.json`,
      `${run}/${capture}/coordinates.json`,
      `${run}/${capture}/source.pdf`,
      `${run}/${capture}/page.png`,
      `${run}/${capture}/page-3.png`,
      `${run}/${capture}/page-3.json`,
      `${run}/${capture}/focus-0.jpg`,
      `${run}/${capture}/focus-0.json`,
      `${run}/${capture}/crops/${capture}.png`,
    ]) {
      for (const action of ['read', 'download', 'raw', 'exists', 'metadata']) {
        expect(allows(policy, action, `${root}/${rel}`), `${action} ${rel}`).toBe(true);
      }
    }
  });

  it('denies listing and previewing, and every write', () => {
    const path = `${root}/${run}/${capture}/page.png`;
    for (const action of ['list', 'preview', 'upload', 'delete', 'createDirectory', 'bogus']) {
      expect(allows(policy, action, path), action).toBe(false);
    }
    expect(allows(policy, 'list', root)).toBe(false);
    expect(allows(policy, 'list', `${root}/${run}`)).toBe(false);
  });

  it('denies the root itself and anything outside the known layout', () => {
    for (const path of [
      root,
      `${root}/`,
      `${root}/${run}`,
      `${root}/${run}/${capture}`,
      `${root}/${run}/${capture}/secret.txt`,
      `${root}/${run}/${capture}/page.svg`,
      `${root}/${run}/${capture}/nested/page.png`,
      `${root}/${run}/${capture}/crops/not-a-uuid.png`,
      `${root}/not-a-uuid/pilot.json`,
      `${root}/${run}/other.json`,
      `${root}/.hidden`,
    ]) {
      expect(allows(policy, 'read', path), path).toBe(false);
    }
  });

  it('denies relative paths', () => {
    for (const path of [`${run}/pilot.json`, `./${run}/pilot.json`, `${run}/${capture}/page.png`, '']) {
      expect(allows(policy, 'read', path), path).toBe(false);
    }
  });

  it('denies non-canonical paths: dot segments, encodings, NUL, backslash, double slash, trailing slash', () => {
    const good = `${run}/${capture}/page.png`;
    for (const path of [
      `${root}/${run}/../${run}/${capture}/page.png`,
      `${root}/${run}/./${capture}/page.png`,
      `${root}/${run}/${capture}/../${capture}/page.png`,
      `${root}/../evidence/${good}`,
      `${root}/%2e%2e/${good}`,
      `${root}/%2E%2E/${good}`,
      `${root}/${run}/%2e%2e/${capture}/page.png`,
      `${root}/${run}/${capture}/page%2epng`,
      `${root}/${run}%2f${capture}/page.png`,
      `${root}/${good}\0`,
      `${root}/${run}/${capture}/page.png\0.json`,
      `${root}/${run}\\${capture}/page.png`,
      `${root}\\${good}`,
      `${root}//${good}`,
      `${root}/${run}//${capture}/page.png`,
      `${root}/${good}/`,
      `${root}x/${good}`,
      `/Volumes/main/brickfill/other/${good}`,
      `/Volumes/main/brickfill/evidence/../manual/manual/1234567890123/color/${'a'.repeat(64)}.png`,
    ]) {
      expect(allows(policy, 'read', path), JSON.stringify(path)).toBe(false);
    }
  });

  it('denies every read of another volume', () => {
    expect(allows(policy, 'read', `${root}/${run}/pilot.json`, 'manual_evidence')).toBe(false);
    expect(allows(policy, 'read', `${root}/${run}/pilot.json`, 'files')).toBe(false);
  });

  it('denies everything when the root is not configured or malformed', () => {
    for (const bad of [undefined, '', 'evidence', '/Volumes/a/b', '/tmp/x/y/z']) {
      expect(allows(createEvidenceReadPolicy(bad), 'read', `${root}/${run}/pilot.json`), String(bad)).toBe(false);
    }
  });

  it('tolerates a trailing slash on the configured root', () => {
    expect(allows(createEvidenceReadPolicy(`${root}/`), 'read', `${root}/${run}/pilot.json`)).toBe(true);
  });
});

describe('manual evidence read policy', () => {
  const policy = createEvidenceReadPolicy(manualRoot, 'manual_evidence');
  const digest = 'a'.repeat(64);

  it('allows a content-addressed screenshot and nothing else', () => {
    for (const rel of [
      `manual/1234567890123/color/${digest}.png`,
      `manual/12345678/net_weight-1/${digest}.jpg`,
      `manual/1234567890123/~${digest}/${digest}.webp`,
    ]) {
      expect(allows(policy, 'read', `${manualRoot}/${rel}`, 'manual_evidence'), rel).toBe(true);
    }
    for (const rel of [
      `manual/1234567890123/color/${digest}.svg`,
      `manual/1234567890123/color/${digest}.png/..`,
      `manual/1234567890123/color/other.png`,
      `manual/1234567890123/../color/${digest}.png`,
      `manual/1234567890123`,
      `${run}/pilot.json`,
    ]) {
      expect(allows(policy, 'read', `${manualRoot}/${rel}`, 'manual_evidence'), rel).toBe(false);
    }
    expect(allows(policy, 'list', `${manualRoot}/manual/1234567890123`, 'manual_evidence')).toBe(false);
    expect(allows(policy, 'preview', `${manualRoot}/manual/1234567890123/color/${digest}.png`, 'manual_evidence')).toBe(
      false
    );
  });
});

describe('resolveEvidenceVolumePath', () => {
  it('still resolves a catalog.schema.volume name and an absolute root', () => {
    expect(resolveEvidenceVolumePath('main.brickfill.evidence')).toBe(root);
    expect(resolveEvidenceVolumePath(`${root}/`)).toBe(root);
    expect(resolveEvidenceVolumePath('nonsense')).toBeUndefined();
  });
});

describe('evidence read policy: product images (IMG-5)', () => {
  const policy = createEvidenceReadPolicy(root);
  const ean = '7891234567895';
  const id = 'a'.repeat(32);
  const server = { id: 'sp', isServicePrincipal: true } as Parameters<FilePolicy>[2];
  const serverAllows = (action: string, path: string) =>
    policy(action as never, { volume: 'evidence', path } as never, server) as boolean;

  it('lets only the server itself read what the images job wrote, one file at a time', () => {
    for (const name of [
      'original.jpg',
      'original.png',
      'original.webp',
      'normalized.jpg',
      'normalized.webp',
      'preview.jpg',
      'thumb.jpg',
    ]) {
      expect(serverAllows('read', `${root}/images/${ean}/${id}/${name}`), name).toBe(true);
      expect(serverAllows('download', `${root}/images/${ean}/${id}/${name}`), name).toBe(true);
    }
  });

  it('never opens the images to the generic file routes (a person asking through /api/files)', () => {
    for (const action of ['read', 'download', 'raw', 'exists', 'metadata']) {
      expect(allows(policy, action, `${root}/images/${ean}/${id}/thumb.jpg`), action).toBe(false);
    }
  });

  it('denies listing, writes and anything outside the layout, even for the server', () => {
    for (const action of ['list', 'preview', 'upload', 'delete', 'createDirectory']) {
      expect(serverAllows(action, `${root}/images/${ean}/${id}/thumb.jpg`), action).toBe(false);
    }
    for (const rest of [
      `images/${ean}/${id}/thumb.svg`,
      `images/${ean}/${id}/secret.txt`,
      `images/${ean}/short/thumb.jpg`,
      `images/abc/${id}/thumb.jpg`,
      `images/${ean}/${id}/../${id}/thumb.jpg`,
      `images/${ean}/${id}/thumb.jpg/`,
      `images//${ean}/${id}/thumb.jpg`,
      `images/${ean}/${'A'.repeat(32)}/thumb.jpg`,
      `images/${ean}/${id}`,
      `images`,
    ]) {
      expect(serverAllows('read', `${root}/${rest}`), rest).toBe(false);
    }
  });
});
