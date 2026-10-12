/**
 * v0.6 A01 — thin HTTP/MCP/Docker-style ingress facades.
 *
 * Every facade uses the exact same CP command/query methods; the verified
 * principal is injected by the transport owner, never parsed from request
 * JSON or an admin-selected `tenant` field. No server registration (X01).
 */
import { createV06CommandService } from "./v06-command-service.ts";
import type { V06AuthenticatedIngress } from "./v06-command-service.ts";

type Service = ReturnType<typeof createV06CommandService>;
type VerifiedPrincipal = V06AuthenticatedIngress;

export function createV06HttpFacade(service: Service, readPrincipal: () => Promise<VerifiedPrincipal>) {
  return {
    async postCommand(body: unknown) {
      const p = await readPrincipal();
      return service.command("http", p, body);
    },
    async getQuery(body: unknown) {
      const p = await readPrincipal();
      return service.query("http", p, body);
    },
  };
}
export function createV06McpFacade(service: Service, readPrincipal: () => Promise<VerifiedPrincipal>) {
  return {
    async callCommandTool(argumentsJson: unknown) {
      const p = await readPrincipal();
      return service.command("mcp", p, argumentsJson);
    },
    async callQueryTool(argumentsJson: unknown) {
      const p = await readPrincipal();
      return service.query("mcp", p, argumentsJson);
    },
  };
}
export function createV06DockerStyleFacade(service: Service, readPrincipal: () => Promise<VerifiedPrincipal>) {
  return {
    async command(body: unknown) {
      const p = await readPrincipal();
      return service.command("docker", p, body);
    },
  };
}
