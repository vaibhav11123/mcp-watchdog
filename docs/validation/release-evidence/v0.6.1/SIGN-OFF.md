# Release sign-off — v0.6.1

**Status:** READY

**Scope:** Documentation-only patch. Changes: version bump to `0.6.1` (`package.json`, `package-lock.json`, Guard server identity strings in `packages/probe-core/src/guard/catalogGuard.ts`), CHANGELOG entry, and a corrected test path in `WALKTHROUGH.md` and the `[0.6.0]` CHANGELOG entry. No runtime, UI, or command changes.

**Live EH / screenshot sign-off:** SKIPPED. Reason: no runtime or UI change since `v0.6.0`, which passed V1–V3 and E2E-MONITOR-01 / E2E-GUARD-01.

**Automated gates (local, on `release/0.6.1`):**

- `npm test` (compile, build, lint, format:check, test:unit, smoke, integration)
- `npm run verify-walkthrough`
- `npx @vscode/vsce package` and `vsce ls` (no `test/`, `local.md`, `launch/`, or `.agents/` paths)
- `bash scripts/check-no-secrets.sh`

**Post-merge gates:** GitHub `CI` must be green on the release commit before the tag is pushed.
