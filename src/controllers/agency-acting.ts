import type { Request, Response } from "express";
import {
  AgencyChatRefusal,
  AgencyChatUnavailableError,
  type AgencyActing,
  actingForOfRequest,
  resolveAgencyActing,
} from "@/services/agency-chat";

/**
 * The REST side of X-Seemue-Acting-For (services/agency-chat.ts).
 *
 * `undefined`: the request was refused and answered here - 400
 * ACTING_FOR_INVALID, 403 AGENCY_MEMBERSHIP_REQUIRED / AGENCY_PERMISSION_DENIED
 * / AGENCY_NOT_APPROVED, or 503 AGENCY_CHAT_UNAVAILABLE (fail closed) - and
 * the handler must stop. `null`: no header, the caller is themselves, exactly
 * as before. Otherwise the selling account the request acts as.
 */
export const actingOrRespond = async (req: Request, res: Response, userId: string): Promise<AgencyActing | null | undefined> => {
  try {
    return await resolveAgencyActing(userId, actingForOfRequest(req));
  } catch (error) {
    if (respondAgencyError(res, error)) return undefined;
    throw error;
  }
};

/** Answers an agency refusal or unavailability; false for any other error. */
export const respondAgencyError = (res: Response, error: unknown): boolean => {
  if (error instanceof AgencyChatRefusal) {
    res.status(error.status).json({ success: false, errors: { code: error.code, message: error.message } });
    return true;
  }
  if (error instanceof AgencyChatUnavailableError) {
    res.status(503).json({ success: false, errors: { code: error.code, message: "The agency's access could not be checked right now; try again shortly" } });
    return true;
  }
  return false;
};
