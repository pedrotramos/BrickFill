import { describe, expect, it } from 'vitest';
import { gtinCheckDigitValid } from './gtin';

describe('gtinCheckDigitValid', () => {
  it('accepts real GTINs of every length', () => {
    expect(gtinCheckDigitValid('7891234567895')).toBe(true);
    expect(gtinCheckDigitValid('4006381333931')).toBe(true);
    expect(gtinCheckDigitValid('036000291452')).toBe(true);
    expect(gtinCheckDigitValid('96385074')).toBe(true);
    expect(gtinCheckDigitValid('10012345678902')).toBe(true);
  });

  it('refuses a wrong digit, a wrong length and anything that is not digits', () => {
    expect(gtinCheckDigitValid('7891234567890')).toBe(false);
    expect(gtinCheckDigitValid('789123456789')).toBe(false);
    expect(gtinCheckDigitValid('789 1234567895')).toBe(false);
    expect(gtinCheckDigitValid('')).toBe(false);
  });
});
