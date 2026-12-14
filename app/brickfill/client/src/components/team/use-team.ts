import { useCallback, useEffect, useState } from 'react';
import { z } from 'zod';
import { api, ConflictError } from '../../lib/api/client';
import { ApiError, errorText } from '../../lib/api-errors';
import {
  ROLE_ORDER,
  parseBudget,
  parseMembers,
  parseRoster,
  type Budget,
  type Member,
  type Role,
  type RosterEntry,
  type WorkspaceLimits,
} from './team-model';

/** `GET /api/me`: who the signed-in person is and what the server lets them do (tolerant: an older server still works). */
const MeSchema = z.object({
  email: z.string().catch(''),
  roles: z.array(z.string()).catch([]),
  capabilities: z.array(z.string()).catch([]),
  limits: z
    .object({ dailyProducts: z.number().nullable().catch(null), usedToday: z.number().catch(0) })
    .catch({ dailyProducts: null, usedToday: 0 }),
  budget: z
    .object({
      monthly: z.number().nullable().catch(null),
      used: z.number().catch(0),
      alertPercent: z.number().catch(80),
      alert: z.boolean().catch(false),
    })
    .nullable()
    .catch(null),
  setup: z.object({ rulesEditingClosed: z.boolean().catch(false) }).catch({ rulesEditingClosed: false }),
});

export interface Me {
  email: string;
  roles: Role[];
  capabilities: string[];
  limits: { dailyProducts: number | null; usedToday: number };
  budget: { monthly: number | null; used: number; alertPercent: number; alert: boolean } | null;
  setup: { rulesEditingClosed: boolean };
}

export type Load<T> =
  | { status: 'loading' }
  | { status: 'error'; message: string; code: string | null }
  | { status: 'ready'; data: T };

const failure = (error: unknown, fallbackKey: string) => ({
  status: 'error' as const,
  message: errorText(error, fallbackKey),
  code: error instanceof ApiError ? error.code : null,
});

/** The signed-in person. `reload` asks again (after a save that may change their own access). */
export function useMe(): { me: Load<Me>; reload: () => void } {
  const [state, setState] = useState<Load<Me>>({ status: 'loading' });
  const [token, setToken] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api
      .request('/api/me', MeSchema, { signal: controller.signal, fallbackKey: 'errors:ME_LOAD_FAILED' })
      .then((me) => {
        if (!controller.signal.aborted) {
          setState({
            status: 'ready',
            data: { ...me, roles: ROLE_ORDER.filter((role) => me.roles.includes(role)) },
          });
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) setState(failure(error, 'errors:ME_LOAD_FAILED'));
      });
    return () => controller.abort();
  }, [token]);
  const reload = useCallback(() => setToken((value) => value + 1), []);
  return { me: state, reload };
}

const MembersSchema = z.unknown().transform(parseMembers);
const BudgetSchema = z.unknown().transform(parseBudget);

export interface TeamData {
  members: Member[];
  limits: WorkspaceLimits | null;
  /** Null when the budget could not be read: the page then shows the one in `/api/me`. */
  budget: Budget | null;
}

type Answer = { token: number; result: { error: { message: string; code: string | null } } | { data: TeamData } };

/** The team an administrator manages: members and workspace limits, and the month's budget. Off for everybody else. */
export function useTeam(enabled: boolean): {
  team: Load<TeamData>;
  reload: () => void;
  apply: (data: TeamData) => void;
} {
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [token, setToken] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    Promise.all([
      api.request('/api/team/members', MembersSchema, {
        signal: controller.signal,
        fallbackKey: 'errors:TEAM_LOAD_FAILED',
      }),
      // the budget is a nicety: the team stays usable when only it fails
      api
        .request('/api/team/budget', BudgetSchema, {
          signal: controller.signal,
          fallbackKey: 'errors:BUDGET_LOAD_FAILED',
        })
        .catch(() => null),
    ])
      .then(([listing, budget]) => setAnswer({ token, result: { data: { ...listing, budget } } }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const { message, code } = failure(error, 'errors:TEAM_LOAD_FAILED');
        setAnswer({ token, result: { error: { message, code } } });
      });
    return () => controller.abort();
  }, [enabled, token]);
  const reload = useCallback(() => setToken((value) => value + 1), []);
  const apply = useCallback((data: TeamData) => setAnswer({ token, result: { data } }), [token]);
  const team: Load<TeamData> =
    !answer || answer.token !== token
      ? { status: 'loading' }
      : 'error' in answer.result
        ? { status: 'error', ...answer.result.error }
        : { status: 'ready', data: answer.result.data };
  return { team, reload, apply };
}

export async function saveMembers(members: Member[], reason: string) {
  return api.request('/api/team/members', MembersSchema, {
    method: 'PUT',
    body: { members, ...(reason.trim() ? { reason: reason.trim() } : {}) },
    fallbackKey: 'errors:TEAM_SAVE_FAILED',
  });
}

export interface LimitsDraft {
  defaultDailyProductLimit: number | null;
  monthlyCreditBudget: number | null;
  alertPercent: number;
  defaultRoles: Role[];
}

const LimitsReply = z.unknown().transform((payload) => parseMembers({ limits: payload }).limits);

/** Saves the workspace limits against the version that was read; a 409 means somebody else saved first. */
export async function saveLimits(draft: LimitsDraft, expectedVersion: number, reason: string) {
  return api.request('/api/team/limits', LimitsReply, {
    method: 'PUT',
    body: { ...draft, expectedVersion, ...(reason.trim() ? { reason: reason.trim() } : {}) },
    fallbackKey: 'errors:TEAM_SAVE_FAILED',
  });
}

export const isVersionConflict = (error: unknown) =>
  error instanceof ConflictError || (error instanceof ApiError && error.code === 'TEAM_VERSION_CONFLICT');

const RosterReply = z.unknown().transform(parseRoster);

/** Who is on the team and with which roles, for everybody (the people table of a person who is not an administrator). */
export function useRoster(enabled: boolean): { roster: Load<RosterEntry[]>; reload: () => void } {
  const [answer, setAnswer] = useState<{
    token: number;
    result: { data: RosterEntry[] } | { error: { message: string; code: string | null } };
  } | null>(null);
  const [token, setToken] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    api
      .request('/api/team/roster', RosterReply, { signal: controller.signal, fallbackKey: 'errors:TEAM_LOAD_FAILED' })
      .then((data) => setAnswer({ token, result: { data } }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const { message, code } = failure(error, 'errors:TEAM_LOAD_FAILED');
        setAnswer({ token, result: { error: { message, code } } });
      });
    return () => controller.abort();
  }, [enabled, token]);
  const reload = useCallback(() => setToken((value) => value + 1), []);
  const roster: Load<RosterEntry[]> =
    !answer || answer.token !== token
      ? { status: 'loading' }
      : 'error' in answer.result
        ? { status: 'error', ...answer.result.error }
        : { status: 'ready', data: answer.result.data };
  return { roster, reload };
}
