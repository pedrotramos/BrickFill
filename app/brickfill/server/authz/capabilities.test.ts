import { describe, expect, it } from 'vitest';
import { CAPABILITIES, ROLES, capabilitiesFor, normalizeRoles } from './capabilities';

/** The table of design 4.2, row by row: capability -> roles that hold it. */
const TABLE: Record<string, string[]> = {
  'catalog.read': ['REVIEWER', 'REQUESTER', 'RULES_EDITOR', 'ADMIN'],
  'audit.read': ['REVIEWER', 'REQUESTER', 'RULES_EDITOR', 'ADMIN'],
  'runs.read': ['REVIEWER', 'REQUESTER', 'RULES_EDITOR', 'ADMIN'],
  'review.act': ['REVIEWER', 'ADMIN'],
  'review.decide': ['REVIEWER', 'ADMIN'],
  'review.batch': ['ADMIN'],
  'enrich.request': ['REQUESTER', 'ADMIN'],
  'rules.edit': ['RULES_EDITOR', 'ADMIN'],
  'team.manage': ['ADMIN'],
  'budget.manage': ['ADMIN'],
  'audit.export': ['ADMIN'],
  'enrich.cancel.any': ['ADMIN'],
};

describe('capabilitiesFor (design 4.2)', () => {
  it('lists the four roles and exactly the twelve capabilities of the table', () => {
    expect([...ROLES]).toEqual(['REVIEWER', 'REQUESTER', 'RULES_EDITOR', 'ADMIN']);
    expect([...CAPABILITIES].sort()).toEqual(Object.keys(TABLE).sort());
  });

  it.each(Object.entries(TABLE))('%s is held by %j and nobody else', (capability, holders) => {
    for (const role of ROLES) {
      expect(capabilitiesFor([role]).includes(capability as never), `${role} ${capability}`).toBe(
        holders.includes(role)
      );
    }
  });

  it('gives review.batch to a reviewer only when batch.enabled', () => {
    expect(capabilitiesFor(['REVIEWER'])).not.toContain('review.batch');
    expect(capabilitiesFor(['REVIEWER'], { batchEnabled: true })).toContain('review.batch');
    expect(capabilitiesFor(['REQUESTER'], { batchEnabled: true })).not.toContain('review.batch');
    expect(capabilitiesFor(['ADMIN'])).toContain('review.batch');
  });

  it('unions several roles, ignores unknown ones and gives nothing to nobody', () => {
    const both = capabilitiesFor(['REVIEWER', 'REQUESTER']);
    expect(both).toEqual(expect.arrayContaining(['review.act', 'enrich.request']));
    expect(both).not.toContain('rules.edit');
    expect(capabilitiesFor(['SUPERUSER', 'admin', ''])).toEqual([]);
    expect(capabilitiesFor([])).toEqual([]);
  });

  it('normalizes a role list: known roles only, no duplicates, canonical order', () => {
    expect(normalizeRoles(['ADMIN', 'REVIEWER', 'ADMIN', 'ROOT', 7, null])).toEqual(['REVIEWER', 'ADMIN']);
    expect(normalizeRoles('ADMIN')).toEqual([]);
    expect(normalizeRoles(undefined)).toEqual([]);
  });
});
