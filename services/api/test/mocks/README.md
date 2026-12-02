# Test Mocks

- [`github-releases.ts`](github-releases.ts) contains GitHub release fixtures.
- [`octokit.ts`](octokit.ts) provides shared GitHub client mocks.

Database tests use local D1 through `@cloudflare/vitest-plugin`. The
[Extensions v2 harness](../services/extensions/v2/harness.ts) runs
[migrations](../utils/apply-migrations.ts), resets the database between tests,
and stubs rate-limit and GitHub calls. Use the
[database fixtures](../services/extensions/v2/db-fixtures.ts) to seed or inspect
rows and the [interceptor](../services/extensions/v2/db-interceptor.ts) to
simulate database failures or races.
