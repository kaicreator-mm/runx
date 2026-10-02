/**
 * RT002 build adapter — operator configuration (Task Pack W1-R1 §RT002).
 *
 * Every backend-facing entitlement lives here and here only: builder
 * selection, registry namespace, network mode, cache policy, provenance,
 * secret material sources (by reference, never values) and quotas. Request
 * fields can never reach these settings (RT002-K1/N1).
 */
import { z } from "zod";
import { BuildBackendCapabilitySchema } from "@ecf/contracts";

export const BuildAdapterConfigSchema = z
  .object({
    /** RT001 backend capability descriptor (operator-declared backend facts). */
    capability: BuildBackendCapabilitySchema,
    /** buildx builder selection — operator configuration, never a request field. */
    builder_name: z.string().min(1),
    registry: z
      .object({
        /** Registry endpoint URL (http/https) used for push naming and independent retrieval verification. */
        endpoint: z.string().regex(/^https?:\/\/.+/, "registry endpoint must be an http(s) URL"),
        /** Tenant-private repository namespace inside the registry (OCI name grammar). */
        namespace: z
          .string()
          .min(1)
          .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/, "invalid registry namespace"),
        /**
         * Registry credential BY REFERENCE (RT002-K4): path to a docker
         * config.json carrying the registry auth entry. buildx receives it via
         * the DOCKER_CONFIG environment variable (never argv); the independent
         * verification client reads the referenced file for the Authorization
         * header. Credential VALUES never appear in the request, argv, env
         * visible to logs, result, provenance or evidence. null/absent =
         * anonymous registry access.
         */
        credentials_ref: z.string().min(1).nullish(),
      })
      .strict(),
    quotas: z
      .object({
        max_context_bytes: z.number().int().positive(),
        max_context_members: z.number().int().positive(),
      })
      .strict(),
    /** capability_slot → local secret material path (by reference; values never enter argv/logs). */
    secret_sources: z.record(z.string().min(1), z.string().min(1)).default({}),
    /** Known credential values/URLs redacted from all captured backend output (RT002-K4). */
    redact_values: z.array(z.string().min(1)).default([]),
    /** Operator provenance policy (e.g. "mode=max"); null omits the flag. */
    provenance: z.string().min(1).nullish(),
    /** Operator network policy (e.g. "default"/"none"); null omits the flag. Never request-controlled. */
    network: z.string().min(1).nullish(),
    cache_from: z.string().min(1).nullish(),
    cache_to: z.string().min(1).nullish(),
    /** Parent directory for fresh private per-operation staging directories. */
    staging_root: z.string().min(1),
    /** Directory the adapter writes sanitized per-operation logs into; results carry refs into it. */
    log_dir: z.string().min(1),
    timeouts: z
      .object({
        build_ms: z.number().int().positive(),
        verify_ms: z.number().int().positive(),
      })
      .strict(),
  })
  .strict();
export type BuildAdapterConfig = z.infer<typeof BuildAdapterConfigSchema>;
