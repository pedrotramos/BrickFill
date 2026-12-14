import { describe, expect, it } from 'vitest';
import { isValidEmail, reviewer } from './identity';

const request = (headers: Record<string, string>) => ({
  header: (name: string) => headers[name.toLowerCase()],
});

describe('reviewer (identity header contract, F10)', () => {
  it('lower-cases and trims the e-mail, keeps the id', () => {
    expect(
      reviewer(request({ 'x-forwarded-email': '  Ana.Admin@Example.COM ', 'x-forwarded-user': ' 42 ' }), {})
    ).toEqual({
      email: 'ana.admin@example.com',
      id: '42',
    });
  });

  it.each([
    ['no @', 'nobody'],
    ['two @', 'a@b@c.com'],
    ['empty local part', '@example.com'],
    ['empty domain', 'ana@'],
    ['a space inside', 'ana smith@example.com'],
    ['a comma list', 'a@x.com,b@x.com'],
    ['a newline', 'a@x.com\nb'],
    ['a control character', 'a\u0000@x.com'],
    ['255 characters', `${'a'.repeat(243)}@example.com`],
  ])('refuses an e-mail with %s', (_name, email) => {
    expect(reviewer(request({ 'x-forwarded-email': email, 'x-forwarded-user': '1' }), {})).toBeUndefined();
  });

  it('accepts an e-mail of exactly 254 characters', () => {
    const email = `${'a'.repeat(242)}@example.com`;
    expect(email).toHaveLength(254);
    expect(reviewer(request({ 'x-forwarded-email': email, 'x-forwarded-user': '1' }), {})?.email).toBe(email);
  });

  it('still needs the user id header', () => {
    expect(reviewer(request({ 'x-forwarded-email': 'a@x.com' }), {})).toBeUndefined();
  });

  it('applies the same rules to the local development reviewer', () => {
    const env = { NODE_ENV: 'development', LOCAL_REVIEWER_EMAIL: ' Dev@Local.Test ' };
    expect(reviewer(request({}), env)).toEqual({ email: 'dev@local.test', id: 'local:dev@local.test' });
    expect(reviewer(request({}), { NODE_ENV: 'development', LOCAL_REVIEWER_EMAIL: 'not an email' })).toBeUndefined();
    expect(reviewer(request({}), { NODE_ENV: 'production', LOCAL_REVIEWER_EMAIL: 'dev@local.test' })).toBeUndefined();
  });

  it('exposes the syntax check', () => {
    expect(isValidEmail('a@b.co')).toBe(true);
    expect(isValidEmail('a@b@c')).toBe(false);
    expect(isValidEmail(undefined)).toBe(false);
  });
});
