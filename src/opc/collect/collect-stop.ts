import { NeedVerifyError, XhsApiError } from "../../lib/client.js";

export interface CollectStop {
  reason: string;
  eventStatus: "captcha" | "rate_limited" | "error";
  errorCode: string;
  halt: "batch";
}

/** Stop the task on a verification wall, an access block, or a dead login. Do not retry these. */
export function classifyCollectStop(err: unknown): CollectStop | null {
  if (err instanceof NeedVerifyError) {
    return { reason: err.message, eventStatus: "captcha", errorCode: "NeedVerifyError", halt: "batch" };
  }
  if (!(err instanceof XhsApiError)) return null;
  const code = String(err.code);
  if (code === "300012") {
    return { reason: err.message, eventStatus: "rate_limited", errorCode: code, halt: "batch" };
  }
  if (code === "-100" || code === "-101") {
    return { reason: err.message, eventStatus: "error", errorCode: code, halt: "batch" };
  }
  return null;
}
