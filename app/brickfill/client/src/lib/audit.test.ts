import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AUDIT_VIEW,
  activeAuditFilters,
  auditApiQuery,
  auditExportPath,
  describeEvent,
  eventDetails,
  isEventId,
  isStateField,
  personLabel,
  stateLabelKeys,
  stateWords,
  parseAuditPage,
  parseAuditSearch,
  serializeAuditView,
  type AuditEvent,
} from './audit';

const event = (over: Partial<AuditEvent> = {}): AuditEvent => ({
  id: 'a:12',
  at: '2026-12-11T09:30:00.000000Z',
  actor: { type: 'PERSON', name: 'ana.admin@fixture.example' },
  action: 'REVIEW_UPDATED',
  object: { kind: 'PRODUCT', id: '7891234567895', label: null },
  productEan: '7891234567895',
  before: null,
  after: null,
  reason: null,
  reasonCode: null,
  runId: null,
  ruleId: null,
  sampleIds: null,
  requestId: null,
  source: 'audit',
  ...over,
});

describe('the audit view in the URL', () => {
  it('reads an empty URL as the default view', () => {
    expect(parseAuditSearch(new URLSearchParams(''))).toEqual(DEFAULT_AUDIT_VIEW);
    expect(DEFAULT_AUDIT_VIEW).toEqual({ actor: 'ALL', q: '', from: '', to: '', action: '' });
  });

  it('round-trips every filter and leaves defaults out of the URL', () => {
    const view = {
      actor: 'AI',
      q: 'JBL Tune',
      from: '2026-12-01',
      to: '2026-12-11',
      action: 'REVIEW_UPDATED',
    } as const;
    const text = serializeAuditView(view);
    expect(parseAuditSearch(new URLSearchParams(text))).toEqual(view);
    expect(serializeAuditView(DEFAULT_AUDIT_VIEW)).toBe('');
  });

  it('ignores hostile or malformed values instead of failing', () => {
    const view = parseAuditSearch(
      new URLSearchParams({
        actor: 'ROOT',
        from: '2026-13-45',
        to: 'yesterday',
        action: 'drop table',
        q: ` ${'x'.repeat(500)} `,
      })
    );
    expect(view.actor).toBe('ALL');
    expect(view.from).toBe('');
    expect(view.to).toBe('');
    expect(view.action).toBe('');
    expect(view.q).toHaveLength(200);
  });

  it('counts the filters in use (the chip is not a filter)', () => {
    expect(activeAuditFilters(DEFAULT_AUDIT_VIEW)).toBe(0);
    expect(activeAuditFilters({ ...DEFAULT_AUDIT_VIEW, actor: 'PERSON', q: 'x', from: '2026-12-01' })).toBe(2);
  });
});

describe('the API query', () => {
  it('sends only what is set, with the cursor last', () => {
    expect(auditApiQuery(DEFAULT_AUDIT_VIEW)).toBe('');
    const query = new URLSearchParams(auditApiQuery({ ...DEFAULT_AUDIT_VIEW, actor: 'SYSTEM', q: 'a:1' }, 'abc_-'));
    expect(query.get('actorType')).toBe('SYSTEM');
    expect(query.get('q')).toBe('a:1');
    expect(query.get('cursor')).toBe('abc_-');
    expect(query.has('from')).toBe(false);
  });

  it('turns the inclusive last day of the range into the exclusive bound the server takes', () => {
    const to = (day: string) => new URLSearchParams(auditApiQuery({ ...DEFAULT_AUDIT_VIEW, to: day })).get('to');
    expect(to('2026-12-11')).toBe('2026-12-12');
    expect(to('2026-12-31')).toBe('2027-01-01');
    expect(to('2028-02-28')).toBe('2028-02-29');
  });

  it('builds the export path from the same filters, without the cursor', () => {
    const path = auditExportPath({ ...DEFAULT_AUDIT_VIEW, actor: 'PERSON' }, 'csv');
    expect(path.startsWith('/api/audit/export?')).toBe(true);
    const query = new URLSearchParams(path.split('?')[1]);
    expect(query.get('format')).toBe('csv');
    expect(query.get('actorType')).toBe('PERSON');
    expect(query.has('cursor')).toBe(false);
  });

  it('recognises an event id', () => {
    for (const id of ['a:12', 's:7', 'r:3:end', 'j:99']) expect(isEventId(id)).toBe(true);
    for (const text of ['', 'x:1', 'a:', 'JBL Tune', 'a:1 b']) expect(isEventId(text)).toBe(false);
  });
});

