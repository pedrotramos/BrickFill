import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSafeUrl, safeUrl } from './safe-url';

/**
 * QA-3 regressions for the client side of SEC-1 F11: a URL that came from data (evidence sources, image sources, run
 * links) is rendered as a link only when `safeUrl` passes it, so `javascript:` never reaches an `href`.
 */

describe('safeUrl (SEC-1 F11) refuses every script, non-https and credentialed address', () => {
  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    '  javascript:alert(1)',
    'javascript://example.com/%0Aalert(1)',
    'java\nscript:alert(1)',
    'java\tscript:alert(1)',
    '\u0001javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    'vbscript:msgbox(1)',
    'blob:https://example.com/1',
    'file:///etc/passwd',
    'http://example.com/a.png',
    'HTTP://example.com',
    'ftp://example.com/x',
    '//evil.example/x',
    '/relative/path',
    'example.com/a',
    'https://user@example.com/',
    'https://user:pw@example.com/',
    'https://:pw@example.com/',
    'https://example.com@evil.example/@x',
    'https://',
    '',
    '   ',
  ])('refuses %j', (value) => {
    // `https://example.com@evil.example/@x` has credentials "example.com" in its authority: refused as a credential URL
    expect(safeUrl(value), JSON.stringify(value)).toBeNull();
    expect(isSafeUrl(value)).toBe(false);
  });

  it('refuses a value that is not text', () => {
    for (const value of [null, undefined, 42, {}, ['https://example.com'], () => 'https://example.com']) {
      expect(safeUrl(value as never)).toBeNull();
    }
  });

  it('returns the canonical form of a good https URL, so what is rendered is what was checked', () => {
    expect(safeUrl('HTTPS://Example.COM:443/a b?x=1#y')).toBe('https://example.com/a%20b?x=1#y');
    expect(safeUrl(' https://example.com/p ')).toBe('https://example.com/p');
  });
});

// --- every link built from data goes through safeUrl --------------------------------------------------------------

const SRC = join(__dirname, '..');
function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}
const files = sources(SRC).map((path) => ({ path: relative(SRC, path), text: readFileSync(path, 'utf8') }));

/**
 * Files that put a variable in an `href`, with why each is safe without its own safeUrl: the value is built from our own
 * data in another module that does call safeUrl, or is not an address a page can script.
 */
const LINK_FILES: Record<string, string> = {
  'components/EnrichmentBanner.tsx': 'safeUrl on the run URL',
  'components/EnrichProductButton.tsx': 'safeUrl on the run URL',
  'components/evidence/EvidencePanel.tsx': 'safeUrl on every source and reference',
  'components/evidence/SourceLadder.tsx': 'step.href comes from lib/evidence.ts, which calls safeUrl',
  'components/evidence/CropViewer.tsx': 'a same-origin /api/files path built by evidenceFileUrl',
  'components/images/ImageSourceEvidence.tsx': 'safeUrl on page, file and capture',
  'components/images/FailedImages.tsx': 'safeUrl on the source',
  'components/runs/RunReceipt.tsx': 'safeUrl on the job link',
  'components/audit/ExportButton.tsx': 'an object URL made from the export response',
};

describe('every external link of the client goes through safeUrl (SEC-1 F11)', () => {
  const linking = files.filter((file) => /\bhref=\{|\.href\s*=[^=]/.test(file.text));

  it('knows every file that renders a data-bound link, so a new one is reviewed here', () => {
    expect(linking.map((file) => file.path).sort()).toEqual(Object.keys(LINK_FILES).sort());
  });

  it('calls safeUrl in each of them unless it is one of the vetted same-origin cases', () => {
    const vetted = new Set([
      'components/evidence/SourceLadder.tsx',
      'components/evidence/CropViewer.tsx',
      'components/audit/ExportButton.tsx',
    ]);
    for (const file of linking.filter((item) => !vetted.has(item.path))) {
      expect(file.text, file.path).toMatch(/\bsafeUrl\(/);
    }
  });

  it('builds the link of the source ladder with safeUrl in lib/evidence', () => {
    expect(files.find((file) => file.path === 'lib/evidence.ts')!.text).toMatch(/href: safeUrl\(source\.url\)/);
  });

  it('never injects markup or opens a URL from data: no innerHTML, no document.write, no eval, no window.open', () => {
    for (const file of files) {
      const code = file.text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''); // comments may talk about them
      expect(code, file.path).not.toMatch(
        /dangerouslySetInnerHTML|\.innerHTML\s*=|document\.write\(|\beval\(|new Function\(|window\.open\(/
      );
    }
  });

  it('opens every external link without leaking the opener or the referrer', () => {
    for (const file of linking.filter((item) => item.path.startsWith('components/evidence/EvidencePanel'))) {
      for (const tag of file.text.match(/<a\b[^>]*target="_blank"[^>]*>/g) ?? []) {
        expect(tag, file.path).toMatch(/rel="noreferrer"/);
      }
    }
  });
});
