# Instructions for coding agents

Follow [CONTRIBUTING.md](CONTRIBUTING.md). In particular:

- Open pull requests only with `pnpm run pr:create`, drafts included. Never call `gh pr create` directly.
- Get a review of the full diff from a reviewer who did not write it, before every pull request.
- Check every Effect API against the installed version in `packages/graphql/node_modules/effect`.
- Never weaken a test or a check to get a passing run.
- Do not add tool or model attribution to commits, pull requests or changelogs.
