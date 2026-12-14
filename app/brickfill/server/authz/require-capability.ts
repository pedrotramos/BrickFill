import type { Request, RequestHandler } from 'express';
import { AUDIT_ERRORS, type AuditErrorCode } from '../audit/errors';
import { ERROR_MESSAGES, sendError, type ErrorCode } from '../http-errors';
import { reviewer } from '../identity';
import type { Capability } from './capabilities';
import type { Access, Authz } from './service';

let installed: Authz | undefined;

/** Makes the service the guards use. Called once by the `authz` registry step (and by tests). */
export function installAuthz(authz: Authz | undefined): void {
  installed = authz;
}

export function getAuthz(): Authz | undefined {
  return installed;
}

export interface GuardOptions {
  /** The service to ask; the installed one when absent. */
  authz?: Authz;
  /** The error code of the 403, for routes whose client already translates its own (`SETTINGS_FORBIDDEN`). */
  forbiddenCode?: ErrorCode | AuditErrorCode;
}

export type CapabilityGuard = RequestHandler & { capability: Capability };

/**
 * Express middleware that lets a request through only when the signed-in person holds the capability (design 4.2):
 * 401 without a valid identity, 403 without the capability, 503 when the roles cannot be read (never "allow").
 * The access is left on `res.locals.access`. The `capability` property is what the route-table test reads.
 */
export function requireCapability(capability: Capability, options: GuardOptions = {}): CapabilityGuard {
  const guard: RequestHandler = async (req, res, next) => {
    const user = reviewer(req);
    if (!user) return sendError(res, 401, 'UNIDENTIFIED_USER');
    const service = options.authz ?? installed;
    let access: Access;
    try {
      if (!service) throw new Error('the authorization service is not installed');
      access = await service.access(user.email);
    } catch (error) {
      console.error('[authz] role lookup failed', (error as Error).message);
      return sendError(res, 503, 'AUTHZ_UNAVAILABLE');
    }
    if (!access.active || !access.capabilities.includes(capability)) {
      const code = options.forbiddenCode ?? 'FORBIDDEN';
      const error = code in ERROR_MESSAGES ? ERROR_MESSAGES[code as ErrorCode] : AUDIT_ERRORS[code as AuditErrorCode];
      return void res.status(403).json({ code, error, capability });
    }
    res.locals.access = access;
    next();
  };
  return Object.assign(guard, { capability });
}

/** Whether the person behind the request holds a capability: for the `canEdit` flags of read routes. */
export async function can(req: Pick<Request, 'header'>, capability: Capability, authz?: Authz): Promise<boolean> {
  const user = reviewer(req);
  const service = authz ?? installed;
  if (!user || !service) return false;
  try {
    const access = await service.access(user.email);
    return access.active && access.capabilities.includes(capability);
  } catch {
    return false;
  }
}
