# Contributing

## Setup

```sh
pnpm install
pnpm run setup:hooks
```

The second command enables the commit message hook. If you already use local hooks, call `node scripts/check-message.mjs "$1"` from your own `commit-msg` hook instead.

| Command | What it does |
|---|---|
| `pnpm run lint` | Lints everything |
| `pnpm run typecheck` | Checks the library, its type contracts and the scripts |
| `pnpm run test` | Runs all tests |
| `pnpm run build` | Builds ESM and declarations into `packages/graphql/dist` |
| `pnpm run check:native-effect` | Checks that the library stays a native Effect library |
| `pnpm run check:package` | Packs the library, inspects the archive and uses it from a new project. Needs the npm registry |
| `pnpm run check` | Runs all of the above |

## Commit messages

A commit has a [conventional subject](https://www.conventionalcommits.org/en/v1.0.0/), a blank line, and a body that starts with a [labeled comment](https://conventionalcomments.org/):

```text
fix(execution): preserve the alias when a list item fails

issue (blocking): A nested failure exposed the schema name instead of the response key.
```

More paragraphs and `BREAKING CHANGE:` footers may follow. `scripts/check-message.mjs` lists the accepted types and labels. CI checks every commit of a pull request, because a local hook can be skipped.

**Merge pull requests with "Rebase and merge".** It keeps the checked messages. GitHub's merge commits, and its default squash messages, do not follow the policy.

## Native Effect rules

Library code in `packages/graphql/src`:

- imports only `effect` and its own files. GraphQL.js may be used to compare results in tests, never by the library.
- does not start a runtime, detach a fiber, replace a scheduler, or convert between Promise and Effect. The application owns the runtime.
- does not use `any`, `async`, timers or Node globals.
- keeps typed errors and required services visible in public types.

`check:native-effect` enforces this on resolved symbols, on the module graph and on the built package, and then runs the type and behavior contracts. The rules are in `scripts/native-effect/rules.ts`. There is no way to exempt a line. A change that needs an exception must change the rule itself, and state its reason, owner and end date for review.

The check cannot judge meaning. Reviewers still look for unneeded async boundaries, unsafe casts and hand-written replacements for Effect primitives.

The files in `scripts` are plain Node programs. They start processes and read files, and they must keep working when the library or Effect is broken, so they do not use Effect.

## Tests

A test must fail when the behavior it names breaks. Break the code, see the test fail, and then restore the code. Do not change an expected value, skip a test or add a delay to get a passing run. Name a check "harness only" while the feature it will cover does not exist.

## Opening a pull request

Maintainers and automated agents open every pull request with `pr:create`, including drafts, documentation and release changes:

```sh
pnpm run pr:create --title "feat: add a field" --body-file /tmp/body.md --review /tmp/review.md
```

Keep both files outside the working tree, which has to be clean.

Have someone who did not write the change review the full diff first. Their review file names the commits they read:

```text
Head: <full SHA of your commit>
Base: <full SHA of origin/main>
Blocking findings: none

A short finding for each boundary the change touches: runtime ownership,
interruption, typed errors, required services.
```

The command stops before it pushes or creates anything if you are not signed in to `gh`, the working tree is dirty, the branch is behind its base, the base moves during the check, a commit message is invalid, the review covers another commit, or `check:native-effect` fails. It stores its evidence in the Git directory and adds a summary and the review to the pull request. Run `check:native-effect` again after every later change.

You can also open a pull request from a fork through GitHub. CI runs the same checks, and `graphql-conformance` must pass before a merge.
