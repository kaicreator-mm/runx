/** UX03-market: an actual dynamic/conditional SSR form bound to existing poller. */
import type { FormDefinition } from "../forms/schema.ts";
import { parseFormSubmission } from "../forms/schema.ts";
import { DYNAMIC_FORM_CSS, renderDynamicForm } from "../forms/render.ts";

export const MARKET_FORM_REVISION = "market-interval-ui-v2-r1";
export const RECOMMENDED_INTERVAL_SECONDS = 300;

export const marketIntervalDefinition: FormDefinition = {
  id: "market_interval",
  revision: MARKET_FORM_REVISION,
  title: "报价轮询计划",
  fields: [
    {
      name: "interval_mode", kind: "select", label: "轮询频率", required: true,
      help: "推荐每 5 分钟读取一次；需要时可自定义，避免云厂商接口限流。",
      options: [
        { value: "recommended", label: "推荐：5 分钟" },
        { value: "custom", label: "自定义间隔" },
      ],
    },
    {
      name: "interval_seconds", kind: "integer", label: "轮询间隔（秒）",
      required: true, min: 30, max: 86400,
      showWhen: { field: "interval_mode", equals: "custom" },
      help: "可设 30–86400 秒，填入整数。仅在自定义间隔时生效。",
    },
  ],
};

export function renderMarketIntervalForm(input: {
  currentSeconds: number;
  role: string;
  authVia: "session" | "token";
  csrf: string;
  running: boolean;
  modeOverride?: "recommended" | "custom";
}): string {
  const custom = input.currentSeconds !== RECOMMENDED_INTERVAL_SECONDS;
  const permitted = input.role === "admin" && input.authVia === "session";
  const form = renderDynamicForm(marketIntervalDefinition, {
    action: "/market/poller/start", previewAction: "/market/poller/preview",
    csrfToken: permitted ? input.csrf : "",
    canSubmit: permitted,
    submitLabel: input.running ? "应用并重新启动轮询" : "启动轮询",
    disabledReason: "仅具有交互式会话的管理员可以修改报价轮询。",
    values: {
      interval_mode: input.modeOverride ?? (custom ? "custom" : "recommended"),
      interval_seconds: String(input.currentSeconds),
    },
  });
  return `<section class="ux-market-form" aria-label="报价轮询配置">
    <style>${DYNAMIC_FORM_CSS}</style>
    ${form}
  </section>`;
}

export function parseMarketInterval(
  body: Record<string, unknown>,
): { ok: true; seconds: number } | { ok: false; code: string } {
  // Existing SSR clients submitted interval_seconds without UI-v2 metadata.
  // Keep that wire shape, but validate its values with the SAME strict schema.
  const input: Record<string, unknown> =
    body["_form_revision"] === undefined && body["interval_mode"] === undefined
      ? { ...body, _form_revision: MARKET_FORM_REVISION, interval_mode: "custom" }
      : body;
  const parsed = parseFormSubmission(marketIntervalDefinition, input);
  if (!parsed.ok) return { ok: false, code: parsed.errors[0]?.code ?? "invalid_value" };
  if (parsed.values["interval_mode"] === "recommended") {
    return { ok: true, seconds: RECOMMENDED_INTERVAL_SECONDS };
  }
  if (parsed.values["interval_mode"] === "custom") {
    const seconds = Number(parsed.values["interval_seconds"]);
    if (Number.isSafeInteger(seconds) && seconds >= 30 && seconds <= 86400) {
      return { ok: true, seconds };
    }
  }
  return { ok: false, code: "invalid_value" };
}

/** Preview changes form appearance only, never invokes CP/provider/marketPoller. */
export function marketPreviewRedirect(body: Record<string, unknown>): string | null {
  if (body["_form_revision"] !== MARKET_FORM_REVISION) return null;
  const mode = body["interval_mode"];
  if (mode !== "recommended" && mode !== "custom") return null;
  for (const key of Object.keys(body)) {
    if (!["_csrf", "_form_revision", "interval_mode", "interval_seconds"].includes(key)) return null;
  }
  const raw = body["interval_seconds"];
  const candidate = typeof raw === "string" && /^(?:0|[1-9][0-9]*)$/.test(raw) ? Number(raw) : RECOMMENDED_INTERVAL_SECONDS;
  const seconds = Number.isSafeInteger(candidate) && candidate >= 30 && candidate <= 86400
    ? candidate : RECOMMENDED_INTERVAL_SECONDS;
  return "/market?form_mode=" + mode + "&form_interval=" + seconds;
}
