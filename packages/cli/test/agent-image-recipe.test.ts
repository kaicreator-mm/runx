/**
 * AgentImageRecipeSchema lane tests (#847 P1-A): the historical Alpine/AppImage
 * lane keeps parsing unchanged; the new Ubuntu-minimal/DEB glibc lane pins its
 * own base/artifact shapes; lanes are mutually exclusive and packaging kinds
 * cannot cross lanes. Mirrors the driver-level gates in
 * scripts/image/agent-zcode-build.mjs selftest without duplicating plan output.
 */
import { describe, expect, it } from "vitest";
import {
  AgentImageRecipeSchema,
  buildAgentImageRevision,
  assertQcow2VirtualSize,
  type AgentImageRecipe,
} from "../src/agent-image-recipe.ts";

const alpineRecipe = {
  recipe_id: "a01-zcode-alpine",
  alpine_base: {
    version: "3.21.0-x86_64-uefi-cloudinit-r0",
    url: "https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2",
    trusted_sha512: "a".repeat(128),
    publisher_key_fingerprint: "F26ADFADBAE702EF7AF637459DA7EF23BFFCDF22",
    publisher_key_file: "scripts/image/trust/alpine-cloud-release-key.asc",
  },
  node: {
    version: "24.21.0",
    sha256: "b".repeat(64),
    checksum_source: "https://nodejs.org/dist/v24.21.0/SHASUMS256.txt",
  },
  zcode: {
    kind: "appimage",
    arch: "x86_64",
    version: "3.16.3",
    url: "https://cdn-zcode.z.ai/zcode/electron/releases/3.16.3/linux-x64/ZCode-3.16.3-linux-x64.AppImage",
    sha256: "c".repeat(64),
    checksum_source: "fixture digest",
  },
  qcow2_virtual_max_gib: 3,
  import_disk_gib: 5,
};

const ubuntuRecipe = {
  recipe_id: "a01-zcode-ubuntu-deb",
  ubuntu_base: {
    version: "24.04-release-20261105",
    url: "https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261105/ubuntu-24.04-minimal-cloudimg-amd64.img",
    trusted_sha256: "d".repeat(64),
    publisher_key_fingerprint: "D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81",
    publisher_key_file: "scripts/image/trust/ubuntu-cloud-image-signing-key.asc",
  },
  node: {
    version: "24.21.0",
    sha256: "fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6",
    checksum_source: "https://nodejs.org/dist/v24.21.0/SHASUMS256.txt",
  },
  zcode: {
    kind: "deb",
    arch: "x86_64",
    version: "3.16.3",
    url: "https://cdn-zcode.z.ai/zcode/electron/releases/3.16.3/linux-x64/ZCode-3.16.3-linux-x64.deb",
    sha256: "e".repeat(64),
    checksum_source: "measured at verified download",
  },
  qcow2_virtual_max_gib: 3,
  import_disk_gib: 5,
};

