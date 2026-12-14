import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { ImageFiles } from '../images/files';

/**
 * Offline fixture mode (`BRICKFILL_FIXTURE=1 npm run dev`): the seeded image rows point at `images/<ean>/<id>/<file>` on a
 * Volume that does not exist, so each one is answered with the picture scripts/dev-fixtures/generate_images.py drew for it
 * (the same file for every rendition). The ids are the seed's: sha256(`<ean>/<file>`)[:32].
 */

interface FixtureCandidate {
  file: string;
}

/** The candidates of scripts/dev-fixtures/images.json (the seed reads the same file; nothing here imports server/dev). */
function readFixtureCandidates(
  file = resolve(process.cwd(), '../../scripts/dev-fixtures/images.json')
): FixtureCandidate[] {
  const spec = JSON.parse(readFileSync(file, 'utf8')) as { products: { candidates: FixtureCandidate[] }[] };
  return spec.products.flatMap((product) => product.candidates);
}

const LAYOUT =
  /^images\/(\d{8,14})\/([0-9a-f]{32})\/(?:original\.(?:jpg|png|webp)|(?:normalized|preview|thumb)\.(?:jpg|webp))$/;

export function fixtureImageFiles(directory: string, candidates: readonly FixtureCandidate[]): ImageFiles {
  const root = resolve(directory);
  return {
    async read(path) {
      const match = LAYOUT.exec(path);
      if (!match) return undefined;
      const [, ean, id] = match;
      const candidate = candidates.find(
        ({ file }) => createHash('sha256').update(`${ean}/${file}`).digest('hex').slice(0, 32) === id
      );
      if (!candidate) return undefined;
      const target = resolve(root, candidate.file);
      if (!target.startsWith(root + sep)) return undefined;
      try {
        return await readFile(target);
      } catch {
        return undefined;
      }
    },
  };
}

/** The folder `scripts/dev-fixtures/generate_images.py` draws into (its default, or BRICKFILL_FIXTURE_IMAGES_DIR). */
export function fixtureImagesDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env.BRICKFILL_FIXTURE_IMAGES_DIR?.trim() || join(tmpdir(), 'brickfill-fixture-images');
}

/** The reader the fixture-mode start hands to the image routes. */
export const fixtureImageFilesFromEnv = (env: NodeJS.ProcessEnv = process.env): ImageFiles =>
  fixtureImageFiles(fixtureImagesDirectory(env), readFixtureCandidates());
