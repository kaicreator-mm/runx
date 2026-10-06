/**
 * UX002 public-safe crafted stdout/stderr corpora (bound pack
 * v0.4-UX002-fcd7eb4f-E1, TEST_MATRIX UX002-N4/N4b fixtures).
 *
 * Every payload is inert-by-construction test data: alert() strings only -
 * no credentials, no signed URLs, no reachable hosts. The corpora exercise
 * the escape boundary (HTML/script/attribute-breaker payloads), ANSI CSI
 * sequences, C0 control characters and over-budget/over-long output shapes.
 * Control characters are written as explicit \uXXXX escapes (ASCII source).
 */

/** Join lines into one log object body (gateway splits on /\r?\n/). */
export function corpusBytes(lines: string[]): Uint8Array {
  return new TextEncoder().encode(`${lines.join("\n")}\n`);
}

/** Plain P1 output (multi-line, both streams). */
export const UX002_P1_STDOUT_LINES = ["hello from ux002 stdout", "second stdout line"];
export const UX002_P1_STDERR_LINES = ["hello from ux002 stderr"];

/**
 * N4 inertness corpus: every line that must render as escaped TEXT only.
 * Includes HTML tags, a full script payload, an img-onerror payload,
 * attribute-breaker quotes, ANSI CSI escapes (ESC = U+001B), C0 controls
 * (BEL/NUL/CR), quote/entity breakers and an over-long single line.
 */
export function ux002InertLines(): string[] {
  return [
    "<script>alert('ux002-script')<\/script>",
    '<img src=x onerror=alert(\'ux002-img\')>',
    '"><svg onload=alert(\'ux002-svg\')>',
    "'\"><a href=\"javascript:alert('ux002-href')\">link</a>",
    "plain-line-before-ansi",
    "\u001B[31mred-ansi-text\u001B[0m",
    "bell\u0007nul\u0000cr\u000Dmix",
    "he said \"hi\" & <bye> &#39;entities&#39;",
    `overlong-${"x".repeat(3000)}`,
    "plain-line-after",
  ];
}

/** N4b over-budget corpus: more lines per stream than the UI budget (200). */
export function ux002OverbudgetLines(count = 260): string[] {
  return Array.from({ length: count }, (_, index) => `budget-line-${index + 1}`);
}

/** Inert-corpus stderr variant (stream separation must stay correct). */
export function ux002InertStderrLines(): string[] {
  return ["stderr-<b>bold</b>-payload", "stderr-\u001B[31mansi\u001B[0m"];
}
