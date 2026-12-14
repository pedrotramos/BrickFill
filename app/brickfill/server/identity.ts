export interface Reviewer {
  /** E-mail shown in the app and in the published data. */
  email: string;
  /** Databricks user id, stored next to the e-mail in the audit trail. */
  id: string;
}

const MAX_EMAIL = 254;
const EMAIL = /^[^\s@,;<>()"'\\]+@[^\s@,;<>()"'\\]+$/;

const hasControlCharacter = (value: string) =>
  [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

/** One `@` with something on each side, at most 254 characters, no spaces, list separators or control characters. */
export function isValidEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_EMAIL && EMAIL.test(value) && !hasControlCharacter(value);
}

/**
 * The person behind a request. Databricks Apps authenticates every request and sets x-forwarded-email and
 * x-forwarded-user before it reaches the app, which is only reachable through that proxy. Writes are refused when
 * either is missing: they are never attributed to the app's service principal. The e-mail is lower-cased here, once, so
 * every role lookup, audit row and comparison sees the same text, and an e-mail that is not syntactically one is no identity. Local development has no proxy;
 * there the reviewer is LOCAL_REVIEWER_EMAIL.
 */
export function reviewer(
  req: { header(name: string): string | undefined },
  env: NodeJS.ProcessEnv = process.env
): Reviewer | undefined {
  const email = req.header('x-forwarded-email')?.trim().toLowerCase();
  const id = req.header('x-forwarded-user')?.trim();
  if (email && id) return isValidEmail(email) ? { email, id } : undefined;
  const local = env.NODE_ENV === 'development' ? env.LOCAL_REVIEWER_EMAIL?.trim().toLowerCase() : undefined;
  return isValidEmail(local) ? { email: local, id: `local:${local}` } : undefined;
}
