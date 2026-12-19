# Contributing to TokenWise

## Development setup

Run development commands from a source checkout at the repository root with Node.js 22+. Use the latest patch of the Node line you are testing. In this workspace, install and run OpenCode only inside disposable Docker containers. This includes `npm test`, which can start OpenCode for registration discovery.

- Inside Docker, `npm test` runs the offline unit and CLI suite and checks plugin discovery when a supported OpenCode is on `PATH`. The live endpoint smoke test is opt-in and excluded from isolated validation.
- `node e2e/setup.js` requires a supported OpenCode binary (`OPENCODE_BIN` or `opencode` on `PATH`). It checks installer, doctor, CLI routing, and uninstall in temporary user directories, and queries `GET /api/skill` through a private OpenCode server after packed install, upgrade, collision, and uninstall.
- `node e2e/opencode.js` requires OpenCode 2.5.1 or 2.6.x on `PATH` (or set `OPENCODE_BIN` to a specific binary). It runs the plugin with a simulated OpenChamber connection, synthetic quota, and local mock models. If `@openchamber/web` is installed in the test environment (`openchamber` on `PATH` or `OPENCHAMBER_WEB_ROOT` pointing to the package root), the suite also checks its installed `usage.read` action with fabricated data.

## Offline demo

No credentials, network, or live configuration are needed:

```bash
printf '{"prompt":"Summarize the release notes"}\n' | node bin/tokenwise.js route --demo --pretty
```

## Local checks

Run `npm test`, `node e2e/setup.js`, and `node e2e/opencode.js` serially in disposable Docker with a read-only checkout, `--cpus=2 --memory=4g --pids-limit=512`, isolated HOME/XDG directories, and loopback-only networking after installation. Use `nice -n 19 ionice -c3 timeout 900` for heavy checks; stop if a check hangs or the one-minute load exceeds 8. Test the 2.5.1 compatibility baseline and the version in [the CI manifest](.github/ci/package.json), on Node 22 and the current LTS. Set `TOKENWISE_REQUIRE_OPENCODE_DISCOVERY=1` to make `npm test` fail if its sandbox discovery cannot run. Also run `git diff --check` and `npm pack --dry-run`.

Do not commit credentials, local config, or state. OpenChamber supplies the agent usage tool connection; enable it under OpenChamber Settings → General → Usage limits (the agent usage tool). Never copy it into a fixture. `examples/tokenwise.config.json` is a synthetic sample only.

## Release and publishing

Publishing is automated by `.github/workflows/ci.yml` using npm trusted publishing (GitHub Actions OIDC), with no long-lived `NPM_TOKEN` secret.

### Trusted publisher settings

On npm, open **@cdemi/tokenwise → Settings → Trusted publisher**. Select **GitHub Actions**, set the repository to `cdemi/TokenWise` and the workflow filename to `ci.yml`, and enable **Allow npm publish**. No npm token is needed.

### CI behavior

- Pull requests and pushes test the latest patches of Node.js 22 and the current LTS (`lts/*`). The current OpenCode job uses `npm ci` with the [CI-only lockfile](.github/ci/package-lock.json); the separate 2.5.1 job preserves the bundled host from OpenChamber 2.10.2. Each job runs the actual Linux CLI binary, with npm lifecycle scripts disabled, for plugin discovery and routing tests. Both also run setup E2E and the package dry run.
- [Dependabot](.github/dependabot.yml) groups routine updates monthly for npm CI tooling and GitHub Actions, one group per ecosystem. Security updates remain alert-driven through the repository's Dependabot settings. Review upstream release notes and security advisories, keep Actions on verified full commit SHAs, and require passing PR tests before merging. A new OpenCode line also needs an explicit compatibility review if the version guard rejects it.
- The [Dependabot reviewer runbook](docs/dependabot-review.md) describes the external precheck, per-head holds, and guarded squash merge.
- Dependency PRs use the regular `pull_request` CI with read-only permissions, no persisted checkout credentials, and no secret inputs. Publishing runs only on the existing eligible push branches and uses the current LTS with its bundled npm. OpenChamber remains an external integration; its optional adapter check uses a separately installed copy.
- Workflows run with `contents: read` by default, a concurrency group per ref, and pinned action commits. Only the `publish` job receives `contents: write` and `id-token: write`.

### Versioning and publishing rules

- **Push to `master`:** if `package.json`'s version is a stable version greater than npm `dist-tags.latest` and that exact version is not yet on npm, publish exactly that version (for example `package.json` `0.2.0` over latest `0.1.3` publishes `0.2.0`). Otherwise compute the base as `max(package.json version, npm dist-tags.latest)` (a missing package uses `package.json`) and bump the patch: `x.y.(z+1)` (`0.2.0` over latest `0.2.0` publishes `0.2.1`; `0.1.0` over `0.1.3` publishes `0.1.4`). Publish with `--provenance` and dist-tag `latest`, then create the GitHub release and tag `v<version>` at the triggering commit. To ship a minor or major release, set `package.json` to that version before merging; later pushes then continue with patch bumps.
- **Push to `feature/*` or `feat/*`:** compute the same release version as `master` would and publish the prerelease `<release-version>-<sanitized-branch>.<run_number>` under a dist-tag derived from the sanitized branch. The dist-tag is never `latest` (it is prefixed with `branch-` if the sanitized name would be `latest` or start with a digit). If the package has no published `latest` version yet, the prerelease publish is skipped with a notice so the first publish cannot accidentally become `latest`. Feature pushes do not create git tags or GitHub releases.
- The publish job writes `repository`, `homepage`, and `bugs` into the workspace `package.json` from `GITHUB_SERVER_URL` and `GITHUB_REPOSITORY` (failing fast if `GITHUB_REPOSITORY` is missing), so the published package's `repository.url` matches the GitHub repository required by trusted publishing. The checked-in `package.json` already points at `github.com/cdemi/TokenWise`; a fork publishes with its own repository metadata.
- The workflow does not commit version bumps back to `master`, so publishing cannot retrigger itself in a loop. The version is applied to the workspace `package.json` only for the published tarball; the release tag points at the triggering commit.
- Branch names and versions are passed to shell steps through `env`, never interpolated directly into `run` scripts.

Local version computation is covered by the workflow's Node script; it can be exercised offline by running that script with fixture arguments (`<package version> <npm latest> <ref name> <run number> <npm copy of the package version, if any>`) without calling `npm publish`.
