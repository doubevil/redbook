import { createHash } from "node:crypto";

/** SHA-256 of the text we would send to a later analysis pass. */
export function contentHash(parts: Array<string | null | undefined>): string {
  return createHash("sha256").update(parts.map((part) => part ?? "").join("\n")).digest("hex");
}
