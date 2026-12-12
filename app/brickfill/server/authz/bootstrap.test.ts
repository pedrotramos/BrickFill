import { describe, expect, it } from 'vitest';
import { bootstrapMembers, readAppAdmins, readTimezone } from '../app-config';

describe('bootstrap members (design 4.2)', () => {
  it('reads APP_ADMINS like the other lists: comma-separated, trimmed, lower-cased, "none" = empty', () => {
    expect([...readAppAdmins({ APP_ADMINS: ' Ana@X.com, bob@x.com ,,' })]).toEqual(['ana@x.com', 'bob@x.com']);
    expect([...readAppAdmins({ APP_ADMINS: 'none' })]).toEqual([]);
    expect([...readAppAdmins({})]).toEqual([]);
  });

  it('maps SETTINGS_EDITORS and AGENT_INSTRUCTIONS_EDITORS to RULES_EDITOR and APP_ADMINS to ADMIN', () => {
    const members = bootstrapMembers({
      SETTINGS_EDITORS: 'a@x.com, B@x.com',
      AGENT_INSTRUCTIONS_EDITORS: 'b@x.com,c@x.com',
      APP_ADMINS: 'root@x.com',
    });
    expect(members).toEqual([
      { email: 'a@x.com', roles: ['RULES_EDITOR'] },
      { email: 'b@x.com', roles: ['RULES_EDITOR'] },
      { email: 'c@x.com', roles: ['RULES_EDITOR'] },
      { email: 'root@x.com', roles: ['ADMIN'] },
    ]);
  });

  it('gives one row to a person on several lists, with every role', () => {
    expect(bootstrapMembers({ SETTINGS_EDITORS: 'a@x.com', APP_ADMINS: 'A@x.com' })).toEqual([
      { email: 'a@x.com', roles: ['RULES_EDITOR', 'ADMIN'] },
    ]);
  });

  it('is empty when nothing is configured, and drops entries that are not e-mails', () => {
    expect(bootstrapMembers({})).toEqual([]);
    expect(
      bootstrapMembers({ SETTINGS_EDITORS: 'none', AGENT_INSTRUCTIONS_EDITORS: 'none', APP_ADMINS: 'none' })
    ).toEqual([]);
    expect(bootstrapMembers({ APP_ADMINS: 'ok@x.com, not-an-email, a@b@c' })).toEqual([
      { email: 'ok@x.com', roles: ['ADMIN'] },
    ]);
  });
});

describe('workspace time zone (the "today" of the daily limit)', () => {
  it('is TIMEZONE_ID when it is a real IANA zone, else UTC', () => {
    expect(readTimezone({ TIMEZONE_ID: 'America/Sao_Paulo' })).toBe('America/Sao_Paulo');
    expect(readTimezone({ TIMEZONE_ID: 'Mars/Olympus' })).toBe('UTC');
    expect(readTimezone({ TIMEZONE_ID: "x'; DROP TABLE y;--" })).toBe('UTC');
    expect(readTimezone({ TIMEZONE_ID: 'none' })).toBe('UTC');
    expect(readTimezone({})).toBe('UTC');
  });
});
