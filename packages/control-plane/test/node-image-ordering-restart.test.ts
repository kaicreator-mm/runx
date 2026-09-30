/**
 * D002 review repair (#56): equal-created_at revisions with no active pin must
 * resolve the same provider image before and after a file-backed restart.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeHarness, makeNodeImage, makeOffer, makeSpec } from "./fakes.ts";

const SAME_CREATED_AT = "2026-09-29T03:00:00Z";
const tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "ecf-d002-order-"));
  tempDirs.push(dir);
  return join(dir, "ecf.sqlite");
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("D002 restart-stable NodeImage ordering", () => {
  it("equal-created_at + null active keeps refFor and scheduler selection stable across reopen", async () => {
    const db = tempDbPath();
    const revZ = makeNodeImage({
      revision_id: "ni-z",
      created_at: SAME_CREATED_AT,
      images: [{ provider: "aliyun", region: "cn-home", image_id: "m-z" }],
    });
    const revA = makeNodeImage({
      revision_id: "ni-a",
      created_at: SAME_CREATED_AT,
      images: [{ provider: "aliyun", region: "cn-home", image_id: "m-a" }],
    });

    const h1 = makeHarness({ dbPath: db, nodeImages: [revZ] });
    expect(h1.cp.nodeImages.activeRevisionId()).toBeNull();

    // Non-activating runtime registration previously preserved insertion order
    // for equal timestamps, while SQLite reopen used revision_id ASC.
    h1.cp.nodeImages.register(revA, false);
    expect(h1.cp.nodeImages.activeRevisionId()).toBeNull();
    expect(h1.cp.nodeImages.list().map((r) => r.revision_id)).toEqual(["ni-a", "ni-z"]);
    expect(h1.cp.nodeImages.refFor("aliyun", "cn-home")).toEqual({
      revision_id: "ni-a",
      provider_image_id: "m-a",
    });
    await h1.cp.close();

    const h2 = makeHarness({ dbPath: db, nodeImages: [revZ] });
    expect(h2.cp.nodeImages.activeRevisionId()).toBeNull();
    expect(h2.cp.nodeImages.list().map((r) => r.revision_id)).toEqual(["ni-a", "ni-z"]);
    expect(h2.cp.nodeImages.refFor("aliyun", "cn-home")).toEqual({
      revision_id: "ni-a",
      provider_image_id: "m-a",
    });

    h2.offerEngine.offers.push(makeOffer());
    const job = h2.jobs.submit(makeSpec()).job;
    const outcomes = await h2.scheduler.tick();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.status).toBe("placed");

    const ev = h2.evidence.requireLatestForJob(job.job_id);
    expect(ev.decision.node_image_revision).toBe("ni-a");
    expect(h2.engine.callsOf("acquire")[0]?.spec?.node_image?.provider_image_id).toBe("m-a");
    await h2.cp.close();
  });
});
