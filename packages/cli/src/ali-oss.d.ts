/**
 * Ambient declaration for ali-oss 6.23 — a CLI-local copy of the declaration
 * @ecf/storage ships (packages/storage/src/ali-oss.d.ts).
 *
 * The cli tsconfig compiles the imported workspace sources directly (no build
 * step), but ambient d.ts files from other packages are not pulled into this
 * program, so `import OSS from "ali-oss"` inside storage/src/oss.ts would be
 * untyped here. Declared minimal on purpose: oss.ts casts instances to its
 * structural OssClientLike interface where the real typing lives.
 */
declare module "ali-oss" {
  export default class OSS {
    constructor(options: Record<string, unknown>);
  }
}