describe("AgentImageRecipeSchema build lanes (#847 P1-A)", () => {
  it("keeps the historical Alpine/AppImage lane parsing unchanged", () => {
    const parsed = AgentImageRecipeSchema.parse(alpineRecipe);
    expect(parsed.alpine_base?.version).toBe("3.21.0-x86_64-uefi-cloudinit-r0");
    expect(parsed.ubuntu_base).toBeUndefined();
    expect(parsed.zcode.kind).toBe("appimage");
  });

  it("parses the Ubuntu-minimal/DEB glibc lane with the collected pins", () => {
    const parsed = AgentImageRecipeSchema.parse(ubuntuRecipe);
    expect(parsed.ubuntu_base?.version).toBe("24.04-release-20261105");
    expect(parsed.alpine_base).toBeUndefined();
    expect(parsed.zcode.kind).toBe("deb");
    expect(parsed.zcode.arch).toBe("x86_64");
  });

  it("rejects pinning both lanes at once", () => {
    const both = { ...structuredClone(ubuntuRecipe), alpine_base: alpineRecipe.alpine_base };
    expect(AgentImageRecipeSchema.safeParse(both).success).toBe(false);
  });

  it("rejects a recipe with no base lane", () => {
    const none = structuredClone(ubuntuRecipe);
    // @ts-expect-error intentionally malformed input
    delete none.ubuntu_base;
    expect(AgentImageRecipeSchema.safeParse(none).success).toBe(false);
  });

  it("rejects DEB packaging on the Alpine lane and AppImage packaging on the Ubuntu lane", () => {
    const alpineWithDeb = structuredClone(alpineRecipe);
    (alpineWithDeb.zcode as { kind: string }).kind = "deb";
    (alpineWithDeb.zcode as { url: string }).url = ubuntuRecipe.zcode.url;
    expect(AgentImageRecipeSchema.safeParse(alpineWithDeb).success).toBe(false);

    const ubuntuWithAppImage = structuredClone(ubuntuRecipe);
    (ubuntuWithAppImage.zcode as { kind: string }).kind = "appimage";
    (ubuntuWithAppImage.zcode as { url: string }).url = alpineRecipe.zcode.url;
    expect(AgentImageRecipeSchema.safeParse(ubuntuWithAppImage).success).toBe(false);
  });

  it("rejects a DEB pin whose URL does not match the official packaging path", () => {
    const wrongExt = structuredClone(ubuntuRecipe);
    (wrongExt.zcode as { url: string }).url = alpineRecipe.zcode.url;
    expect(AgentImageRecipeSchema.safeParse(wrongExt).success).toBe(false);

    const wrongHost = structuredClone(ubuntuRecipe);
    (wrongHost.zcode as { url: string }).url =
      "https://evil.example/zcode/electron/releases/3.16.3/linux-x64/ZCode-3.16.3-linux-x64.deb";
    expect(AgentImageRecipeSchema.safeParse(wrongHost).success).toBe(false);
  });

  it("rejects a moving (non-dated) Ubuntu base pointer or a non-publisher host", () => {
    const moving = structuredClone(ubuntuRecipe);
    moving.ubuntu_base = {
      ...moving.ubuntu_base,
      url: "https://cloud-images.ubuntu.com/minimal/releases/noble/release/ubuntu-24.04-minimal-cloudimg-amd64.img",
    };
    expect(AgentImageRecipeSchema.safeParse(moving).success).toBe(false);

    const foreign = structuredClone(ubuntuRecipe);
    foreign.ubuntu_base = {
      ...foreign.ubuntu_base,
      url: "https://evil.example/minimal/releases/noble/release-20261105/ubuntu-24.04-minimal-cloudimg-amd64.img",
    };
    expect(AgentImageRecipeSchema.safeParse(foreign).success).toBe(false);
  });

  it("builds a revision record from a consistently-small ubuntu/DEB recipe", () => {
    const recipe = AgentImageRecipeSchema.parse(ubuntuRecipe) as AgentImageRecipe;
    const revision = buildAgentImageRevision({
      recipe,
      qcow2_sha256: "f".repeat(64),
      provider: "aliyun",
      region: "cn-home",
      image_id: "m-ubuntu-deb-r1",
      created_at: "2026-11-10T00:00:00Z",
      attribution: {
        verdict: "consistent_small",
        observed_gib: 5,
        expected_gib: 5,
        snapshot_monthly_cost: null,
        missing_layers: [],
        disk_floor_override: false,
        explanation: "fixture",
      },
    });
    expect(revision.node_agent_version).toContain("zcode 3.16.3");
    expect(revision.notes).toContain("zcode=3.16.3");
    expect(() => assertQcow2VirtualSize(3 * 2 ** 30, recipe)).not.toThrow();
    expect(() => assertQcow2VirtualSize((3.5) * 2 ** 30, recipe)).toThrow();
  });
});
