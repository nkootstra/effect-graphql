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
| `pnpm run typecheck` | Checks the library, its type contracts, the examples and the scripts |
| `pnpm run test` | Runs all tests |
| `pnpm run build` | Builds ESM and declarations into `packages/graphql/dist` |
| `pnpm run check:native-effect` | Checks that the library stays a native Effect library |
| `pnpm run check:coverage` | Runs the conformance cases and compares them with the list of rules |
| `pnpm run check:docs` | Builds the library, compiles every TypeScript block of the documents with it, and runs the blocks whose output is shown |
| `pnpm run check:package` | Packs the library, inspects the archive, and uses it from a new project and from a copy of each example. Needs the npm registry, and Node 22.19 or later in the 22 line |
| `pnpm run check` | Runs all of the above |
| `pnpm run measure` | Measures the library and compares the result with its budgets. Needs Node 22.19 or later in the 22 line, and is not part of `check` |
| `pnpm run nightly` | Compares the library, the pinned GraphQL.js and its newest commit. Needs the network, and is not part of `check` |

## Commit messages

A commit has a [conventional subject](https://www.conventionalcommits.org/en/v1.0.0/), a blank line, and a body that starts with a [labeled comment](https://conventionalcomments.org/):

```text
fix(execution): preserve the alias when a list item fails

issue (blocking): A nested failure exposed the schema name instead of the response key.
```

More paragraphs and `BREAKING CHANGE:` footers may follow. `scripts/check-message.mjs` lists the accepted types and labels. CI checks every commit of a pull request, because a local hook can be skipped.

**Merge pull requests with "Squash and merge", and write the message yourself.** `main` accepts nothing else. A squash merge is one commit that GitHub signs. GitHub's default message for it does not follow the policy, and CI only sees it after the merge, so write it to a file and check that first:

```sh
node scripts/check-message.mjs /tmp/message.txt &&
  tail -n +3 /tmp/message.txt > /tmp/message-body.txt &&
  gh pr merge <number> --squash --match-head-commit <reviewed commit> \
    --subject "$(head -n 1 /tmp/message.txt)" --body-file /tmp/message-body.txt
```

## Measurements

`pnpm run measure` compiles, checks and runs a few fixed schemas and operations, also over HTTP and with interruptions. It fails when a result is over its budget in `packages/graphql/test/measure/budgets.json`:

- **Reads of the backend and fibers that are left** are the same on every machine, so they have to be exactly as in the budgets. Fewer reads fail too, because that can mean that requests share a loader. When batches really got better, change the budget.
- **The heap** may grow by 5 MB in thousands of requests, because V8 is not exact. Something of 600 bytes that stays for each request adds more, or of 6 kB for each operation that is interrupted while it waits.
- **Growth**: a document of 8 times the size may take 20 times as long to check, and a list of 40 times the length 100 times as long to run. They needed 9 and 42 times. A larger result means that work grows faster than its input.
- **Times** depend on the machine. The fastest run counts, because other programs disturb it least. The budgets are at least four times what a busy laptop needed, or twice for the fields that wait, so they only find a large change. To compare two versions, run both on the same quiet machine.

These are the numbers behind the budgets, in milliseconds, on an Apple M1 Pro with 10 cores and 16 GB, macOS 27, Node 22.23.4 and Effect 4.2.3. Other programs kept the machine busy.

| What | First | Fastest | p50 | p95 | Batches and keys |
|---|---|---|---|---|---|
| Compile 100 types with 1,000 fields | 2.9 | 1.1 | 1.3 | 4.8 | |
| Parse and check a document with 1,000 fields | 15 | 2.3 | 2.9 | 6.1 | |
| Parse and check a document with 8,000 fields, over the default limits | 23 | 22 | 24 | 53 | |
| Run a prepared operation, 100 objects | 7.1 | 0.62 | 0.70 | 1.5 | |
| Run a prepared operation, 1,000 objects | 9.7 | 7.0 | 7.7 | 8.6 | |
| Run a prepared operation, 40,000 objects, over the default limits | 318 | 300 | 339 | 405 | |
| 1,000 objects that need 50 keys | 53 | 32 | 37 | 51 | 4 and 50 |
| 100 objects, each with a `@defer` | 416 | 7.1 | 45 | 184 | 4 and 50 |
| 1,000 objects with `@stream`, of which 10 come first | 7.4 | 1.7 | 9.5 | 139 | |
| 100 fields that wait 20 ms, 16 at a time | 152 | 146 | 157 | 196 | |
| Interrupt an operation of 1,000 fields, 16 of them running | 18 | 5.4 | 7.1 | 15 | |
| A request over HTTP, 10 objects | 48 | 0.84 | 1.3 | 2.5 | 1 and 10 |
| The same request from a client that accepts parts | 5.4 | 1.1 | 4.8 | 78 | 1 and 10 |

The three rows about parts were measured on another day, when the machine was much busier. The other request over HTTP needed 1.2 ms at least then. So a document without `@defer` and `@stream` costs about the same for a client that accepts parts. A test also counts that it starts no more fibers.

After thousands of requests of each kind, no fiber was left and the heap had grown by less than 2 MB. The kinds are requests that succeed, with and without HTTP or with 1,000 fields that have arguments, that are refused, whose resolver fails, that are interrupted while they wait or during a batch, and that have a response in parts, also when the client leaves after the first one. The heap was about 250 MB at most at the end of a round, before garbage collection. The numbers describe one machine, so do not use them to compare the library with another one.

## Comparing the behavior of two builds

Compare what a change of the engine does with what the build before it does. This says nothing about speed:

```sh
node packages/graphql/test/compare-behavior/run.ts <old dist> <new dist> [seed] [number of random cases] [start of the names]
```

Each argument is a directory with the `index.js` of a build, which loads the Effect of its own package. The command runs the same schemas, documents and data with both, and fails when they differ in the data, the errors, the order in which values are read, the resolvers that run and how many of them at once, the logs, the spans or the counted work. Some of these are no promise of the library, such as the order of errors from fields that run at the same time. So a difference is a reason to look, and the tests in `packages/graphql/test/contracts` say what has to stay. The command is not part of `check`, because it needs two builds and some minutes. Each request runs twice, apart from subscriptions and requests that share an operation: in a fiber of its own, and in that of its caller, which shows what a resolver leaves running after `execute` returns. The second one has `(direct)` at the end of its name. The last argument leaves out all cases whose name does not start with it, such as `changes`, where one field changes a list that another returned, or `together`, where two requests share a prepared operation.

A change of `packages/graphql/src/internal/scan.ts`, of the rules named at the top of that file, or of the turns in `execution.ts` (`takeTurn`, `release`) needs this comparison. The contract tests hold some of these rules only in part, such as the number of selections from which an object is not scanned. That a scan looks at the depth is in none of them, because it only decides when something is read. So it can change the order of errors, and what still runs or is reported before a failure or the limit ends it, which the library does not promise.

"No difference" says nothing about what the cases do not have:

- loaders and batches, services and layers, interfaces, and errors of your own such as `NotAllowed`;
- HTTP, subscriptions with more than two events, and more than two requests at the same time;
- the attributes and the status of spans, metrics, memory and time;
- the errors and logs of an interrupted request. For such a request it compares the first part of what happened before the interruption, when that comes in a getter, whether the resolvers were released, and whether the operation still works.

## Native Effect rules

Library code in `packages/graphql/src`:

- imports only `effect` and its own files. GraphQL.js may be used to compare results in tests, never by the library.
- does not start a runtime, detach a fiber, replace a scheduler, or convert between Promise and Effect. The application owns the runtime.
- does not use `any`, `async`, timers or Node globals.
- keeps typed errors and required services visible in public types.

`check:native-effect` enforces this on resolved symbols, on the module graph and on the built package, and then runs the type and behavior contracts. The rules are in `scripts/native-effect/rules.ts`. There is no way to exempt a line. A change that needs an exception must change the rule itself, and state its reason, owner and end date for review.

The check cannot judge meaning. Reviewers still look for unneeded async boundaries, unsafe casts and hand-written replacements for Effect primitives.

The code in `examples` shows how an application uses the library, so a file there may start a runtime and use a platform package. Such a package is a dependency of the example and never of the library.

The files in `scripts` are plain Node programs. They start processes and read files, and they must keep working when the library or Effect is broken, so they do not use Effect.

## Tests

A test must fail when the behavior it names breaks. Break the code, see the test fail, and then restore the code. Do not change an expected value, skip a test, mark it with `it.fails` or add a delay to get a passing run. Name a check "harness only" while the feature it will cover does not exist.

### Code in the documents

`check:docs` reads the Markdown files in the root, those in `docs`, and the READMEs of the library and the examples. It uses the `tsconfig.json` of the package README, and also checks every link to a file or a heading of this repository.

- **Each `ts` block is a module of its own.** It imports what it uses, as the reader has to do.
- **A block that others import has its name in the first line,** such as `// schema.ts`. Blocks of the same document can then import `./schema.ts`. The package README and the pages in `docs` build one application, so they can import the files of each other too. Link to the page that shows the file, and add it to the table in [docs/README.md](docs/README.md).
- **A block with a name such as `schema.test.ts` is a test,** and the check runs it with Vitest.
- **The package README is also shown on npm,** so a link in it to another file has to be the whole address on GitHub.
- **A function that the reader has to write** is a `declare const` with a comment that says so. Write it out when the example runs.
- **Write "This prints:" right before the output of a program.** The check then runs the program and compares. It refuses an output after a `ts` block, or after a command such as `node main.ts`, without that line, because nothing would check it. A GraphQL request after a program is no output. It does not run other commands. `check:package` does that for the first server of the package README and for the examples.
- **Write TypeScript in a `ts` block,** also when it is short. Every block needs a language that the check knows, and starts at the beginning of its line, also below a list. There is no way to exempt a `ts` block that the reader sees.

### Conformance cases

`test/conformance/corpus` holds the GraphQL cases and `test/conformance/http/cases.ts` the HTTP cases. Write the expected result from the specification, never from what an engine returned. A case keeps its ID forever.

`test/conformance/coverage.json` lists every normative section of both specifications, the capability it belongs to, and its cases. `check:coverage` fails when a case has no section, did not run or was removed. It finds removed cases only when `BASE_SHA` names the commit to compare with, as in CI. To remove a rule or a case, add its ID and a reason to `retired`. A case runs with the library itself when its schema can be declared with the public API. If a case needs a feature that the library does not have, list it in `outside` with the error that names the feature. `check:coverage` then checks that the library refuses the document, or that the test adapter cannot declare the schema with the public API. A capability is `partial` when some of its cases pass, and `supported` only when each of its sections has a case and all of them pass. The HTTP cases run with a fixture server and with the route of the library, and every one of them has to pass. Say in `level` whether the specification requires (`must`) or recommends (`should`) what a case expects, or whether it is our own choice (`policy`), and keep the table in [docs/http.md](docs/http.md#what-a-client-gets) the same. After a change, copy the printed table to [SUPPORT.md](SUPPORT.md).

GraphQL.js is pinned as a second opinion. If it disagrees with a case, the specification decides. Record the difference in `test/conformance/reference/exceptions.json`, for one case and one version, with an owner and an expiry date. The exception also holds a digest of the case. When you edit that case, check that GraphQL.js still breaks the rule in it before you update the digest. The library itself gets no exceptions.

`test/conformance/generated.ts` makes requests from a seed. They have no expected result, so the library and GraphQL.js have to agree about them, apart from what `agreement.ts` says that the specification leaves open. All locations of an execution error, the place of a syntax error and the wrong variables have to be the same too. That is stricter than the specification, so a new difference in them can also be a valid change upstream. The tests use a fixed seed and the nightly comparison a new one. When it finds a difference, decide from the specification who is right, and add a case to the corpus. The report has the command that repeats the comparison.

`test/conformance/incremental.ts` reads responses in parts, for the [proposal](https://github.com/graphql/graphql-spec/pull/1110) for `@defer` and `@stream`. It checks that the payloads follow the protocol, puts them together, and compares the result with what is possible. Engines may divide the same response differently, so it never compares payloads. With `execute` the library gives one complete result for the same requests, which has to be possible too. `executeIncrementally` sends the parts of `@defer` and `@stream`. It ignores a `@stream` whose list can belong below the place of a part, which the proposal allows, because some clients lose the items there. GraphQL.js then runs the same document without that one, and the two have to divide the response alike: the same fields and at least as many items come first, and the same parts later, apart from some that bring nothing. That leaves out the documents with a `@stream` that the library ignores for some objects only. A negative `initialCount` is an error only when the response may come in parts. Without an active `@defer`, the result has to be the one of `execute`.

The nightly comparison also makes requests that ask for parts, and compares them with the pinned GraphQL.js. Two engines can both be right and still divide a response differently: when two parts ask for the same field, it may come with either of them. GraphQL.js 17.2.0 also loses a part below such a field when the first of the two fails. When they differ, also in only the fields that a part brings, `test/conformance/deliveries.ts` decides whether that is the reason. It uses what GraphQL.js gives for each `@defer` of the document when that one has no others beside it. Then a part of the library has to belong to one `@defer`, with its label and its place, and may only bring fields that it asks for. It may only fail when that `@defer` fails, or when GraphQL.js has as many failed parts with that label and place. No part that somebody still waits for may be missing. The report names every response that differs and is still right. Most of these have only an extra part that brings nothing. Anything else is a difference. It does not see parts that bring nothing and that the document does not ask for, parts that are announced or completed at a wrong moment, or a `@stream` that the library ignores without a need, beside a `@defer`. Other tests hold these.

Every night a workflow builds the newest GraphQL.js commit and runs the same cases with it. It does not block pull requests. To repeat a run, use the command in its report. It checks out the same commit of this repository and sets `UPSTREAM_SHA`. A difference is a reason to read the upstream change, not to change an expected result. When the run warns that a specification published a new edition, a maintainer opens an issue to review its changed rules, the cases, the migration and the compatibility.

## Changesets and releases

A change that users receive needs a changeset. Run `pnpm exec changeset`, choose the version step, and describe what changes, who is affected and how to migrate. Changes to tests, scripts or documentation outside the package need none, and neither does a change of only `devDependencies` in its `package.json`; say so in the pull request. If another change to the package has no effect for users, run `pnpm exec changeset --empty` and write the reason in that file.

A release has its own pull request, with only the result of `pnpm exec changeset version`. `check:changeset` repeats that command on the base and compares every file. The first beta also needs `pnpm exec changeset pre enter beta` before that command, and the first stable release `pnpm exec changeset pre exit`.

Before 1.0.0, a patch release is a compatible fix. A minor release adds features or breaks something, with migration notes. A beta gets the npm tag `beta`, a release candidate `rc`, and only a stable version `latest`.

**Publishing is disabled.** The `Publish` workflow builds and verifies an archive, and stops there. `scripts/release/policy.json` lists the versions and tags that may be published. Enabling it is a reviewed change that maintainers make for a real release, after they set up the protected `npm` environment and trusted publishing on npm. There is no npm token in this repository, and none may be added.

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
