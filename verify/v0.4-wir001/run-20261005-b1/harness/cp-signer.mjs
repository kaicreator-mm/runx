/**
 * S0 schema shim for the driver: constructs the canonical workspace summary
 * and locally validates request bodies against the SAME frozen schemas the
 * CP parses (so wire mismatches are visible before the sanitized 5xx).
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.WIR001_ROOT;
if (root == null || root === "") throw new Error("WIR001_ROOT is required");
const contracts = await import(pathToFileURL(path.join(root, "packages/contracts/src/index.ts")).href);
const applicationApi = await import(pathToFileURL(path.join(root, "packages/contracts/src/application-api.ts")).href);
const gateway = await import(pathToFileURL(path.join(root, "packages/control-plane/src/application-gateway.ts")).href);

/** The REAL owner proof function (the admin transport's mirror counterpart). */
export const applicationAssertionProof = gateway.applicationAssertionProof;

export const canonicalWorkspaceSummary = () => ({
  root: "/workspace",
  excluded_metadata: [...contracts.WorkspaceExcludedMetadataSchema.options],
});

export const ApplicationEnvironmentCreateRequestSchema = applicationApi.ApplicationEnvironmentCreateRequestSchema;
export const ApplicationExecuteRequestSchema = applicationApi.ApplicationExecuteRequestSchema;
export const APPLICATION_API_CONTRACT_VERSION = applicationApi.APPLICATION_API_CONTRACT_VERSION;
