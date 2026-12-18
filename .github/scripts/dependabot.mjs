import { execFileSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const REPO = 'cdemi/TokenWise';
const API = `repos/${REPO}`;
const BOT = 'dependabot[bot]';
const BOT_ID = 49699333;
const ACTIONS_APP = 15368;
const WORKFLOW = '.github/workflows/ci.yml';
const MANIFEST = '.github/ci/package.json';
const LOCKFILE = '.github/ci/package-lock.json';
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const VERSION = /^\d+\.\d+\.\d+$/;
const ACTION_PIN = /^(\s*uses: )(actions\/(?:checkout|setup-node))@([a-f0-9]{40}) # (v\d+\.\d+\.\d+)$/;
const CLI_PACKAGE = /^@opencode\/cli(?:-(?:darwin|linux|windows)-(?:arm64|x64)(?:-baseline)?(?:-musl)?)?$/;
const NODES = ['22', 'lts/*'];
const HOSTS = ['2.5.1', 'current'];
const JOBS = NODES.flatMap(node => HOSTS.map(host => `Test (Node ${node}, OpenCode ${host})`));
const TEST_STEPS = [
  'Checkout', 'Set up Node.js', 'Run unit and plugin discovery tests',
  'Build package (dry-run pack)', 'E2E setup check', 'E2E OpenCode check',
];

class Blocked extends Error {}

function requireGate(pass, message) {
  if (!pass) throw new Blocked(message);
}

function gh(args) {
  // Use only fixed commands and validated arguments; never run from the PR checkout.
  return JSON.parse(execFileSync('gh', ['api', '--hostname', 'github.com', ...args], {
    cwd: homedir(), encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_DEBUG: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

function request(path, { paginate = false, method = 'GET', fields = {} } = {}) {
  const args = ['-X', method, path];
  if (paginate) args.push('--paginate', '--slurp');
  for (const [key, value] of Object.entries(fields)) args.push('-f', `${key}=${value}`);
  return gh(args);
}

const isBot = user => user?.login === BOT && user.id === BOT_ID && user.type === 'Bot';
const isComplete = result => result?.status === 'completed';
const succeeded = result => isComplete(result) && result.conclusion === 'success';

function eligible(pr) {
  return Number.isSafeInteger(pr.number) && pr.number > 0 && SHA.test(pr.head?.sha)
    && isBot(pr.user) && pr.state === 'open' && pr.draft === false
    && pr.base?.repo?.full_name === REPO && pr.base.ref === 'master'
    && pr.head.repo?.full_name === REPO && /^dependabot\/[A-Za-z0-9._/-]+$/.test(pr.head.ref);
}

function latestRun(api, pr) {
  const pages = api(`${API}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100`, {
    paginate: true,
  });
  return pages.flatMap(page => page.workflow_runs).filter(run =>
    run.path === WORKFLOW && run.event === 'pull_request' && run.head_sha === pr.head.sha
    && run.repository?.full_name === REPO && run.head_repository?.full_name === REPO
    && run.head_branch === pr.head.ref
    && (run.pull_requests?.length === 0 || run.pull_requests?.some(item => item.number === pr.number)),
  ).sort((left, right) => right.run_number - left.run_number || right.run_attempt - left.run_attempt)[0];
}

function currentBase(api) {
  const sha = api(`${API}/git/ref/heads/master`).object?.sha;
  if (!SHA.test(sha)) throw new Error('GitHub returned no valid master SHA.');
  return sha;
}

function readBlob(api, file, sha) {
  const blob = api(`${API}/contents/${file}?ref=${sha}`);
  requireGate(blob.type === 'file' && blob.encoding === 'base64', `Could not compare ${file}.`);
  return Buffer.from(blob.content, 'base64').toString('utf8');
}

function validateActionPins(api, before, after) {
  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  requireGate(oldLines.length === newLines.length, 'CI changed beyond Action version pins.');
  for (const [index, line] of newLines.entries()) {
    if (line === oldLines[index]) continue;
    const previous = ACTION_PIN.exec(oldLines[index]);
    const next = ACTION_PIN.exec(line);
    requireGate(previous && next && previous[1] === next[1] && previous[2] === next[2],
      'CI changed beyond Action version pins.');
    const [, , repo, sha, tag] = next;
    const release = api(`repos/${repo}/releases/tags/${tag}`);
    requireGate(release.tag_name === tag && release.draft === false && release.prerelease === false,
      'Action pin has no matching stable upstream release.');
    let ref = api(`repos/${repo}/git/ref/tags/${tag}`).object;
    if (ref?.type === 'tag' && SHA.test(ref.sha)) ref = api(`repos/${repo}/git/tags/${ref.sha}`).object;
    requireGate(ref?.type === 'commit' && ref.sha === sha, 'Action SHA does not match its upstream release tag.');
  }
}

function validateNpm(before, after, lock) {
  const { devDependencies: oldDeps, ...oldFields } = parsePackage(before);
  const { devDependencies: deps, ...fields } = parsePackage(after);
  const version = deps?.['@opencode/cli'];
  requireGate(isDeepStrictEqual(fields, oldFields) && VERSION.test(version) && version !== oldDeps?.['@opencode/cli']
    && isDeepStrictEqual(deps, { '@opencode/cli': version }), 'Unexpected CI npm manifest change.');

  const { packages, ...metadata } = parsePackage(lock);
  const wrapper = packages?.['node_modules/@opencode/cli'];
  requireGate(isDeepStrictEqual(metadata, { name: fields.name, lockfileVersion: 3, requires: true })
    && isDeepStrictEqual(packages?.[''], { name: fields.name, devDependencies: deps })
    && wrapper, 'Unexpected CI npm lockfile structure.');
  const { optionalDependencies = {} } = wrapper;
  requireGate(isDeepStrictEqual(Object.keys(packages).sort(),
    ['', 'node_modules/@opencode/cli', ...Object.keys(optionalDependencies).map(name => `node_modules/${name}`)].sort())
    && optionalDependencies['@opencode/cli-linux-x64'] === version, 'Unexpected npm dependency graph.');
  for (const [path, entry] of Object.entries(packages)) {
    if (!path) continue;
    const name = path.slice('node_modules/'.length);
    const allowed = ['version', 'resolved', 'integrity', 'cpu', 'dev', 'hasInstallScript', 'license',
      'os', 'bin', 'optionalDependencies', 'optional', 'libc'];
    requireGate(CLI_PACKAGE.test(name) && entry.version === version && entry.dev === true
      && entry.resolved === `https://registry.npmjs.org/${name}/-/${name.split('/')[1]}-${version}.tgz`
      && /^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)
      && Object.keys(entry).every(key => allowed.includes(key))
      && (name === '@opencode/cli' || optionalDependencies[name] === version
        && !entry.bin && !entry.optionalDependencies && !entry.hasInstallScript),
    'Unexpected npm lockfile package or source.');
  }
}

function parsePackage(text) {
  try {
    const data = JSON.parse(text);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    // Invalid dependency metadata is a review block, not a transient API failure.
  }
  throw new Blocked('Invalid CI npm metadata.');
}

function validateChanges(api, pr, base) {
  const path = `${API}/pulls/${pr.number}`;
  const commits = api(`${path}/commits?per_page=100`, { paginate: true }).flat();
  requireGate(commits.length === pr.commits && commits.at(-1)?.sha === pr.head.sha
    && commits.every(commit => isBot(commit.author) && commit.commit?.verification?.verified === true),
  'PR includes an unverified, non-Dependabot, or unexpected commit.');
  const files = api(`${path}/files?per_page=100`, { paginate: true }).flat();
  const paths = new Set(files.map(file => file.filename));
  requireGate(files.length === pr.changed_files && files.length > 0 && paths.size === files.length
    && files.every(file => file.status === 'modified' && [MANIFEST, LOCKFILE, WORKFLOW].includes(file.filename))
    && paths.has(MANIFEST) === paths.has(LOCKFILE), 'PR changes files outside the allowed dependency updates.');
  const tree = api(`${API}/git/trees/${pr.head.sha}?recursive=1`);
  requireGate(tree.truncated === false && [...paths].every(path =>
    tree.tree.some(entry => entry.path === path && entry.type === 'blob' && entry.mode === '100644')),
  'Updated dependency files must be ordinary files.');

  if (paths.has(WORKFLOW)) validateActionPins(api, readBlob(api, WORKFLOW, base), readBlob(api, WORKFLOW, pr.head.sha));
  if (paths.has(MANIFEST)) validateNpm(readBlob(api, MANIFEST, base),
    readBlob(api, MANIFEST, pr.head.sha), readBlob(api, LOCKFILE, pr.head.sha));
}

function checkReviews(graphql, pr, base) {
  const review = graphql(pr.number);
  requireGate(review?.headRefOid === pr.head.sha && review?.baseRefOid === base && review.mergeStateStatus === 'CLEAN'
    && [null, 'APPROVED'].includes(review.reviewDecision)
    && review.reviewThreads?.pageInfo?.hasNextPage === false && review.reviewThreads.nodes.every(thread => thread.isResolved)
    && review.latestOpinionatedReviews?.pageInfo?.hasNextPage === false
    && review.latestOpinionatedReviews.nodes.every(item => item.state !== 'CHANGES_REQUESTED'),
  'GitHub reports a blocked merge, changed refs, or outstanding reviews or threads.');
}

function checkJobs(api, pr, base, run) {
  requireGate(succeeded(run) && Number.isSafeInteger(run.id) && Number.isSafeInteger(run.run_attempt),
    'The latest pull_request CI attempt must succeed.');
  const path = `${API}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`;
  const jobs = api(path, { paginate: true }).flatMap(page => page.jobs);
  const matrix = jobs.filter(job => job.name !== 'Publish to npm');
  requireGate(matrix.length === JOBS.length && JOBS.every(name => matrix.filter(job => job.name === name).length === 1)
    && jobs.filter(job => job.name === 'Publish to npm').every(job => isComplete(job) && job.conclusion === 'skipped'),
  'CI did not report the four exact test jobs and a disabled release job.');
  for (const job of matrix) {
    const installer = job.name.endsWith('current)') ? 'Install locked OpenCode CLI' : 'Install OpenCode compatibility baseline';
    const steps = [...TEST_STEPS, installer, `Verify PR ${pr.number} against ${base}`];
    requireGate(succeeded(job) && steps.every(name =>
      job.steps?.filter(step => step.name === name).length === 1
      && job.steps.some(step => step.name === name && succeeded(step))),
    `A required step failed, was skipped, or did not test current master: ${job.name}.`);
  }
}

function checkProtection(api) {
  // The head-SHA merge guard cannot protect against a concurrent base update.
  requireGate(api(`${API}/branches/master`).protected === true,
    'master must have strict required checks with no administrator bypass.');
  const protection = api(`${API}/branches/master/protection`);
  const required = protection.required_status_checks;
  const checks = required?.checks ?? [];
  const reviewBypass = protection.required_pull_request_reviews?.bypass_pull_request_allowances ?? {};
  requireGate(required?.strict === true && protection.enforce_admins?.enabled === true
    && checks.length === JOBS.length && JOBS.every(name => checks.some(check =>
      check.context === name && check.app_id === ACTIONS_APP))
    && (required.contexts ?? []).every(context => JOBS.includes(context))
    && ['users', 'teams', 'apps'].every(kind => (reviewBypass[kind] ?? []).length === 0)
    && api(`${API}/rules/branches/master?per_page=100`, { paginate: true }).flat().length === 0,
  'Require exactly the four GitHub Actions checks with strict branch protection, no admin bypass, and no separate active rulesets.');
}

function reviewQuery(number) {
  const query = `query($number:Int!) {
    repository(owner:"cdemi", name:"TokenWise") {
      pullRequest(number:$number) {
        headRefOid baseRefOid reviewDecision mergeStateStatus
        reviewThreads(first:100) { nodes { isResolved } pageInfo { hasNextPage } }
        latestOpinionatedReviews(first:100) { nodes { state } pageInfo { hasNextPage } }
      }
    }
  }`;
  const response = gh(['graphql', '-f', `query=${query}`, '-F', `number=${number}`]);
  if (response.errors?.length || !response.data?.repository) throw new Error('Could not read GitHub review status.');
  return response.data.repository.pullRequest;
}

function localState(login, env = process.env) {
  const root = env.TOKENWISE_DEPENDABOT_STATE_DIR
    ?? join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'tokenwise-dependabot');
  if (!root.startsWith('/')) throw new Error('Dependabot state path must be absolute.');
  const directory = join(root, login.toLowerCase());
  function privateDirectory(create = false) {
    if (create) mkdirSync(directory, { mode: 0o700, recursive: true });
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (info && (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077))) {
      throw new Error('Dependabot state directory must be private and user-owned.');
    }
    return Boolean(info);
  }
  const file = (number, sha) => join(directory, `${number}-${sha}`);
  return {
    has: (number, sha) => privateDirectory() && Boolean(lstatSync(file(number, sha), { throwIfNoEntry: false })),
    claim(number, sha) {
      privateDirectory(true);
      try {
        closeSync(openSync(file(number, sha), 'wx', 0o600));
      } catch (error) {
        if (error.code === 'EEXIST') throw new Blocked('This PR head is already claimed or on hold.');
        throw error;
      }
    },
    resume(number, sha) {
      try {
        if (privateDirectory()) unlinkSync(file(number, sha));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    },
  };
}

export function run(args, { api = request, graphql = reviewQuery, stateFor = localState } = {}) {
  const [command, numberText, sha, ...rest] = args;
  const number = Number(numberText);
  requireGate((command === 'pending' && args.length === 1)
    || (['claim', 'resume', 'merge'].includes(command) && !rest.length
      && /^[1-9]\d*$/.test(numberText) && Number.isSafeInteger(number) && SHA.test(sha)),
  'Usage: pending | claim <PR> <head SHA> | resume <PR> <head SHA> | merge <PR> <head SHA>');

  const viewer = api('user');
  if (viewer.type !== 'User' || !/^[A-Za-z0-9-]+$/.test(viewer.login)) {
    throw new Error('An authenticated GitHub user is required.');
  }
  const state = stateFor(viewer.login);
  if (command === 'pending') {
    const pages = api(`${API}/pulls?state=open&base=master&per_page=100`, { paginate: true });
    for (const pr of pages.flat()) {
      if (eligible(pr) && !state.has(pr.number, pr.head.sha) && isComplete(latestRun(api, pr))) {
        return `${pr.number} ${pr.head.sha}`;
      }
    }
    return '';
  }
  if (command === 'resume') {
    state.resume(number, sha);
    return '';
  }
  const path = `${API}/pulls/${number}`;
  const pr = api(path);
  requireGate(pr.number === number && eligible(pr) && pr.head.sha === sha, 'PR is ineligible or the reviewed head changed.');
  if (command === 'claim') {
    requireGate(isComplete(latestRun(api, pr)), 'PR CI has not completed.');
    state.claim(number, sha);
    return '';
  }

  requireGate(state.has(number, sha), 'Claim this exact PR head before reviewing it.');
  checkProtection(api);
  const base = currentBase(api);
  const ci = latestRun(api, pr);
  checkJobs(api, pr, base, ci);
  validateChanges(api, pr, base);
  checkReviews(graphql, pr, base);

  const updated = api(path);
  requireGate(updated.number === number && eligible(updated) && updated.head.sha === sha
    && updated.head.ref === pr.head.ref, 'PR changed during merge verification.');
  const latest = latestRun(api, updated);
  requireGate(succeeded(latest) && latest.id === ci.id && latest.run_attempt === ci.run_attempt
    && currentBase(api) === base, 'Base or latest CI attempt changed during merge verification.');
  const result = api(`${path}/merge`, { method: 'PUT', fields: { sha, merge_method: 'squash' } });
  requireGate(result.merged === true, 'GitHub refused the squash merge.');
  return `Merged #${number} (${sha}).`;
}

if (process.argv[1] === '-' || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  try {
    const result = run(process.argv.slice(2));
    if (result) process.stdout.write(`${result}\n`);
  } catch (error) {
    if (error instanceof Blocked) {
      process.stderr.write(`Dependabot: ${error.message}\n`);
      process.exitCode = 2;
    } else {
      // Do not feed untrusted API messages or PR text back into the scheduler.
      process.stderr.write('Dependabot: GitHub API, authentication, or local state error.\n');
      process.exitCode = 1;
    }
  }
}
