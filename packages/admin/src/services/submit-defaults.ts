/** Single backend source of truth for persisted Admin submit defaults.
 * Independent of both old Fastify SSR and new Admin-Web frontend.
 */
import type { AdminStore } from "../users.ts";
import type { SubmitDefaults } from "../server-context.ts";

export function readSubmitDefaults(store: AdminStore): SubmitDefaults {
  try {
    const raw = store.getSetting("submitDefaults");
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { provider: "", regions: [] };
    }
    const dto = parsed as { provider?: unknown; regions?: unknown };
    return {
      provider: typeof dto.provider === "string" ? dto.provider : "",
      regions: Array.isArray(dto.regions)
        ? dto.regions.filter((region): region is string => typeof region === "string") : [],
    };
  } catch {
    return { provider: "", regions: [] };
  }
}
