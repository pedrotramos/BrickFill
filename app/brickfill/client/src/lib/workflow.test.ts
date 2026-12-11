import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resources } from '../i18n/resources';
import type { MessageTree } from '../i18n/translator';
import { WORKFLOW_FIXTURES } from './api/fixtures/workflow';
import {
  FLAG_PRESENTATION,
  REVIEW_PENDING_STATES,
  WORKFLOW_PRESENTATION,
  WORKFLOW_STATES,
  activeFlags,
  parseWorkflow,
  presentationFor,
} from './workflow';

/** ui-spec §3.2, typed by hand: the table the badge must draw (icon, tone, fill, border). */
const SPEC_TABLE = {
  NOT_ENRICHED: { icon: 'CircleDashed', tone: 'neutral', fill: 'outline', border: 'solid', token: 'not-enriched' },
  ENRICHING: { icon: 'LoaderCircle', tone: 'info', fill: 'soft', border: 'solid', token: 'enriching' },
  AWAITING_REVIEW: { icon: 'Clock', tone: 'warning', fill: 'soft', border: 'solid', token: 'awaiting' },
  IN_REVIEW: { icon: 'Eye', tone: 'quiet', fill: 'soft', border: 'solid', token: 'in-review' },
  APPROVED: { icon: 'CircleCheck', tone: 'success', fill: 'soft', border: 'solid', token: 'approved' },
  PUBLISHED: { icon: 'CircleCheckBig', tone: 'success', fill: 'solid', border: 'solid', token: 'published' },
  REOPENED: { icon: 'RotateCcw', tone: 'warning', fill: 'soft', border: 'dashed', token: 'reopened' },
  REJECTED: { icon: 'CircleX', tone: 'danger', fill: 'soft', border: 'solid', token: 'rejected' },
};

/** Labels of ui-spec §3.2; pt-BR uses "conferência" for the review step (decision D2). */
const SPEC_LABELS = {
  en: {
    NOT_ENRICHED: 'Not enriched',
    ENRICHING: 'Enriching',
    AWAITING_REVIEW: 'Awaiting review',
    IN_REVIEW: 'In review',
    APPROVED: 'Approved',
    PUBLISHED: 'Published',
    REOPENED: 'Reopened',
    REJECTED: 'Rejected',
  },
  'pt-BR': {
    NOT_ENRICHED: 'Não enriquecido',
    ENRICHING: 'Enriquecendo',
    AWAITING_REVIEW: 'Aguardando conferência',
    IN_REVIEW: 'Em conferência',
    APPROVED: 'Aprovado',
    PUBLISHED: 'Publicado',
    REOPENED: 'Reaberto',
    REJECTED: 'Rejeitado',
  },
  es: {
    NOT_ENRICHED: 'Sin enriquecer',
    ENRICHING: 'Enriqueciendo',
    AWAITING_REVIEW: 'Pendiente de revisión',
    IN_REVIEW: 'En revisión',
    APPROVED: 'Aprobado',
    PUBLISHED: 'Publicado',
    REOPENED: 'Reabierto',
    REJECTED: 'Rechazado',
  },
} as const;

function lookup(tree: MessageTree, dotted: string): unknown {
  return dotted.split('.').reduce<unknown>((node, part) => (node as MessageTree | undefined)?.[part], tree);
}

describe('workflow state vocabulary', () => {
  it('has exactly the eight server states, in the order of ui-spec §3.2', () => {
    expect([...WORKFLOW_STATES]).toEqual(Object.keys(SPEC_TABLE));
  });

  it('maps every state to the icon, tone, fill and border of ui-spec §3.2', () => {
    const drawn = Object.fromEntries(
      WORKFLOW_STATES.map((state) => {
        const { icon, tone, fill, border, token } = WORKFLOW_PRESENTATION[state];
        return [state, { icon, tone, fill, border, token }];
      })
    );
    expect(drawn).toEqual(SPEC_TABLE);
  });

  it('gives states that share a tone a different icon and treatment (never color alone)', () => {
    const seen = new Set(WORKFLOW_STATES.map((state) => JSON.stringify(SPEC_TABLE[state])));
    expect(seen.size).toBe(8);
    const icons = new Set(WORKFLOW_STATES.map((state) => WORKFLOW_PRESENTATION[state].icon));
    expect(icons.size).toBe(8);
  });

  for (const language of ['en', 'pt-BR', 'es'] as const) {
    it(`labels every state in ${language} as ui-spec §3.2 says`, () => {
      const workflow = resources[language].workflow;
      const labels = Object.fromEntries(
        WORKFLOW_STATES.map((state) => [state, lookup(workflow, WORKFLOW_PRESENTATION[state].labelKey.split(':')[1])])
      );
      expect(labels).toEqual(SPEC_LABELS[language]);
    });
  }

  it('spins only the enriching icon', () => {
    expect(WORKFLOW_STATES.filter((state) => WORKFLOW_PRESENTATION[state].spins)).toEqual(['ENRICHING']);
  });

  it('counts the three states where a person owes a decision as pending review', () => {
    expect([...REVIEW_PENDING_STATES]).toEqual(['AWAITING_REVIEW', 'IN_REVIEW', 'REOPENED']);
  });

  it('draws an unknown state as a neutral tag with its raw code, never as another state', () => {
    expect(presentationFor('SOMETHING_NEW')).toBeNull();
    expect(presentationFor('APPROVED')?.token).toBe('approved');
    expect(presentationFor(undefined)).toBeNull();
  });
});

