# S001 Review Checklist

Bind review to exact PR HEAD and JIT base `111ba81e9a62cdf1347888fe8ce8ccab901350d7`.

- [ ] No reusable/default privileged credential remains.
- [ ] Fresh DB without explicit non-empty bootstrap password fails before listener readiness and creates no admin.
- [ ] Explicit bootstrap creates exactly one admin and persists only salted scrypt hash.
- [ ] Existing initialized DB restarts without bootstrap secret and does not rerun bootstrap.
- [ ] `/login` HTML never contains bootstrap plaintext.
- [ ] CLI stdout/stderr/help/docs do not print or advertise `admin/admin` or the supplied secret value.
- [ ] Non-loopback bind has no fail-open exception.
- [ ] Sessions, CSRF, RBAC, password change and API-token behavior are preserved.
- [ ] No new secret manager/password-reset/general auth redesign entered scope.
- [ ] Focused admin/CLI tests and typechecks pass or unrelated exact-base failures are proven.
- [ ] Full regression introduces no new failures.
- [ ] Security review is REQUIRED before merge.
