# Testing

Routine tests use disposable data roots, local Git repositories, and inert providers. Live tests require an explicit opt-in and have separate setup instructions.

## Commands and suite ownership

| Command                    | Scope                                                         |
| -------------------------- | ------------------------------------------------------------- |
| `npm run format:check`     | Check formatting across maintained source, config, and docs   |
| `npm run format`           | Automatically format source code with Prettier                |
| `npm run lint`             | ESLint, type-only imports and React hook rules                |
| `npm run typecheck`        | TypeScript typechecking (`tsc --noEmit`)                      |
| `npm test`                 | Unit and component regressions (`unit` project)               |
| `npm run test:integration` | Integration tests for Viber sessions, workspaces, and runtime |
| `npm run test:security`    | Deterministic sandbox, ownership, persistence and Git safety  |
| `npm run verify`           | Formatting, lint, all test suites, typecheck and build        |

`vitest.config.ts` declares three named test projects:

- `unit`: Core, provider, scheduling, renderer, and tooling tests under `tests/unit/`.
- `integration`: Computer, provider, storage, Team, Viber, and workspace tests under `tests/integration/`.
- `security`: Filesystem isolation, sandbox manifests, redaction, and Git safety tests under `tests/security/`.

Reusable fixtures live in `tests/helpers/`. Integration tests set up a disposable home for each test. The worker limit is two.

Run a relevant test file during iteration without selecting an entire suite:

```bash
npm test -- tests/unit/core/domain.test.ts
npm run test:integration -- tests/integration/vibers/viber-sessions.test.ts
npm run test:security -- tests/security/workspace.test.ts
```

## What different changes require

- Display helpers and UI components: affected unit/UI tests, types, lint and formatting.
- Viber lifecycle, continuity, and session handling: affected unit and integration tests.
- Git, ownership, sandbox or storage cleanup: affected security and integration tests.
- SQLite persistence: migration fixtures, foreign-key consistency, and recovery tests. Preserve the upgrade path for existing data roots.

## CI Workflows

| Workflow                    | Checks                                           |
| --------------------------- | ------------------------------------------------ |
| `quality.yml`               | Formatting, ESLint, and typecheck                |
| `tests.yml`                 | Unit, integration, and security suites           |
| `build.yml`                 | Production build                                 |
| `shared-computer-smoke.yml` | Shared Computer against real Docker and Chromium |

The Shared Computer smoke test can also run locally with a reachable Docker daemon.

```bash
VIBESTAR_DOCKER_TEST=1 npm run test:integration -- tests/integration/computers/computer-docker.test.ts
```

With Chrome and OpenSSL installed, run the browser handoff smoke test against its local HTTPS fixture.

```bash
VIBESTAR_REAL_BROWSER=1 npm run test:integration -- tests/integration/computers/native-browser-live.test.ts
```

See [Development](development.md) for provider smoke tests that require sign-in.