describe('parseWorkflow (the server object of ui-spec §8, read tolerantly)', () => {
  it('reads a fixture of every state', () => {
    for (const state of WORKFLOW_STATES) {
      expect(parseWorkflow(WORKFLOW_FIXTURES[state])?.state).toBe(state);
    }
  });

  it('keeps the reopened reason and the published run', () => {
    const reopened = parseWorkflow(WORKFLOW_FIXTURES.REOPENED);
    expect(reopened?.reason).toEqual({ code: 'RE_ENRICHED', params: { date: '2026-12-09' } });
    expect(reopened?.publishedRunId).toBe('run-41');
  });

  it('ignores unknown fields and defaults missing flags to false', () => {
    const parsed = parseWorkflow({ state: 'APPROVED', since: '2026-12-10T10:00:00Z', somethingNew: 1 });
    expect(parsed).toEqual({
      state: 'APPROVED',
      since: '2026-12-10T10:00:00Z',
      reason: null,
      publishedRunId: null,
      flags: { previouslyEnriched: false, exception: null, imagesToCheck: false, staleSource: false },
      blockers: [],
    });
  });

  it('keeps an unknown state code as text so a newer server never breaks the screen', () => {
    expect(parseWorkflow({ state: 'ARCHIVED' })?.state).toBe('ARCHIVED');
  });

  it('returns null for payloads without a state', () => {
    for (const payload of [null, undefined, 'APPROVED', 42, [], {}, { state: '' }, { state: 7 }]) {
      expect(parseWorkflow(payload)).toBeNull();
    }
  });

  it('drops malformed blockers instead of failing the whole object', () => {
    const parsed = parseWorkflow({
      state: 'IN_REVIEW',
      blockers: [{ code: 'ATTRIBUTE_TO_CHECK', target: { kind: 'attribute', key: 'color' } }, 'junk', { nope: 1 }],
    });
    expect(parsed?.blockers).toEqual([
      { code: 'ATTRIBUTE_TO_CHECK', target: { kind: 'attribute', key: 'color' }, messageCode: null, params: {} },
    ]);
  });
});

describe('flags', () => {
  it('lists the flags that are true, in a fixed order, and never the stale-source flag in 1.0', () => {
    const workflow = parseWorkflow({
      state: 'AWAITING_REVIEW',
      flags: {
        staleSource: true,
        imagesToCheck: true,
        exception: { code: 'JOB_FAILED', runId: 'run-9' },
        previouslyEnriched: true,
      },
    });
    expect(workflow && activeFlags(workflow)).toEqual(['previouslyEnriched', 'exception', 'imagesToCheck']);
  });

  it('has an icon and a label key for every rendered flag', () => {
    for (const flag of ['previouslyEnriched', 'exception', 'imagesToCheck'] as const) {
      expect(FLAG_PRESENTATION[flag].labelKey).toMatch(/^workflow:flag\./);
      const key = FLAG_PRESENTATION[flag].labelKey.split(':')[1];
      for (const language of ['en', 'pt-BR', 'es'] as const) {
        expect(typeof lookup(resources[language].workflow, key), `${language} ${key}`).toBe('string');
      }
    }
  });
});

/** Tesler's law: the server computes the state; no new client file may map raw statuses to a tone. */
describe('no client-side state derivation in the files FE-1 owns', () => {
  const root = path.resolve(__dirname, '..');
  const owned = ['components/WorkflowBadge.tsx', 'components/FlagTag.tsx', 'App.tsx'];
  const shell = path.join(root, 'components/AppShell');
  const files = [
    ...owned.map((file) => path.join(root, file)),
    ...readdirSync(shell)
      .map((name) => path.join(shell, name))
      .filter((file) => statSync(file).isFile() && !file.endsWith('.test.ts')),
  ];

  it('never reads review_status or the enrichment status to pick a badge', () => {
    const offenders = files.filter((file) =>
      /review_status|REVIEW_REQUIRED|StatusBadge/.test(readFileSync(file, 'utf8'))
    );
    expect(offenders.map((file) => path.relative(root, file))).toEqual([]);
  });
});
