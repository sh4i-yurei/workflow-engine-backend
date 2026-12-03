# Working in this repository

Read [ARCHITECTURE.md](ARCHITECTURE.md) first. It says what each piece is responsible for, what it
depends on, and what each piece must not do.

- **Code** follows the build loop: one item per handoff, tests written first from the handoff's
  test cases, and every change through a pull request that the user merges. Never push to `main`.
- **Never** put a secret in the repository: no password, token, AppRole secret id or key, in code,
  configuration, tests or fixtures. Secrets come only from OpenBao at run time. The repository is
  public, so it also holds no private paths, note references or deployment-specific hostnames.
- **The toolchain is pinned.** TypeScript 6 in strict mode on Node 22, run by Node's type stripping
  and checked with `tsc --noEmit`; StrykerJS 10 for mutation testing; `@dbos-inc/dbos-sdk` 5.7.0,
  TypeBox 1.4.7 and Ajv 8.20.0. Every dependency is pinned to an exact version with the lockfile
  committed, and every CI action is pinned to a commit. Don't move TypeScript to 7, because StrykerJS
  crashes on it.
- **Schema changes** are new numbered migration files applied by the one-shot migration unit as
  `engine_migrate`. Never edit a migration that has merged, and never change the schema from the
  engine's own process.
