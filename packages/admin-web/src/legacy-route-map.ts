const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

function segment(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  try {
    const decoded = decodeURIComponent(raw);
    return decoded !== "." && decoded !== ".." && SAFE_ID.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/** Canonicalizes legacy browser deep links into the standalone Admin-Web route model. */
export function mapLegacyAdminPath(pathname: string): string | null {
  if (pathname === "/login") return "/";
  if (pathname === "/workloads/new" || pathname === "/jobs/new") return "/jobs/new";
  if (pathname === "/environments/new") return "/environments";
  if (["/leases", "/nodes", "/network", "/storage", "/topo"].includes(pathname)) return "/resources";
  if (pathname === "/woodpecker" || pathname === "/reports") return "/integrations";
  if (pathname === "/v06") return "/capabilities";
  if (pathname === "/market") return "/integrations?panel=market";
  if (pathname === "/selftest") return "/integrations?panel=selftest";

  const job = /^\/jobs\/([^/]+)$/.exec(pathname);
  if (job && job[1] !== "new") {
    const id = segment(job[1]);
    return id === null ? null : "/jobs?id=" + encodeURIComponent(id);
  }

  const execution = /^\/environments\/([^/]+)\/executions(?:\/([^/]+))?$/.exec(pathname);
  if (execution) {
    const envId = segment(execution[1]);
    if (envId === null || (execution[2] !== undefined && segment(execution[2]) === null)) return null;
    return "/executions?id=" + encodeURIComponent(envId);
  }

  const operation = /^\/environments\/([^/]+)\/operations\/([^/]+)$/.exec(pathname);
  if (operation) {
    const envId = segment(operation[1]);
    return envId === null || segment(operation[2]) === null
      ? null : "/environments?id=" + encodeURIComponent(envId);
  }

  const build = /^\/environments\/builds\/([^/]+)$/.exec(pathname);
  if (build) return segment(build[1]) === null ? null : "/environments";

  const environment = /^\/environments\/([^/]+)$/.exec(pathname);
  if (environment) {
    const id = segment(environment[1]);
    return id === null ? null : "/environments?id=" + encodeURIComponent(id);
  }

  const image = /^\/images\/([^/]+)$/.exec(pathname);
  if (image) {
    const id = segment(image[1]);
    return id === null ? null : "/images?revision=" + encodeURIComponent(id);
  }

  const instance = /^\/instances\/([^/]+)$/.exec(pathname);
  if (instance) {
    const id = segment(instance[1]);
    return id === null ? null : "/resources?instance=" + encodeURIComponent(id);
  }

  const report = /^\/reports\/([^/]+)$/.exec(pathname);
  if (report) {
    const name = segment(report[1]);
    return name === null ? null : "/integrations?report=" + encodeURIComponent(name);
  }

  return null;
}
