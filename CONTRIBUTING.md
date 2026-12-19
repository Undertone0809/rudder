# Contributing to Rudder

For a focused fix, open a pull request with a specific example of the problem
and how to verify the result. Discuss larger changes in an issue or GitHub
Discussion first so others can weigh in on scope and tradeoffs.

## Find the right place

- [Set up a development instance](doc/engineering/DEVELOPING.md#start-dev).
  Use a separate instance for concurrent work. Preserve existing user data.
- Start with implementation and tests for current behavior. New backend
  business logic belongs in [Rust](doc/engineering/BACKEND_ARCHITECTURE.md).
- Write user guides in [docs/](docs/README.md). Find engineering guidance,
  skill ownership and decision history in the [internal index](doc/README.md).
- For interface changes, follow the [design guide](doc/engineering/DESIGN.md).

## Verify the change

Follow [the repository checks](AGENTS.md#7-verification-before-hand-off).
For docs and skills, check links, frontmatter, examples and the decisions an
Agent would make. Run the relevant validators. For a local code fix, run
focused tests, typechecks and relevant lint or build checks.

For changes to shared contracts, runtime behavior, dependencies or multiple
packages, run the full baseline from the repository root.

```sh
pnpm lint
pnpm -r typecheck
pnpm test:run
pnpm build
```

Exercise new workflows end to end, including a realistic failure or boundary
case. Include screenshots for visible changes and identify the build and test
data. Run `pnpm desktop:verify` for packaged startup, installation, migration,
profile or packaging changes.

## Submit a pull request

Use a working branch and Conventional Commits. Explain the user impact, what
changed, how to reproduce the result, any risks and checks you could not run.
Keep unrelated work separate and respond to review findings.

All changes, including release preparation, enter protected `main` through
a pull request. Wait for the required **Qualification summary** and other
required checks before merging. Direct pushes, force pushes and protection
bypasses are prohibited for contributors, administrators and automation.

## License

New contributions use the project's [Apache-2.0 license](LICENSE).
Keep the [original MIT notice](LICENSES/MIT-PAPERCLIP) for portions derived
from Paperclip. See [NOTICE](NOTICE) for attribution.
