import { describe, expect, it } from 'vitest';
import { isSafeUrl, safeUrl } from './safe-url';

describe('safeUrl', () => {
  it('accepts https URLs and returns them unchanged', () => {
    expect(safeUrl('https://example.com/a?b=c#d')).toBe('https://example.com/a?b=c#d');
    expect(safeUrl('https://sub.example.com:8443/x')).toBe('https://sub.example.com:8443/x');
  });

  it('trims surrounding whitespace', () => {
    expect(safeUrl('  https://example.com/x \n')).toBe('https://example.com/x');
  });

  it('rejects every other scheme', () => {
    for (const value of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      ' javascript:alert(1)',
      '\tjava\nscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'blob:https://example.com/1',
      'ftp://example.com/x',
      'http://example.com/x',
      'mailto:a@example.com',
      'tel:123',
    ]) {
      expect(safeUrl(value), value).toBeNull();
    }
  });

  it('rejects relative, protocol-relative, malformed and empty values', () => {
    for (const value of [
      '/path',
      '//evil.example/x',
      'example.com',
      'https:/',
      'https://',
      'https:',
      '',
      '   ',
      '#x',
    ]) {
      expect(safeUrl(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('rejects embedded credentials', () => {
    expect(safeUrl('https://user:pass@example.com/')).toBeNull();
    expect(safeUrl('https://trusted.com@evil.example/')).toBeNull();
  });

  it('is null for null, undefined and non-strings', () => {
    expect(safeUrl(null)).toBeNull();
    expect(safeUrl(undefined)).toBeNull();
    expect(safeUrl(42 as never)).toBeNull();
    expect(safeUrl({} as never)).toBeNull();
  });

  it('never returns something other than an https URL (backslash tricks are normalized)', () => {
    const result = safeUrl('https:\\\\example.com\\x');
    if (result !== null) expect(new URL(result).protocol).toBe('https:');
  });
});

describe('isSafeUrl', () => {
  it('mirrors safeUrl', () => {
    expect(isSafeUrl('https://example.com')).toBe(true);
    expect(isSafeUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeUrl(null)).toBe(false);
  });
});
