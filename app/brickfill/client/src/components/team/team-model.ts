import { z } from 'zod';

/*
 * The team screen's logic without the screen (ui-spec §4.10): the role matrix as it is explained to people, what a save
 * would send, the monthly budget as a state, and the tolerant parse of what the server returns. The server enforces
 * every rule here (roles, the last administrator, the version of the limits); these functions only let the screen say
 * so before the person presses Save.
 */

export const ROLE_ORDER = ['REVIEWER', 'REQUESTER', 'RULES_EDITOR', 'ADMIN'] as const;
export type Role = (typeof ROLE_ORDER)[number];

export const isRole = (value: unknown): value is Role => (ROLE_ORDER as readonly string[]).includes(String(value));

/** What a role lets a person do, in the words of the screen (the capabilities of server/authz/capabilities.ts). */
export const ABILITIES = [
  { id: 'read', roles: ['REVIEWER', 'REQUESTER', 'RULES_EDITOR', 'ADMIN'] },
  { id: 'review', roles: ['REVIEWER', 'ADMIN'] },
  { id: 'enrich', roles: ['REQUESTER', 'ADMIN'] },
  { id: 'rules', roles: ['RULES_EDITOR', 'ADMIN'] },
  { id: 'team', roles: ['ADMIN'] },
  { id: 'export', roles: ['ADMIN'] },
] as const satisfies readonly { id: string; roles: readonly Role[] }[];
export type AbilityId = (typeof ABILITIES)[number]['id'];

export function roleAllows(role: Role, ability: AbilityId): boolean {
  const found = ABILITIES.find((item) => item.id === ability);
  return found ? (found.roles as readonly Role[]).includes(role) : false;
}

/** The roles after a toggle, in the canonical order and without duplicates. */
export function toggleRole(roles: readonly Role[], role: Role): Role[] {
  const held = new Set(roles);
  if (held.has(role)) held.delete(role);
  else held.add(role);
  return ROLE_ORDER.filter((item) => held.has(item));
}

export interface Member {
  email: string;
  roles: Role[];
  /** null = the workspace default applies. */
  dailyProductLimit: number | null;
  active: boolean;
}

const sameMember = (a: Member, b: Member) =>
  a.active === b.active &&
  a.dailyProductLimit === b.dailyProductLimit &&
  JSON.stringify(ROLE_ORDER.filter((role) => a.roles.includes(role))) ===
    JSON.stringify(ROLE_ORDER.filter((role) => b.roles.includes(role)));

/** The people a save would send: the ones that are new or differ from what was loaded. */
export function memberChanges(original: readonly Member[], draft: readonly Member[]): Member[] {
  const before = new Map(original.map((member) => [member.email, member]));
  return draft.filter((member) => {
    const known = before.get(member.email);
    return !known || !sameMember(known, member);
  });
}

const hasAdmin = (members: readonly Member[]) =>
  members.some((member) => member.active && member.roles.includes('ADMIN'));

/**
 * Whether a draft leaves no active administrator where there was one: the server refuses it (LAST_ADMIN), the screen
 * says so first. A workspace that had none (not bootstrapped yet) is not blocked from saving.
 */
export function wouldLoseLastAdmin(draft: readonly Member[], original: readonly Member[] = draft): boolean {
  return hasAdmin(original) && !hasAdmin(draft);
}

const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

export function validateNewMember(input: string, existing: readonly Member[]): 'INVALID_EMAIL' | 'DUPLICATE' | null {
  const email = input.trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL.test(email)) return 'INVALID_EMAIL';
  return existing.some((member) => member.email === email) ? 'DUPLICATE' : null;
}

/** "100 products per day, about 800 credits": the effect of a daily limit, given the median cost of a product. */
export function limitEffect(limit: number | null, medianCredits: number) {
  if (limit === null) return { products: null, credits: null };
  return { products: limit, credits: limit * medianCredits };
}

export type BudgetState = 'unset' | 'ok' | 'alert' | 'exhausted';

export interface BudgetStatus {
  state: BudgetState;
  /** Whole percent of the month's budget used (can pass 100), null without a budget. */
  percent: number | null;
  /** The same, held to 0-100 for a bar. */
  barPercent: number;
}

export function budgetStatus(input: { used: number; monthly: number | null; alertPercent: number }): BudgetStatus {
  const { used, monthly, alertPercent } = input;
  if (monthly === null) return { state: 'unset', percent: null, barPercent: 0 };
  if (monthly <= 0) return { state: 'exhausted', percent: 100, barPercent: 100 };
  const percent = Math.round((used / monthly) * 100);
  const state: BudgetState = used >= monthly ? 'exhausted' : used * 100 >= alertPercent * monthly ? 'alert' : 'ok';
  return { state, percent, barPercent: Math.max(0, Math.min(100, percent)) };
}

// --- what the server sends ---------------------------------------------------------------------------------------

const count = z.number().int().nullable().catch(null);

const MemberSchema = z.object({
  email: z.string().min(1),
  roles: z.array(z.unknown()).catch([]),
  dailyProductLimit: count,
  active: z.boolean().catch(true),
});

export interface WorkspaceLimits {
  defaultDailyProductLimit: number | null;
  monthlyCreditBudget: number | null;
  alertPercent: number;
  defaultRoles: Role[];
  version: number;
}

const LimitsSchema = z.object({
  defaultDailyProductLimit: count,
  monthlyCreditBudget: count,
  alertPercent: z.number().int().catch(80),
  defaultRoles: z.array(z.unknown()).catch([]),
  version: z.number().int().catch(1),
});

const rolesOf = (list: unknown[]): Role[] => ROLE_ORDER.filter((role) => list.includes(role));

/** `GET /api/team/members`; a person that cannot be read is dropped, a body of the wrong shape is an empty team. */
export function parseMembers(payload: unknown): { members: Member[]; limits: WorkspaceLimits | null } {
  const body = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const members: Member[] = [];
  if (Array.isArray(body.members)) {
    for (const raw of body.members) {
      const parsed = MemberSchema.safeParse(raw);
      if (parsed.success) members.push({ ...parsed.data, roles: rolesOf(parsed.data.roles) });
    }
  }
  const limits = LimitsSchema.safeParse(body.limits);
  return {
    members,
    limits: limits.success ? { ...limits.data, defaultRoles: rolesOf(limits.data.defaultRoles) } : null,
  };
}

export interface Budget {
  month: string;
  monthly: number | null;
  used: number;
  reserved: number;
  alertPercent: number;
  alert: boolean;
  medianCredits: number;
}

const BudgetSchema = z.object({
  month: z.string().catch(''),
  monthly: count,
  used: z.number().catch(0),
  reserved: z.number().catch(0),
  alertPercent: z.number().catch(80),
  alert: z.boolean().catch(false),
  medianCredits: z.number().catch(8),
});

export function parseBudget(payload: unknown): Budget | null {
  const parsed = BudgetSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

export interface RosterEntry {
  email: string;
  roles: Role[];
}

const RosterSchema = z.object({ email: z.string().min(1), roles: z.array(z.unknown()).catch([]) });

/** `GET /api/team/roster`: e-mail and roles only, whatever else the body carries is ignored. */
export function parseRoster(payload: unknown): RosterEntry[] {
  const body = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  if (!Array.isArray(body.members)) return [];
  const entries: RosterEntry[] = [];
  for (const raw of body.members) {
    const parsed = RosterSchema.safeParse(raw);
    if (parsed.success) entries.push({ email: parsed.data.email, roles: rolesOf(parsed.data.roles) });
  }
  return entries;
}
