import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from './dependabot.mjs';

const REPO = 'cdemi/TokenWise';
const API = `repos/${REPO}`;
const PR = `${API}/pulls/7`;
const BASE = 'a'.repeat(64);
const HEAD = 'b'.repeat(64);
const BOT = { login: 'dependabot[bot]', id: 49699333, type: 'Bot' };
const WORKFLOW = '.github/workflows/ci.yml';
const MANIFEST = '.github/ci/package.json';
const LOCKFILE = '.github/ci/package-lock.json';
const RUNS = `${API}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${HEAD}&per_page=100`;
const names = [
  'Test (Node 22, OpenCode 2.5.1)',
  'Test (Node 22, OpenCode current)',
  'Test (Node lts/*, OpenCode 2.5.1)',
  'Test (Node lts/*, OpenCode current)',
];
const success = { status: 'completed', conclusion: 'success' };
const start = name => ({ name, ...success });
const emptyConnection = { nodes: [], pageInfo: { hasNextPage: false } };

function fixture() {
  const pr = {
    number: 7, user: BOT, state: 'open', draft: false, commits: 1, changed_files: 1,
    head: { sha: HEAD, ref: 'dependabot/github_actions/actions/checkout-7.0.2', repo: { full_name: REPO } },
    base: { ref: 'master', repo: { full_name: REPO } },
  };
  const actionsRun = {
    ...success, id: 10, path: WORKFLOW, event: 'pull_request', run_number: 4, run_attempt: 2,
    head_sha: HEAD, head_branch: pr.head.ref, repository: { full_name: REPO },
    head_repository: { full_name: REPO }, pull_requests: [{ number: pr.number }],
  };
  const jobs = names.map(name => ({
    ...start(name),
    steps: [
      'Checkout', 'Set up Node.js', `Verify PR 7 against ${BASE}`,
      name.endsWith('current)') ? 'Install locked OpenCode CLI' : 'Install OpenCode compatibility baseline',
      'Run unit and plugin discovery tests', 'Build package (dry-run pack)', 'E2E setup check', 'E2E OpenCode check',
    ].map(start),
  }));
  const review = {
    headRefOid: HEAD, baseRefOid: BASE, mergeStateStatus: 'CLEAN', reviewDecision: null,
    reviewThreads: structuredClone(emptyConnection), latestOpinionatedReviews: structuredClone(emptyConnection),
  };
  const actionRepo = 'repos/actions/checkout';
  const shaBefore = 'c'.repeat(40);
  const shaAfter = 'd'.repeat(40);
  const blob = text => ({ type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') });
  const files = [{ filename: WORKFLOW, status: 'modified' }];
  const commits = [{ sha: HEAD, author: BOT, commit: { verification: { verified: true } } }];
  const required = { strict: true, checks: names.map(context => ({ context, app_id: 15368 })) };
  const answers = new Map([
    ['user', { login: 'maintainer', type: 'User' }],
    [`${API}/pulls?state=open&base=master&per_page=100`, [[pr]]],
    [PR, pr],
    [RUNS, [{ workflow_runs: [actionsRun] }]],
    [`${PR}/commits?per_page=100`, [commits]],
    [`${PR}/files?per_page=100`, [files]],
    [`${API}/git/trees/${HEAD}?recursive=1`, { truncated: false, tree: [{ path: WORKFLOW, type: 'blob', mode: '100644' }] }],
    [`${API}/git/ref/heads/master`, { object: { sha: BASE } }],
    [`${API}/actions/runs/10/attempts/2/jobs?per_page=100`,
      [{ jobs: [...jobs, { name: 'Publish to npm', status: 'completed', conclusion: 'skipped' }] }]],
    [`${API}/branches/master`, { protected: true }],
    [`${API}/rules/branches/master?per_page=100`, [[]]],
    [`${API}/branches/master/protection`, {
      required_status_checks: required, enforce_admins: { enabled: true },
    }],
    [`${API}/contents/${WORKFLOW}?ref=${BASE}`, blob(`    uses: actions/checkout@${shaBefore} # v7.0.1\n`)],
    [`${API}/contents/${WORKFLOW}?ref=${HEAD}`, blob(`    uses: actions/checkout@${shaAfter} # v7.0.2\n`)],
    [`${actionRepo}/releases/tags/v7.0.2`, { tag_name: 'v7.0.2', draft: false, prerelease: false }],
    [`${actionRepo}/git/ref/tags/v7.0.2`, { object: { type: 'commit', sha: shaAfter } }],
    [`${PR}/merge`, { merged: true }],
  ]);
  const writes = [];
  const held = new Set([HEAD]);
  const stateFor = () => ({
    has: (_number, sha) => held.has(sha),
    claim: (_number, sha) => {
      if (held.has(sha)) throw new Error('Already claimed');
      held.add(sha);
    },
    resume: (_number, sha) => held.delete(sha),
  });
  const deps = {
    graphql: () => review, stateFor,
    api(path, options) {
      assert(answers.has(path), `Unexpected API path: ${path}`);
      if (options?.method) writes.push({ path, ...options });
      const answer = answers.get(path);
      return typeof answer === 'function' ? answer() : answer;
    },
  };
  return { pr, actionsRun, jobs, review, files, commits, required, answers, held, writes, deps, blob };
}

test('pending emits the exact head for successful and failed CI and ignores queued, held, and push runs', () => {
  const f = fixture();
  assert.equal(run(['pending'], f.deps), '');
  f.held.clear();
  assert.equal(run(['pending'], f.deps), `7 ${HEAD}`);
  f.actionsRun.conclusion = 'failure';
  assert.equal(run(['pending'], f.deps), `7 ${HEAD}`);
  f.actionsRun.status = 'in_progress';
  assert.equal(run(['pending'], f.deps), '');
  Object.assign(f.actionsRun, success, { event: 'push' });
  assert.equal(run(['pending'], f.deps), '');
  assert.deepEqual(f.writes, []);
});

test('pending accepts a full 40-digit head and ignores forks, drafts, and other bot identities', () => {
  const f = fixture();
  f.held.clear();
  const short = '1'.repeat(40);
  f.pr.head.sha = f.actionsRun.head_sha = short;
  f.answers.set(RUNS.replace(HEAD, short), f.answers.get(RUNS));
  assert.equal(run(['pending'], f.deps), `7 ${short}`);
  f.pr.draft = true;
  assert.equal(run(['pending'], f.deps), '');
  f.pr.draft = false;
  f.pr.head.repo = { full_name: 'example/TokenWise' };
  assert.equal(run(['pending'], f.deps), '');
  f.pr.head.repo.full_name = REPO;
  f.pr.user = { ...BOT, id: 12 };
  assert.equal(run(['pending'], f.deps), '');
});

test('claims are exclusive, stay on hold for one head, and can be resumed', t => {
  const root = mkdtempSync(join(tmpdir(), 'tokenwise-bot-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.TOKENWISE_DEPENDABOT_STATE_DIR;
  process.env.TOKENWISE_DEPENDABOT_STATE_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.TOKENWISE_DEPENDABOT_STATE_DIR;
    else process.env.TOKENWISE_DEPENDABOT_STATE_DIR = previous;
  });
  const f = fixture();
  delete f.deps.stateFor;
  assert.equal(run(['pending'], f.deps), `7 ${HEAD}`);
  assert.deepEqual(readdirSync(root), []);
  run(['claim', '7', HEAD], f.deps);
  assert.throws(() => run(['claim', '7', HEAD], f.deps), /already claimed/);
  assert.equal(run(['pending'], f.deps), '');
  run(['resume', '7', HEAD], f.deps);
  assert.equal(run(['pending'], f.deps), `7 ${HEAD}`);
  assert.deepEqual(f.writes, []);
});

test('merges with a head-matched squash request only after every guard passes', () => {
  const f = fixture();
  assert.equal(run(['merge', '7', HEAD], f.deps), `Merged #7 (${HEAD}).`);
  assert.deepEqual(f.writes, [{ path: `${PR}/merge`, method: 'PUT', fields: { sha: HEAD, merge_method: 'squash' } }]);
});

test('accepts a pinned npm update but rejects a non-registry binary source', () => {
  const f = fixture();
  const manifest = readFileSync(new URL('../ci/package.json', import.meta.url), 'utf8');
  const old = JSON.parse(manifest).devDependencies['@opencode/cli'];
  const [major, minor, patch] = old.split('.').map(Number);
  const next = `${major}.${minor}.${patch + 1}`;
  const lock = readFileSync(new URL('../ci/package-lock.json', import.meta.url), 'utf8').replaceAll(old, next);
  f.pr.changed_files = 2;
  f.files.splice(0, 1, ...[MANIFEST, LOCKFILE].map(filename => ({ filename, status: 'modified' })));
  f.answers.get(`${API}/git/trees/${HEAD}?recursive=1`).tree = [MANIFEST, LOCKFILE].map(path =>
    ({ path, mode: '100644', type: 'blob' }));
  f.answers.set(`${API}/contents/${MANIFEST}?ref=${BASE}`, f.blob(manifest));
  f.answers.set(`${API}/contents/${MANIFEST}?ref=${HEAD}`, f.blob(manifest.replace(old, next)));
  f.answers.set(`${API}/contents/${LOCKFILE}?ref=${HEAD}`, f.blob(lock));
  run(['merge', '7', HEAD], f.deps);
  assert.equal(f.writes.length, 1);
  f.writes.length = 0;
  f.answers.set(`${API}/contents/${LOCKFILE}?ref=${HEAD}`, f.blob(lock.replace('registry.npmjs.org', 'mirror.example')));
  assert.throws(() => run(['merge', '7', HEAD], f.deps), /lockfile package or source/);
  assert.deepEqual(f.writes, []);
});

for (const [label, change, reason] of [
  ['reviewed head changed', f => { f.pr.head.sha = BASE; }, /head changed/],
  ['no local claim', f => f.held.clear(), /Claim this exact/],
  ['master is unprotected', f => f.answers.set(`${API}/branches/master`, { protected: false }), /must have strict/],
  ['required status check is absent', f => f.required.checks.pop(), /Require exactly/],
  ['required status check is not pinned to GitHub Actions', f => { f.required.checks[0].app_id = -1; }, /Require exactly/],
  ['CI is only a push run', f => { f.actionsRun.event = 'push'; }, /latest pull_request CI/],
  ['latest pull request run is pending', f => f.answers.get(RUNS)[0].workflow_runs.push({
    ...f.actionsRun, run_number: f.actionsRun.run_number + 1, status: 'queued',
  }), /latest pull_request CI/],
  ['a matrix job is missing', f => f.answers.get(`${API}/actions/runs/10/attempts/2/jobs?per_page=100`)[0].jobs.shift(),
    /four exact test jobs/],
  ['a required E2E step is skipped', f => { f.jobs[0].steps.at(-1).conclusion = 'skipped'; }, /was skipped/],
  ['CI used a stale base', f => { f.jobs[0].steps[2].name = `Verify PR 7 against ${HEAD}`; }, /current master/],
  ['a human commit changed the branch', f => { f.commits[0].author = { login: 'maintainer', type: 'User' }; }, /non-Dependabot/],
  ['the PR edited an unexpected file', f => { f.files[0].filename = 'package.json'; }, /outside the allowed/],
  ['the PR file is a symlink', f => { f.answers.get(`${API}/git/trees/${HEAD}?recursive=1`).tree[0].mode = '120000'; },
    /ordinary files/],
  ['the PR changed workflow logic', f => f.answers.set(`${API}/contents/${WORKFLOW}?ref=${HEAD}`, f.blob('    run: changed\n')),
    /beyond Action version pins/],
  ['Action SHA does not match the release', f => f.answers.set('repos/actions/checkout/git/ref/tags/v7.0.2',
    { object: { type: 'commit', sha: 'e'.repeat(40) } }), /does not match its upstream release tag/],
  ['a review requested changes', f => f.review.latestOpinionatedReviews.nodes.push({ state: 'CHANGES_REQUESTED' }),
    /outstanding reviews/],
  ['a review thread is unresolved', f => f.review.reviewThreads.nodes.push({ isResolved: false }), /outstanding reviews/],
  ['base moved during verification', f => {
    let reads = 0;
    f.answers.set(`${API}/git/ref/heads/master`, () => ({ object: { sha: reads++ === 0 ? BASE : HEAD } }));
  }, /Base or latest CI attempt changed/],
]) {
  test(`refuses merge when ${label}`, () => {
    const f = fixture();
    change(f);
    assert.throws(() => run(['merge', '7', HEAD], f.deps), reason);
    assert.deepEqual(f.writes, []);
  });
}

test('stdin invocation reports API failure separately from an invalid command and leaves stdout empty', () => {
  const script = readFileSync(new URL('./dependabot.mjs', import.meta.url));
  const invoke = (...cmd) => spawnSync(process.execPath, ['--input-type=module', '-', ...cmd], {
    input: script, encoding: 'utf8', env: { ...process.env, PATH: '/nonexistent' },
  });
  const denied = invoke('merge', 'Not-a-number', HEAD);
  assert.equal(denied.status, 2);
  assert.equal(denied.stdout, '');
  const broken = invoke('pending');
  assert.equal(broken.status, 1);
  assert.equal(broken.stdout, '');
  assert.match(broken.stderr, /GitHub API, authentication, or local state error/);
});
