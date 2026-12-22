# Contributing to Valkey Vector Store for n8n

Thank you for contributing. This repository contains an n8n community node that uses Valkey as a vector store. Contributions are welcome from everyone.

## Scope

See the [README](README.md) for this repository's audience and purpose. Contributions that fall outside that scope will be redirected during review.

## Reporting bugs and other issues

Use the [GitHub issue tracker](https://github.com/valkey-io/n8n-valkey/issues) to report bugs, suggest features, ask questions, or track tasks.

Before you create a new issue, search the open and recently closed issues to avoid duplicates.

When you report a bug, include:

- A clear description of the problem
- Steps to reproduce
- Expected vs actual behavior
- Environment details (Node.js version, n8n version, Valkey version, Valkey Search version)

## Getting started

1. **Open an issue first** for new features or behavior changes, and wait for a maintainer to approve it before starting implementation. This avoids wasted work on changes that don't fit the project. Bug fixes, documentation updates, and dependency updates can go straight to a pull request.
2. **Fork the repository** and create a branch from `main`.
3. **Set up a local environment.** You need a running Valkey instance with Valkey Search, for example:

   ```bash
   docker run -d --name valkey -p 6379:6379 valkey/valkey-bundle:9.1.4
   ```

   Install dependencies and build the node:

   ```bash
   npm install
   npm run build
   ```

   `npm install` runs the `prepare` script, which installs the Git hooks (see
   [Git hooks](#git-hooks)).

   Run the checks:

   ```bash
   npm run lint          # ESLint via the n8n node CLI
   npm run format:check  # Prettier
   npm run test:unit     # unit tests
   npm run test:int      # integration tests (needs the Valkey instance above)
   ```

   The integration tests connect to `localhost:6379` by default. Set
   `VALKEY_HOST` and `VALKEY_PORT` (and the other `VALKEY_*` variables) to use
   another server.

   To try the node in a local n8n instance, build it, then link it into n8n's
   custom nodes directory:

   ```bash
   npm run build
   npm link
   mkdir -p ~/.n8n/custom
   cd ~/.n8n/custom && npm link n8n-nodes-valkey-vector-store
   ```

   Restart n8n; the Valkey Vector Store node appears in the node panel.

4. **Make your change**, add or update tests, and sign off every commit (see [DCO](#developer-certificate-of-origin-dco)).
5. **Open a pull request** following the [pull request guidelines](#pull-request-guidelines).

## Git hooks

Git hooks are managed by [Husky](https://typicode.github.io/husky/) and installed
automatically when you run `npm install`:

- **`pre-commit`** runs `npm run lint`, `npm run format:check` and
  `npm run test:unit`. The integration and end-to-end tests run in CI only. Run
  `npm run test:int` yourself against a Valkey instance if you change code that
  talks to the server. To skip the hook for a single commit, use
  `git commit --no-verify`.
- **`commit-msg`** adds the DCO `Signed-off-by` trailer for the committer (the
  identity `git commit -s` uses) when it is missing, then checks the message against [Conventional Commits](https://www.conventionalcommits.org/)
  with commitlint.

## Developer Certificate of Origin (DCO)

All commits **must** include a `Signed-off-by` trailer certifying you have the right to submit the contribution. This is mandatory across all `valkey-io` repositories.

```text
Signed-off-by: Your Name <your.email@example.com>
```

Use `git commit -s` (or `--signoff`) to add this automatically. The `commit-msg` hook
also adds it, for the committer, when it is missing. PRs that fail the DCO check will not be merged.

## Dependencies

`@valkey/valkey-glide` is pinned to the exact version that the vendored `vendor/langchain-valkey-*.tgz` requires. Dependabot ignores glide on purpose, because a glide-only bump installs a second copy under `@langchain/valkey`. Bump glide only together with a new tarball whose glide pin matches, and run `npm run test:int` against a cluster.

## Vendor neutrality

The default setup path must work with self-hosted Valkey with Valkey Search (`valkey/valkey-bundle`) and no cloud account. Managed services that provide Valkey Search are welcome as clearly labeled optional sections. Disclose any affiliation with a vendor whose product you document.

## Pull request guidelines

- One logical change per pull request.
- Link related issues (`Fixes #N` or `Relates to #N`).
- Rebase on `main` before requesting review.
- At least one maintainer approval is required before merge.

## Writing style

- **Be concise** — respect the reader's time
- **Show, don't tell** — working code over lengthy explanations
- **Use consistent terminology** -- "Valkey" (not "Redis"), "Valkey Search" (not "RediSearch")
- **Explain "why"** — briefly explain design choices, not just "what"
- **No vendor lock-in** — keep examples cloud-agnostic; if a cloud service is used, note alternatives
- **Cite quantitative claims** — if you state a performance number, link to the benchmark or methodology. Unsourced claims will be removed in review.

## Commit messages

Commit messages must follow [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<optional scope>): <description>
```

The allowed types are `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `ci`,
`style`, `chore`, and `revert`. For example:

```text
feat(credentials): add TLS option
fix(insert): handle empty metadata
docs: update installation section
```

To write a breaking change, add `!` after the type (or after the scope), for example
`feat(credentials)!: remove the legacy option`. You can also add a `BREAKING CHANGE:`
footer to the commit message.

The pull request title must follow the same format and use the same types. The
`lint-pr-title.yml` workflow checks the title. Pull requests with non-conforming
commit messages or a non-conforming title will fail CI.

Always sign off: `git commit -s`.

## Code of Conduct

This project has adopted the [Amazon Open Source Code of Conduct](https://aws.github.io/code-of-conduct).
For more information see the [Code of Conduct FAQ](https://aws.github.io/code-of-conduct-faq) or contact
opensource-codeofconduct@amazon.com with any additional questions or comments.

## Security issue notifications

See [SECURITY.md](https://github.com/valkey-io/.github/blob/main/SECURITY.md).

## License

All contributions are made under the [BSD 3-Clause License](LICENSE). By submitting a pull request, you agree that your contributions will be licensed under the same terms.

## Community Support and Feedback

We encourage you to join our community to support, share feedback, and ask questions. You can approach us for anything on our Valkey Slack: [Join Valkey Slack](https://join.slack.com/t/valkey-oss-developer/shared_invite/zt-2nxs51chx-EB9hu9Qdch3GMfRcztTSkQ).
