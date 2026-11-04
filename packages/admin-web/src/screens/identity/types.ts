/**
 * SEP04-C (#730) — identity screen type seam for the single Admin-Web UI.
 *
 * The identity screens run inside the flat browser module graph served by
 * scripts/serve.mjs (top-level modules only). This module is therefore
 * TYPE-ONLY: main.ts imports it with `import type`, tsc erases it at build
 * time, and no extra runtime module is fetched. It defines the exact shell
 * capabilities the identity screens consume — the seam keeps the screens
 * honest (no second authority: server owns validation, revisions, CSRF and
 * side effects) without widening the served module set.
 */
import type { Bootstrap, UsersFeed, IdentityForms } from "../../api.js";

/** Shell capabilities handed from main.ts to the identity screens. */
export interface IdentityScreenHost {
  /** Current bootstrap/session snapshot (null on the login view). */
  session(): Bootstrap | null;
  node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K];
  requireData<T>(target: HTMLElement, request: () => Promise<T>, render: (value: T) => void): Promise<void>;
  renderTable(columns: readonly string[], rows: readonly (readonly string[])[]): HTMLElement;
  /** Return to the login view (used after a self password change revokes the session). */
  loginView(message?: string): void;
}

/** Users list + identity form schemas are fetched together per screen draw. */
export type IdentityUsersLoader = () => Promise<{ feed: UsersFeed; forms: IdentityForms }>;

/** An identity screen renderer: draws into `main` using only the host seam. */
export type IdentityScreenRenderer = (main: HTMLElement, host: IdentityScreenHost) => Promise<void>;
