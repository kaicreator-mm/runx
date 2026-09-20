/**
 * Minimal ambient declaration for ali-oss 6.23 (the package ships no bundled
 * types and @types/ali-oss is not installed in this workspace; adding deps is
 * forbidden). Only the constructor is declared — defaultOssClientFactory in
 * oss.ts casts the instance to the structural OssClientLike interface, so the
 * real API surface we rely on is documented and type-checked there instead.
 */
declare module "ali-oss" {
  export default class OSS {
    constructor(options: Record<string, unknown>);
  }
}