describe('parsing a page', () => {
  it('keeps well-formed events and the cursor', () => {
    const page = parseAuditPage({ events: [event()], nextCursor: 'next' });
    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.actor.type).toBe('PERSON');
    expect(page.nextCursor).toBe('next');
  });

  it('drops an event without an id and survives a body of the wrong shape', () => {
    expect(
      parseAuditPage({ events: [{ at: 'x' }, event({ id: 'a:2' })], nextCursor: null }).events.map((e) => e.id)
    ).toEqual(['a:2']);
    expect(parseAuditPage(null)).toEqual({ events: [], nextCursor: null });
    expect(parseAuditPage({ events: 'no' })).toEqual({ events: [], nextCursor: null });
  });

  it('reads an unknown actor type as the system, never as a person', () => {
    const page = parseAuditPage({ events: [{ ...event(), actor: { type: 'ALIEN', name: 'x' } }] });
    expect(page.events[0]?.actor.type).toBe('SYSTEM');
  });
});

describe('the sentence of an event', () => {
  it('names the actor and the product', () => {
    const sentence = describeEvent(
      event({
        action: 'ATTRIBUTE_CHECKED',
        object: { kind: 'PRODUCT', id: '7891234567895', label: 'attribute.color' },
        after: 'ACCEPTED',
      })
    );
    expect(sentence.key).toBe('audit:event.ATTRIBUTE_CHECKED');
    expect(sentence.params).toMatchObject({
      actor: 'ana.admin@fixture.example',
      product: '7891234567895',
      attribute: 'color',
      state: 'ACCEPTED',
    });
  });

  it('names the setting of a rule change from its field', () => {
    const sentence = describeEvent(
      event({ action: 'SETTING_CHANGED', object: { kind: 'SETTING', id: 'global:1', label: 'content_language' } })
    );
    expect(sentence.key).toBe('audit:event.SETTING_CHANGED');
    expect(sentence.params.field).toBe('Content language');
  });

  it('uses a generic sentence, with a readable action, for an action it does not know', () => {
    const sentence = describeEvent(event({ action: 'SHELF_REARRANGED' }));
    expect(sentence.key).toBe('audit:event.UNKNOWN');
    expect(sentence.params.action).toBe('Shelf rearranged');
  });

  it('groups the end-of-request events of the job under one sentence', () => {
    const sentence = describeEvent(
      event({ action: 'ENRICHMENT_FAILED', actor: { type: 'SYSTEM', name: 'enrichment-job' } })
    );
    expect(sentence.key).toBe('audit:event.ENRICHMENT_END');
    expect(sentence.params.state).toBe('FAILED');
  });
});

