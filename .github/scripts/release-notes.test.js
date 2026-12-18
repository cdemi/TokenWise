import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildNotes, escapeMarkdown, generate, parseLog, selectPreviousTag } from './release-notes.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

test('selects highest stable tag, ignoring prereleases, junk and the new tag', () => {
  const tags = ['v0.1.0', 'v0.2.0', 'v0.2.1-feat-x.5', 'v0.10.0', 'latest', 'v1.0', 'v0.2.1', 'release-9.9.9'];
  assert.equal(selectPreviousTag(tags, 'v0.2.1'), 'v0.10.0');
  assert.equal(selectPreviousTag(tags, 'v0.10.0'), 'v0.2.1');
});

test('previous tag must be an ancestor', () => {
  const tags = ['v0.3.0', 'v0.2.0'];
  assert.equal(selectPreviousTag(tags, 'v0.4.0', (t) => t === 'v0.2.0'), 'v0.2.0');
});

test('no previous tag yields null and all-commit notes without compare link', () => {
  assert.equal(selectPreviousTag([], 'v0.1.0'), null);
  assert.equal(selectPreviousTag(['v0.1.0', 'v0.1.1-beta.1'], 'v0.1.0'), null);
  const notes = buildNotes({
    tag: 'v0.1.0', version: '0.1.0', repo: 'o/r', prevTag: null,
    commits: [{ sha: SHA_A, subject: 'First' }],
  });
  assert.ok(!notes.includes('Full changelog'));
  assert.ok(notes.includes('- First ([`aaaaaaa`](https://github.com/o/r/commit/' + SHA_A + '))'));
});

test('parseLog drops merge commits', () => {
  const raw = [
    `${SHA_A}\x1f${SHA_B}\x1fPlain\x1e`,
    `\n${SHA_B}\x1f${SHA_A} ${SHA_C}\x1fMerge pull request #1\x1e`,
    `\n${SHA_C}\x1f\x1fRoot\x1e\n`,
  ].join('');
  assert.deepEqual(parseLog(raw).map((c) => c.subject), ['Plain', 'Root']);
});

test('escapes markdown, defuses mentions, links PR numbers', () => {
  assert.equal(escapeMarkdown('a *b* _c_ [d](e) <i> `x` @user'), 'a \\*b\\* \\_c\\_ \\[d\\]\\(e\\) \\<i\\> \\`x\\` @\u200buser');
  const notes = buildNotes({
    tag: 'v1.0.1', version: '1.0.1', repo: 'o/r', prevTag: 'v1.0.0',
    commits: [{ sha: SHA_A, subject: 'Fix <script> [x](http://evil) (#12)' }],
  });
  assert.ok(notes.includes('Fix \\<script\\> \\[x\\]\\(http://evil\\) \\([#12](https://github.com/o/r/pull/12)\\)'));
  assert.ok(notes.includes('[v1.0.0...v1.0.1](https://github.com/o/r/compare/v1.0.0...v1.0.1)'));
  assert.ok(notes.includes('npm i -g @cdemi/tokenwise@1.0.1'));
  assert.ok(notes.includes('npx @cdemi/tokenwise@1.0.1'));
});

test('caps the commit list', () => {
  const commits = Array.from({ length: 5 }, (_, i) => ({ sha: String(i).repeat(40), subject: `c${i}` }));
  const notes = buildNotes({ tag: 'v1.0.0', version: '1.0.0', repo: 'o/r', commits, max: 3 });
  assert.ok(notes.includes('…and 2 more commits.'));
});

test('generate against a real temporary repository', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relnotes-'));
  const cwd = process.cwd();
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    git('config', 'commit.gpgsign', 'false');
    const commit = (msg) => { writeFileSync(join(dir, msg.replace(/\W+/g, '_')), msg); git('add', '-A'); git('commit', '-q', '-m', msg); };
    commit('one');
    git('tag', 'v0.1.0');
    commit('two (#3)');
    git('tag', 'v0.1.1-feat.2');
    git('checkout', '-q', '-b', 'side');
    commit('side change');
    git('checkout', '-q', 'main');
    commit('three');
    git('merge', '-q', '--no-ff', '-m', 'Merge side', 'side');
    const sha = git('rev-parse', 'HEAD');
    process.chdir(dir);
    const notes = generate({ tag: 'v0.2.0', version: '0.2.0', sha, repo: 'o/r' });
    assert.ok(notes.includes('Full changelog:** [v0.1.0...v0.2.0]'));
    for (const s of ['two', 'three', 'side change']) assert.ok(notes.includes(s), s);
    assert.ok(!notes.includes('Merge side'));
    assert.ok(!notes.includes('- one'));
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(readFileSync(resolve(cwd, 'package.json'), 'utf8').includes('tokenwise'));
});
