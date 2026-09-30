# D001 Review Checklist

Review is REQUIRED and must be Fresh Independent.

Verify at exact PR HEAD:

- durable ownership authority is Control Plane SQLite Store, not provider memory;
- operation intent is durable before provider allocation;
- Aliyun allocation uses deterministic ClientToken + ECF identity;
- Tencent allocation uses deterministic ClientToken + ECF name/tags;
- ambiguous allocation/restart can rediscover the same EIP without blind reallocation;
- allocation id/association state is persisted when observed;
- cleanup requires positive ownership proof and protects foreign resources;
- public-IP presence alone is never treated as ECF ownership;
- release failure remains retryable and does not claim terminal success;
- already-gone resource converges idempotently;
- same-process behavior remains correct;
- restart-after-association and both crash windows have deterministic tests;
- Store/provider identity conflict fails closed before destructive action;
- no general Lease/provider architecture redesign;
- no D003/N001/N002 scope absorbed;
- focused provider/control-plane/CLI tests PASS;
- full `pnpm typecheck` and `pnpm test` PASS;
- real-provider lifecycle remains assigned to version validation unless explicitly executed here.

P0/P1 findings block merge. Builder must not self-review or self-merge.
