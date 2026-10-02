/**
 * RT002-K4 — log capture redaction.
 *
 * All captured backend output passes through this pipeline before any
 * persistence or evidence: operator-configured known credential values/URLs
 * are replaced first, then the existing contract sanitizer removes
 * secret-shaped assignments and token patterns and bounds the length.
 */
import { sanitizeErrorText } from "@ecf/contracts";

export function redactLogText(
  text: string,
  redactValues: readonly string[],
  maxLen = 8192,
): string {
  let out = text;
  for (const value of redactValues) {
    if (value !== "") {
      out = out.split(value).join("[redacted]");
    }
  }
  return sanitizeErrorText(out, maxLen);
}
