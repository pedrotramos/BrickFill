import { describe, expect, it } from 'vitest';
import { MeSchema, canCancelRun, canEnrich, canRetry } from './capabilities';

const me = (capabilities: string[], email = 'rui@example.com') => ({ email, capabilities });

describe('MeSchema', () => {
  it('reads what GET /api/me answers and ignores the rest', () => {
    const parsed = MeSchema.parse({ email: 'a@b.c', roles: ['ADMIN'], capabilities: ['enrich.request'], limits: {} });
    expect(parsed).toEqual({ email: 'a@b.c', capabilities: ['enrich.request'] });
  });

  it('keeps no capability when the answer has none, so nothing is offered', () => {
    expect(MeSchema.parse({ email: 'a@b.c' }).capabilities).toEqual([]);
    expect(MeSchema.parse({ email: 'a@b.c', capabilities: 'enrich.request' }).capabilities).toEqual([]);
  });
});

describe('who may enrich', () => {
  it('needs enrich.request: a reviewer or a rules editor does not have it, a requester does', () => {
    expect(canEnrich(me(['catalog.read', 'review.decide']))).toBe(false);
    expect(canEnrich(me(['catalog.read', 'rules.edit']))).toBe(false);
    expect(canEnrich(me(['catalog.read', 'enrich.request']))).toBe(true);
  });

  it('offers nothing while it is not known who the person is', () => {
    expect(canEnrich(null)).toBe(false);
    expect(canRetry(null)).toBe(false);
    expect(canCancelRun(null, 'x@y.z')).toBe(false);
  });

  it('retry is the same capability as enriching: it spends credits', () => {
    expect(canRetry(me(['enrich.request']))).toBe(true);
    expect(canRetry(me(['runs.read']))).toBe(false);
  });
});

describe('who may cancel a run', () => {
  it('the person who asked for it, with enrich.request', () => {
    expect(canCancelRun(me(['enrich.request']), 'RUI@example.com')).toBe(true);
    expect(canCancelRun(me(['enrich.request']), 'other@example.com')).toBe(false);
  });

  it('anybody with enrich.cancel.any', () => {
    expect(canCancelRun(me(['enrich.request', 'enrich.cancel.any']), 'other@example.com')).toBe(true);
  });

  it('not somebody who cannot enrich, even on their own run', () => {
    expect(canCancelRun(me(['runs.read']), 'rui@example.com')).toBe(false);
  });
});
