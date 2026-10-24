/**
 * Store error classes (CQ03A extraction from sqlite.ts) — the SINGLE
 * definition site of every store runtime error constructor. Class
 * identity (===) and instanceof are authoritative only because every
 * consumer (sqlite.ts facade, package index, service modules) resolves
 * to these same bindings. Do not redefine or wrap.
 */

export class RuntimeRevisionStoreError extends Error {
  readonly code:
    | "conflict"
    | "not_found"
    | "invalid"
    // K01 (#274) L2 §9 D-REF-01: typed successor-reference release denial —
    // no CP-owned durable retention proof exists in this version, so every
    // release attempt on a bound successor reference fails closed.
    | "reference_release_not_qualified";

  constructor(code: RuntimeRevisionStoreError["code"], message: string) {
    super(message);
    this.name = "RuntimeRevisionStoreError";
    this.code = code;
  }
}


export class EnvironmentStoreError extends Error {
  readonly code: "validation" | "conflict" | "not_found" | "tombstoned" | "incompatible_schema";

  constructor(code: EnvironmentStoreError["code"], message: string) {
    super(message);
    this.name = "EnvironmentStoreError";
    this.code = code;
  }
}


export class ReuseCatalogStoreError extends Error {
  readonly code: "validation" | "conflict" | "not_found" | "invalid_state" | "fence";

  constructor(code: ReuseCatalogStoreError["code"], message: string) {
    super(message);
    this.name = "ReuseCatalogStoreError";
    this.code = code;
  }
}


/**
 * Startup classification for the file-backed single-active admission failure.
 * `single-active / database busy` means another process most likely owns the
 * exclusive lock; it is distinct from path/permission/corruption errors, which
 * surface as the original `node:sqlite` errors (errcode 14/26/8 etc.).
 */
export class SqliteSingleActiveError extends Error {
  readonly sqliteErrcode: number;
  readonly dbPath: string;
  constructor(dbPath: string, sqliteErrcode: number, message: string) {
    super(message);
    this.name = "SqliteSingleActiveError";
    this.dbPath = dbPath;
    this.sqliteErrcode = sqliteErrcode;
  }
}


export class IncompatibleStoreSchemaError extends Error {
  readonly persistedVersion: number;
  readonly supportedVersion: number;
  constructor(persistedVersion: number, supportedVersion: number) {
    super(`control-plane schema ${persistedVersion} is newer than supported ${supportedVersion}`);
    this.name = "IncompatibleStoreSchemaError";
    this.persistedVersion = persistedVersion;
    this.supportedVersion = supportedVersion;
  }
}
