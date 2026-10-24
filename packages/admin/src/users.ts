/**
 * User store for the ECF admin backend: users, sessions, API tokens (SQLite).
 *
 * Passwords are scrypt-hashed (node:crypto). Sessions are random 256-bit
 * tokens stored server-side with expiry + per-session CSRF. API tokens are
 * stored as SHA-256 hashes only (the plaintext is shown once at creation).
 */
import { DatabaseSync } from "node:sqlite";
import { randomBytes, scrypt, scryptSync, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";

export const ADMIN_ROLES = ["admin", "operator", "viewer"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

/** T01 (#604) F-A01: typed error for any role outside the ADMIN_ROLES vocabulary. */
export class InvalidAdminRoleError extends Error {
  readonly code = "invalid_admin_role" as const;
  constructor(role: string) {
    super(`invalid admin role: ${role}`);
    this.name = "InvalidAdminRoleError";
  }
}

/** Runtime role validation against the real ADMIN_ROLES vocabulary (fail closed). */
export function isAdminRole(role: string): role is AdminRole {
  return (ADMIN_ROLES as readonly string[]).includes(role);
}

/** Returns role when valid, throws InvalidAdminRoleError otherwise. */
export function assertAdminRole(role: string): AdminRole {
  if (!isAdminRole(role)) throw new InvalidAdminRoleError(role);
  return role;
}

const scryptAsync = promisify(scrypt);

export interface AdminUser {
  id: number;
  username: string;
  role: AdminRole;
  tenant: string;
  created_at: string;
  disabled: boolean;
}

interface SessionRow {
  token: string;
  user_id: number;
  csrf: string;
  expires_at: string;
}

export interface ApiTokenInfo {
  id: number;
  name: string;
  role: AdminRole;
  tenant: string;
  created_at: string;
  revoked_at: string | null;
}

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  action: string;
  target: string;
  detail: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  tenant TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  csrf TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  tenant TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT ''
);
`;

const SESSION_TTL_SECONDS = 8 * 3600;
const TOKEN_PREFIX = "ecf-";

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 32).toString("hex");
  return `scrypt:${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [algo, salt, hash] = stored.split(":");
  if (algo !== "scrypt" || !salt || !hash) return false;
  const candidate = scryptSync(password, salt, 32);
  const expected = Buffer.from(hash, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export async function verifyPasswordAsync(password: string, stored: string): Promise<boolean> {
  const [algo, salt, hash] = stored.split(":");
  if (algo !== "scrypt" || !salt || !hash) return false;
  const candidate = (await scryptAsync(password, salt, 32)) as Buffer;
  const expected = Buffer.from(hash, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class AdminStore {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ---- users ----

  createUser(username: string, password: string, role: AdminRole, tenant = "default"): AdminUser {
    if (!/^[a-zA-Z0-9_.-]{2,48}$/.test(username)) throw new Error("invalid username");
    if (!ADMIN_ROLES.includes(role)) throw new Error(`invalid role ${role}`);
    const now = new Date().toISOString();
    this.db
      .prepare("INSERT INTO users (username, pass_hash, role, tenant, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(username, hashPassword(password), role, tenant, now);
    return this.findUser(username) as AdminUser;
  }

  findUser(username: string): AdminUser | undefined {
    return this.db
      .prepare("SELECT id, username, role, tenant, created_at, disabled FROM users WHERE username = ?")
      .get(username) as AdminUser | undefined;
  }

  listUsers(): AdminUser[] {
    return this.db
      .prepare("SELECT id, username, role, tenant, created_at, disabled FROM users ORDER BY username")
      .all() as unknown as AdminUser[];
  }

  setUserDisabled(username: string, disabled: boolean): void {
    this.db.prepare("UPDATE users SET disabled = ? WHERE username = ?").run(disabled ? 1 : 0, username);
    if (disabled) {
      const u = this.findUser(username);
      if (u) this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(u.id);
    }
  }

  setPassword(username: string, password: string): void {
    this.db.prepare("UPDATE users SET pass_hash = ? WHERE username = ?").run(hashPassword(password), username);
    const u = this.findUser(username);
    if (u) this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(u.id);
  }

  authenticate(username: string, password: string): AdminUser | undefined {
    const row = this.db.prepare("SELECT id, username, pass_hash, role, tenant, created_at, disabled FROM users WHERE username = ?").get(username) as
      | (AdminUser & { pass_hash: string })
      | undefined;
    if (!row || row.disabled) return undefined;
    if (!verifyPassword(password, row.pass_hash)) return undefined;
    return { id: row.id, username: row.username, role: row.role, tenant: row.tenant, created_at: row.created_at, disabled: row.disabled };
  }

  /**
   * T01 (#604) F-A04: async variant of authenticate for the login path — the
   * scrypt work leaves the event loop. Unknown or disabled usernames verify
   * against a lazily computed dummy hash (constant work) so response shape
   * and effort do not reveal account existence.
   */
  async authenticateAsync(username: string, password: string): Promise<AdminUser | undefined> {
    const row = this.db.prepare("SELECT id, username, pass_hash, role, tenant, created_at, disabled FROM users WHERE username = ?").get(username) as
      | (AdminUser & { pass_hash: string })
      | undefined;
    const stored = row && !row.disabled ? row.pass_hash : await this.dummyHashAsync();
    const ok = await verifyPasswordAsync(password, stored);
    if (!row || row.disabled || !ok) return undefined;
    return { id: row.id, username: row.username, role: row.role, tenant: row.tenant, created_at: row.created_at, disabled: row.disabled };
  }

  private dummyHash: string | null = null;

  private async dummyHashAsync(): Promise<string> {
    if (this.dummyHash === null) {
      const salt = randomBytes(16).toString("hex");
      const hash = ((await scryptAsync("ecf-login-dummy-password", salt, 32)) as Buffer).toString("hex");
      this.dummyHash = `scrypt:${salt}:${hash}`;
    }
    return this.dummyHash;
  }

  /** Non-secret bootstrap precondition: does any user exist yet? (S001) */
  hasUsers(): boolean {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n > 0;
  }

  /**
   * Fail-closed bootstrap (S001): on a fresh DB an explicit non-empty secret is
   * required — there is NO default password. Creates the admin exactly once
   * (UNIQUE username makes concurrent attempts single-winner) and never
   * returns or persists the plaintext password. The thrown error names
   * ECF_ADMIN_BOOTSTRAP_PASSWORD but never echoes its value.
   */
  ensureBootstrapAdmin(password?: string | null): { username: string; created: boolean } {
    if (this.hasUsers()) return { username: "", created: false };
    if (password == null || password.trim() === "") {
      throw new Error(
        "admin DB has no users and no bootstrap password was provided; set ECF_ADMIN_BOOTSTRAP_PASSWORD to a non-empty secret and start again (the value is never logged, rendered or stored in plaintext)",
      );
    }
    this.createUser("admin", password, "admin", "default");
    return { username: "admin", created: true };
  }

  // ---- settings (key/value, e.g. woodpecker connection config) ----

  getSetting(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ---- audit log ----

  /** 记一条审计日志（仅成功路径调用）。 */
  addAudit(actor: string, action: string, target: string, detail = ""): void {
    this.db
      .prepare("INSERT INTO audit_log (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)")
      .run(new Date().toISOString(), actor, action, target, detail);
  }

  /** 最近 limit 条审计日志，新的在前。 */
  listAudit(limit = 200): AuditEntry[] {
    return this.db
      .prepare("SELECT id, at, actor, action, target, detail FROM audit_log ORDER BY id DESC LIMIT ?")
      .all(limit) as unknown as AuditEntry[];
  }

  // ---- sessions ----

  createSession(userId: number): { token: string; csrf: string; expires_at: string } {
    const token = randomBytes(32).toString("base64url");
    const csrf = randomBytes(16).toString("base64url");
    const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
    this.db.prepare("INSERT INTO sessions (token, user_id, csrf, expires_at) VALUES (?, ?, ?, ?)").run(token, userId, csrf, expiresAt);
    return { token, csrf, expires_at: expiresAt };
  }

  getSession(token: string): { user: AdminUser; csrf: string } | undefined {
    const row = this.db.prepare("SELECT token, user_id, csrf, expires_at FROM sessions WHERE token = ?").get(token) as SessionRow | undefined;
    if (!row || Date.parse(row.expires_at) < Date.now()) {
      if (row) this.db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
      return undefined;
    }
    const user = this.db.prepare("SELECT id, username, role, tenant, created_at, disabled FROM users WHERE id = ?").get(row.user_id) as
      | AdminUser
      | undefined;
    if (!user || user.disabled) return undefined;
    return { user, csrf: row.csrf };
  }

  deleteSession(token: string): void {
    this.db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
  }

  // ---- API tokens ----

  /** Creates a token; returns the plaintext ONCE (only the hash is persisted).
   * T01 (#604) F-A01: the role is runtime-validated against ADMIN_ROLES —
   * minting an unknown role fails closed with a typed error. */
  createApiToken(name: string, role: AdminRole, tenant = "default"): { token: string; info: ApiTokenInfo } {
    assertAdminRole(role);
    const token = TOKEN_PREFIX + randomBytes(24).toString("base64url");
    const now = new Date().toISOString();
    this.db.prepare("INSERT INTO api_tokens (token_hash, name, role, tenant, created_at) VALUES (?, ?, ?, ?, ?)").run(hashToken(token), name, role, tenant, now);
    const info = this.db.prepare("SELECT id, name, role, tenant, created_at, revoked_at FROM api_tokens WHERE token_hash = ?").get(hashToken(token)) as unknown as ApiTokenInfo;
    return { token, info };
  }

  listApiTokens(): ApiTokenInfo[] {
    return this.db.prepare("SELECT id, name, role, tenant, created_at, revoked_at FROM api_tokens ORDER BY id").all() as unknown as ApiTokenInfo[];
  }

  revokeApiToken(id: number): void {
    this.db.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(new Date().toISOString(), id);
  }

  /** Resolve a bearer API token to its owner (role+tenant), or undefined.
   * T01 (#604) F-A01: a persisted row whose role is outside ADMIN_ROLES
   * (legacy DB) fails closed with the typed InvalidAdminRoleError at readback
   * instead of handing an unknown role to authorization. */
  resolveApiToken(token: string): { role: AdminRole; tenant: string; name: string } | undefined {
    const row = this.db
      .prepare("SELECT name, role, tenant, revoked_at FROM api_tokens WHERE token_hash = ?")
      .get(hashToken(token)) as (ApiTokenInfo & { name: string }) | undefined;
    if (!row || row.revoked_at) return undefined;
    return { role: assertAdminRole(row.role), tenant: row.tenant, name: row.name };
  }
}
