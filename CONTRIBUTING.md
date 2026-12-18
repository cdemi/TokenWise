# Contributing to TokenWise

## Development setup

Run development commands from a source checkout at the repository root with Node.js 22+. `npm test` and the `e2e` scripts are checkout checks, not commands for an installed plugin directory or tarball.

- `npm test` runs the offline unit and CLI suite. The live endpoint smoke test is opt-in via `TOKENWISE_LIVE=1 npm test`.
- `node e2e/setup.js` runs the installer, doctor, CLI routing and uninstall in temporary user directories, both with a mock Agent usage tool and without an injected connection.
- `node e2e/opencode.js` requires OpenCode 2.5.1 on `PATH`. It runs the plugin with a simulated OpenChamber connection, synthetic quota, and local mock models. If OpenChamber 2.10.2 is installed (`openchamber` on `PATH` or `OPENCHAMBER_WEB_ROOT` pointing to the package root), `e2e/openchamber.js` also checks the installed `usage.read` action with fabricated data.

## Offline demo

No credentials, network, or live configuration are needed:

```bash
printf '{"prompt":"Summarize the release notes"}\n' | node bin/tokenwise.js route --demo --pretty
```

## Local checks

Before sending changes, run `npm test`, `node e2e/setup.js`, `node e2e/opencode.js`, `git diff --check`, and `npm pack --dry-run`. Use Node 22 as well as your current runtime. Keep model and quota fixtures isolated from the developer's OpenChamber connection.

Do not commit credentials, local config, or state. OpenChamber supplies the agent usage tool connection; enable it under OpenChamber Settings → General → Usage limits (the agent usage tool). Never copy it into a fixture. `examples/tokenwise.config.json` is a synthetic sample only.

## Release and publishing

Publishing is automated by `.github/workflows/ci.yml` using npm trusted publishing (GitHub Actions OIDC), with no long-lived `NPM_TOKEN` secret.

### Trusted publisher settings

On npm, open **@cdemi/tokenwise → Settings → Trusted publisher**. Select **GitHub Actions**, set the repository to `cdemi/TokenWise` and the workflow filename to `ci.yml`, and enable **Allow npm publish**. No npm token is needed.

### CI behavior

- Pull requests and all pushes run the `test` job on Node.js 22 and the current LTS (`lts/*`): `npm test`, then `npm pack --dry-run` as the build artifact check.
- The same job installs OpenCode 2.5.1 hermetically into `$RUNNER_TEMP/opencode` from `@opencode/cli@2.5.1` and runs `node e2e/setup.js` and `node e2e/opencode.js`. If that install fails, both e2e steps are skipped and a notice is written to the job summary.
- Workflows run with `contents: read` by default, a concurrency group per ref, and pinned action commits. Only the `publish` job receives `contents: write` and `id-token: write`.

### Versioning and publishing rules

- **Push to `master`:** if `package.json`'s version is a stable version greater than npm `dist-tags.latest` and that exact version is not yet on npm, publish exactly that version (for example `package.json` `0.2.0` over latest `0.1.3` publishes `0.2.0`). Otherwise compute the base as `max(package.json version, npm dist-tags.latest)` (a missing package uses `package.json`) and bump the patch: `x.y.(z+1)` (`0.2.0` over latest `0.2.0` publishes `0.2.1`; `0.1.0` over `0.1.3` publishes `0.1.4`). Publish with `--provenance` and dist-tag `latest`, then create the GitHub release and tag `v<version>` at the triggering commit. To ship a minor or major release, set `package.json` to that version before merging; later pushes then continue with patch bumps.
- **Push to `feature/*` or `feat/*`:** compute the same release version as `master` would and publish the prerelease `<release-version>-<sanitized-branch>.<run_number>` under a dist-tag derived from the sanitized branch. The dist-tag is never `latest` (it is prefixed with `branch-` if the sanitized name would be `latest` or start with a digit). If the package has no published `latest` version yet, the prerelease publish is skipped with a notice so the first publish cannot accidentally become `latest`. Feature pushes do not create git tags or GitHub releases.
- The publish job writes `repository`, `homepage`, and `bugs` into the workspace `package.json` from `GITHUB_SERVER_URL` and `GITHUB_REPOSITORY` (failing fast if `GITHUB_REPOSITORY` is missing), so the published package's `repository.url` matches the GitHub repository required by trusted publishing. The checked-in `package.json` already points at `github.com/cdemi/TokenWise`; a fork publishes with its own repository metadata.
- The workflow does not commit version bumps back to `master`, so publishing cannot retrigger itself in a loop. The version is applied to the workspace `package.json` only for the published tarball; the release tag points at the triggering commit.
- Branch names and versions are passed to shell steps through `env`, never interpolated directly into `run` scripts.

Local version computation is covered by the workflow's Node script; it can be exercised offline by running that script with fixture arguments (`<package version> <npm latest> <ref name> <run number> <npm copy of the package version, if any>`) without calling `npm publish`.
