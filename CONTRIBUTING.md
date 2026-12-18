# Contributing to TokenWise

## Development setup

Run development commands from a source checkout at the repository root with Node.js 22+. `npm test` and the `e2e` scripts are checkout checks, not commands for an installed plugin directory or tarball.

- `npm test` runs the offline unit and CLI suite. The live endpoint smoke test is opt-in via `TOKENWISE_LIVE=1 npm test`.
- `node e2e/setup.js` is the isolated quick-start acceptance check for setup (being implemented). It uses no real credentials or model requests.
- `node e2e/opencode.js` runs the isolated end-to-end harness. It requires OpenCode 2.5.1 on `PATH`; if OpenChamber 2.10.2 is installed (`openchamber` on `PATH` or `OPENCHAMBER_WEB_ROOT`), it also checks the installed quota routes and `usage.read` adapter. The harness uses loopback mocks and fabricated meter data, with no real credentials or model requests.

## Offline demo

No credentials, network, or live configuration are needed:

```bash
printf '{"prompt":"Summarize the release notes"}\n' | node bin/tokenwise.js route --demo --pretty
```

## Local checks

Before sending changes, run `npm test`; once available, also run `node e2e/setup.js`; and, when OpenCode 2.5.1 is available, run `node e2e/opencode.js`.

Do not commit credentials, tokens, cookies, local config, or state. Keep provider credentials in the server environment and user-owned config outside the repository; `examples/tokenwise.config.json` is a synthetic sample only.

## Release and publishing

Publishing is automated by `.github/workflows/ci.yml` using npm trusted publishing (GitHub Actions OIDC), with no long-lived `NPM_TOKEN` secret.

### CI behavior

- Pull requests and all pushes run the `test` job on Node.js 22 and the current LTS (`lts/*`): `npm test`, then `npm pack --dry-run` as the build artifact check.
- The same job installs OpenCode 2.5.1 hermetically into `$RUNNER_TEMP/opencode` from `@opencode/cli@2.5.1` and runs `node e2e/setup.js` and `node e2e/opencode.js`. If that install fails, both e2e steps are skipped and a notice is written to the job summary.
- Workflows run with `contents: read` by default, a concurrency group per ref, and pinned action commits. Only the `publish` job receives `contents: write` and `id-token: write`.

### Versioning and publishing rules

- **Push to `master`:** compute the base version as `max(package.json version, npm dist-tags.latest)` (a missing package uses `package.json`), then bump the patch: `x.y.(z+1)`. Publish that stable version with `--provenance` and dist-tag `latest`, then create the GitHub release and tag `v<version>` at the triggering commit.
- **Push to `feature/*` or `feat/*`:** compute the same next patch base and publish the prerelease `<nextpatch>-<sanitized-branch>.<run_number>` under a dist-tag derived from the sanitized branch. The dist-tag is never `latest` (it is prefixed with `branch-` if the sanitized name would be `latest` or start with a digit). If the package has no published `latest` version yet, the prerelease publish is skipped with a notice so the first publish cannot accidentally become `latest`. Feature pushes do not create git tags or GitHub releases.
- The publish job writes `repository`, `homepage`, and `bugs` into the workspace `package.json` from `GITHUB_SERVER_URL` and `GITHUB_REPOSITORY` (failing fast if `GITHUB_REPOSITORY` is missing), so the published package's `repository.url` matches the GitHub repository required by trusted publishing. The checked-in `package.json` already points at `github.com/cdemi/TokenWise`; a fork publishes with its own repository metadata.
- The workflow does not commit version bumps back to `master`, so publishing cannot retrigger itself in a loop. The version is applied to the workspace `package.json` only for the published tarball; the release tag points at the triggering commit.
- Branch names and versions are passed to shell steps through `env`, never interpolated directly into `run` scripts.

### One-time npm trusted publisher setup

Before the first automated publish, the package owner must configure npm:

1. Own the npm scope `cdemi` (as an npm user or organization account). The unscoped `tokenwise` name is already taken by an unrelated package, so the package is published as `@cdemi/tokenwise` (verified unpublished).
2. **Bootstrap the first publish manually.** npm trusted-publisher settings live on an existing package, so from a clean `master` checkout with `package.json` version `0.1.0`, run:
   ```bash
   npm login
   npm publish --access public
   ```
   Complete npm login 2FA as prompted. This creates `@cdemi/tokenwise@0.1.0` on npmjs.com.
3. On npmjs.com, open `@cdemi/tokenwise` **Settings → Trusted publishing**, choose **GitHub Actions**, and enter the repository owner/name and the workflow filename `ci.yml`. Leave the environment blank unless the workflow is later bound to a GitHub environment. No npm token secret is needed.
4. Complete the first automated publish within **2 days** of adding the trusted publisher, or the configuration expires.
5. Trusted-publisher configurations created after **Sep 03 2026** allow only `npm stage publish` by default. In the trusted-publisher settings, enable `npm publish` under **Allowed actions** (recommended; the workflow runs `npm publish`). The alternative is switching the workflow to `npm stage publish` with manual approval, which this repository does not use.
6. Trusted publishing requires npm >= 11.5.1. The publish job runs on Node.js 24, whose bundled npm satisfies this, and explicitly passes `--provenance`. Provenance is automatic with trusted publishing from a public GitHub repository and requires that repository to be public; `--provenance` is kept explicit and harmless.
7. Optional hardening after publishing works: set the package's **Publishing access** to **Require 2FA and disallow tokens**.
8. Once the GitHub repository exists, add accurate `repository`, `homepage`, and `bugs` fields to the source `package.json`. They are intentionally omitted from this checkout because it has no remote configured; the publish job injects them for the tarball.

Local version computation is covered by the workflow's Node script; it can be exercised offline by running that script with fixture arguments without calling `npm publish`.
