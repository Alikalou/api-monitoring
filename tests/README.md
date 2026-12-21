# Persistence integration tests

Requires Node.js (supporting `--env-file`), npm and Docker Compose with a local Docker engine.

From the project root, copy `.env.test.example` to `.env.test` and set a disposable value for `PGPASSWORD`. The resulting file is ignored by Git. Then run:

```sh
npm ci
docker compose --env-file .env.test -p api-monitoring-test up -d --wait
npm run test:integration
```

The existing Compose configuration starts PostgreSQL 16 in a separate Compose project with its own volume and default host port 15433. The test runner verifies the database name and local host, applies the existing migrations in a separate Node process, and resets both persistence tables before each test and after the suite. **Only use the disposable database `api_monitoring_test` for this command.** Do not run multiple copies of the tests against the same database concurrently.

If you have exported PostgreSQL environment variables into your shell, clear them before running these commands; shell variables can override the test file. No changes to your normal `.env` are required.

Stop the test database (retaining its test-only volume):

```sh
docker compose --env-file .env.test -p api-monitoring-test down
```

Tests use Node's built-in test runner and assertion library. They cover both repositories, relevant PostgreSQL constraints, history queries and execution transaction commit/rollback. Atomic updates of endpoint operational health and execution results together are outside this suite until the corresponding operational health persistence operation is implemented.
