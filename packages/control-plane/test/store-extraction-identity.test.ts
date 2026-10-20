/**
 * CQ03A (#563) extraction oracles: the Store records/contract/errors split
 * must be invisible to every consumer.
 *
 * - Each error class has exactly ONE constructor definition (errors.ts);
 *   the sqlite.ts facade and the package index re-export the SAME binding,
 *   so `===` and instanceof hold across every pre-extraction import path.
 * - The Store interface remains the implemented contract of SqliteStore.
 */
import { describe, expect, it } from "vitest";
import {
  EnvironmentStoreError,
  IncompatibleStoreSchemaError,
  ReuseCatalogStoreError,
  RuntimeRevisionStoreError,
  SqliteSingleActiveError,
  SqliteStore,
} from "../src/store/sqlite.ts";
import {
  EnvironmentStoreError as DirectEnvironmentStoreError,
  IncompatibleStoreSchemaError as DirectIncompatibleStoreSchemaError,
  ReuseCatalogStoreError as DirectReuseCatalogStoreError,
  RuntimeRevisionStoreError as DirectRuntimeRevisionStoreError,
  SqliteSingleActiveError as DirectSqliteSingleActiveError,
} from "../src/store/errors.ts";
import {
  IncompatibleStoreSchemaError as IndexIncompatibleStoreSchemaError,
  SqliteSingleActiveError as IndexSqliteSingleActiveError,
  SqliteStore as IndexSqliteStore,
} from "../src/index.ts";
import { RuntimeRevisionStoreError as RevisionsRuntimeRevisionStoreError } from "../src/runtime-revisions.ts";
import type { Store } from "../src/store/store-contract.ts";

describe("CQ03A store extraction identity oracles", () => {
  it("each error class is one constructor shared by facade, errors.ts, index and service re-exports", () => {
    expect(EnvironmentStoreError).toBe(DirectEnvironmentStoreError);
    expect(IncompatibleStoreSchemaError).toBe(DirectIncompatibleStoreSchemaError);
    expect(ReuseCatalogStoreError).toBe(DirectReuseCatalogStoreError);
    expect(RuntimeRevisionStoreError).toBe(DirectRuntimeRevisionStoreError);
    expect(SqliteSingleActiveError).toBe(DirectSqliteSingleActiveError);
    expect(IndexIncompatibleStoreSchemaError).toBe(DirectIncompatibleStoreSchemaError);
    expect(IndexSqliteSingleActiveError).toBe(DirectSqliteSingleActiveError);
    expect(IndexSqliteStore).toBe(SqliteStore);
    expect(RevisionsRuntimeRevisionStoreError).toBe(DirectRuntimeRevisionStoreError);
  });

  it("instanceof holds across import paths and error payloads are unchanged", () => {
    const viaFacade = new EnvironmentStoreError("validation", "boom");
    expect(viaFacade).toBeInstanceOf(DirectEnvironmentStoreError);
    expect(viaFacade.code).toBe("validation");
    const viaDirect = new DirectSqliteSingleActiveError("db path", 5, "busy");
    expect(viaDirect).toBeInstanceOf(SqliteSingleActiveError);
    expect(viaDirect.sqliteErrcode).toBe(5);
    const schema = new IndexIncompatibleStoreSchemaError(9, 3);
    expect(schema).toBeInstanceOf(DirectIncompatibleStoreSchemaError);
    expect(schema.persistedVersion).toBe(9);
    expect(schema.supportedVersion).toBe(3);
    expect(schema.message).toBe("control-plane schema 9 is newer than supported 3");
  });

  it("SqliteStore still satisfies the Store contract and owns the database lifecycle", () => {
    const store: Store = new SqliteStore(":memory:");
    store.close();
  });
});