describe('the details of an event', () => {
  it('lists one change per field that moved, and skips the ones that did not', () => {
    const details = eventDetails(
      event({
        action: 'TEAM_LIMITS_CHANGED',
        before: { alertPercent: 80, monthlyCreditBudget: 40000 },
        after: { alertPercent: 90, monthlyCreditBudget: 40000 },
      })
    );
    expect(details.changes).toEqual([{ kind: 'field', field: 'alertPercent', before: 80, after: 90 }]);
  });

  it('shows a scalar change under the name of the field', () => {
    const details = eventDetails(
      event({
        action: 'ATTRIBUTE_CHECKED',
        object: { kind: 'PRODUCT', id: '1', label: 'attribute.color' },
        before: null,
        after: 'ACCEPTED',
        reason: 'Matches the box',
      })
    );
    expect(details.changes).toEqual([{ kind: 'field', field: 'attribute.color', before: null, after: 'ACCEPTED' }]);
    expect(details.reason).toBe('Matches the box');
  });

  it('reads an image order change as before and after lists of photos, keeping only same-origin thumbnails', () => {
    const details = eventDetails(
      event({
        action: 'IMAGE_ORDER_CHANGED',
        before: { ids: ['i1', 'i2', 'i3'] },
        after: {
          ids: [
            'i3',
            { id: 'i1', thumbUrl: '/api/images/i1/thumb' },
            { id: 'i2', thumbUrl: 'https://evil.example/x.png' },
          ],
        },
      })
    );
    expect(details.changes).toHaveLength(1);
    const change = details.changes[0]!;
    expect(change.kind).toBe('images');
    if (change.kind !== 'images') return;
    expect(change.before.map((image) => image.id)).toEqual(['i1', 'i2', 'i3']);
    expect(change.after.map((image) => image.id)).toEqual(['i3', 'i1', 'i2']);
    expect(change.after.map((image) => image.thumbUrl)).toEqual([null, '/api/images/i1/thumb', null]);
  });

  it('carries the rule and the sample of a batch decision, and the run', () => {
    const details = eventDetails(
      event({ action: 'BATCH_APPROVED', ruleId: 'rule-7', sampleIds: ['789', '790'], runId: 'run-1' })
    );
    expect(details.ruleId).toBe('rule-7');
    expect(details.sampleIds).toEqual(['789', '790']);
    expect(details.runId).toBe('run-1');
  });

  it('reads a JSON document that the log carries as text (the view turns text columns into JSON strings)', () => {
    const details = eventDetails(
      event({
        action: 'TEAM_LIMITS_CHANGED',
        before: '{"alertPercent":80,"defaultRoles":["REVIEWER"]}',
        after: '{"alertPercent":90,"defaultRoles":["REVIEWER","REQUESTER"]}',
      })
    );
    expect(details.changes.map((change) => (change.kind === 'field' ? change.field : change.kind))).toEqual([
      'alertPercent',
      'defaultRoles',
    ]);
    const images = eventDetails(event({ action: 'IMAGE_ORDER_CHANGED', before: '["i1","i2"]', after: '["i2","i1"]' }))
      .changes[0];
    expect(images?.kind).toBe('images');
  });

  it('keeps text that only looks like JSON as text', () => {
    const details = eventDetails(event({ action: 'REVIEW_UPDATED', before: '{not json', after: 'APPROVED' }));
    expect(details.changes).toEqual([
      { kind: 'field', field: 'REVIEW_UPDATED', before: '{not json', after: 'APPROVED' },
    ]);
  });

  it('has no changes for an event with nothing before or after', () => {
    expect(eventDetails(event()).changes).toEqual([]);
  });
});

describe('who is shown', () => {
  it('shows the part of an e-mail before the @, and anything else as it is', () => {
    expect(personLabel('marina.alves@fixture.example')).toBe('marina.alves');
    expect(personLabel('Marina.Alves@Fixture.Example')).toBe('Marina.Alves');
    expect(personLabel('enrichment-job')).toBe('enrichment-job');
    expect(personLabel('seed:deployment-defaults')).toBe('seed:deployment-defaults');
    expect(personLabel('')).toBe('');
    expect(personLabel('@odd')).toBe('@odd');
  });
});

describe('state codes in a diff', () => {
  it('looks for the label in the shared workflow vocabulary first, then the review statuses, then the check states', () => {
    expect(stateLabelKeys('AWAITING_REVIEW')).toEqual([
      'workflow:state.AWAITING_REVIEW',
      'common:status.AWAITING_REVIEW',
      'audit:checkState.AWAITING_REVIEW',
    ]);
  });

  it('turns an unknown code into title-cased words', () => {
    expect(stateWords('TO_CHECK')).toBe('To check');
    expect(stateWords('VERIFIED_BY_RULE')).toBe('Verified by rule');
    expect(stateWords('SHELF')).toBe('Shelf');
    expect(stateWords('')).toBe('');
  });

  it('applies only to the fields that carry a state, never to a product value such as USB or LED', () => {
    expect(isStateField(event({ action: 'REVIEW_UPDATED' }), 'status')).toBe(true);
    expect(isStateField(event({ action: 'ATTRIBUTE_CHECKED' }), 'attribute.color')).toBe(true);
    expect(isStateField(event({ action: 'ENRICHMENT_FAILED' }), 'state')).toBe(true);
    expect(isStateField(event({ action: 'ATTRIBUTE_OVERRIDDEN' }), 'attribute.connector')).toBe(false);
    expect(isStateField(event({ action: 'REVIEW_UPDATED' }), 'notes')).toBe(false);
  });
});
