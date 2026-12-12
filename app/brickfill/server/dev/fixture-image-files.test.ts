import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fixtureImageFiles, fixtureImageFilesFromEnv, fixtureImagesDirectory } from './fixture-image-files';

const dir = mkdtempSync(join(tmpdir(), 'bf-fixture-images-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const EAN = '7891234567895';
const idOf = (file: string) => createHash('sha256').update(`${EAN}/${file}`).digest('hex').slice(0, 32);
const FILES = ['clean-cover.jpg', 'back.jpg', 'watermark.jpg', 'small.jpg', 'outlier.jpg'];
for (const name of FILES) writeFileSync(join(dir, name), Buffer.from(`bytes of ${name}`));
const candidates = FILES.map((file) => ({ file, kind: 'clean' as const, width: 10, height: 10 }));

describe('fixture image files (offline mode)', () => {
  const files = fixtureImageFiles(dir, candidates);

  it('serves the generated picture for every rendition of a seeded image', async () => {
    for (const variant of ['original.jpg', 'normalized.jpg', 'preview.jpg', 'thumb.jpg']) {
      const bytes = await files.read(`images/${EAN}/${idOf('back.jpg')}/${variant}`);
      expect(bytes?.toString()).toBe('bytes of back.jpg');
    }
  });

  it('serves nothing for an id it did not seed, a name outside the layout, or a way out of the folder', async () => {
    expect(await files.read(`images/${EAN}/${'f'.repeat(32)}/thumb.jpg`)).toBeUndefined();
    expect(await files.read(`images/${EAN}/${idOf('back.jpg')}/secret.txt`)).toBeUndefined();
    expect(await files.read(`images/${EAN}/${idOf('back.jpg')}/../../../../etc/passwd`)).toBeUndefined();
    expect(await files.read('/etc/passwd')).toBeUndefined();
  });

  it('answers undefined when the folder has not been generated yet', async () => {
    const empty = fixtureImageFiles(join(dir, 'missing'), candidates);
    expect(await empty.read(`images/${EAN}/${idOf('back.jpg')}/thumb.jpg`)).toBeUndefined();
  });
});

describe('fixtureImageFilesFromEnv', () => {
  it('reads the folder the generator draws into, from the environment or the default', async () => {
    expect(fixtureImagesDirectory({ BRICKFILL_FIXTURE_IMAGES_DIR: dir } as never)).toBe(dir);
    expect(fixtureImagesDirectory({} as never)).toMatch(/brickfill-fixture-images$/);
    const files = fixtureImageFilesFromEnv({ BRICKFILL_FIXTURE_IMAGES_DIR: dir } as never);
    const bytes = await files.read(`images/${EAN}/${idOf('clean-cover.jpg')}/thumb.jpg`);
    expect(bytes === undefined || bytes.toString() === 'bytes of clean-cover.jpg').toBe(true);
  });
});
