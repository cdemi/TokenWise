#!/usr/bin/env node
// Generates the GitHub release body (changelog since the previous stable release).
// Dependency-free; lives outside the published package (not in package.json "files").
//
// Usage: node release-notes.mjs --tag v1.2.3 --version 1.2.3 --sha <sha> \
//          --repo owner/name [--server-url https://github.com] --out notes.md
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const MAX_COMMITS = 100;
const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

/** Highest stable vX.Y.Z tag (excluding newTag) for which isAncestor(tag) is true, else null. */
export function selectPreviousTag(tags, newTag, isAncestor = () => true) {
  const candidates = [];
  for (const tag of tags) {
    const match = STABLE_TAG.exec(String(tag).trim());
    if (!match || tag === newTag) continue;
    candidates.push({ tag, key: [Number(match[1]), Number(match[2]), Number(match[3])] });
  }
  candidates.sort((a, b) => {
    for (let i = 0; i < 3; i += 1) if (a.key[i] !== b.key[i]) return b.key[i] - a.key[i];
    return 0;
  });
  for (const { tag } of candidates) if (isAncestor(tag)) return tag;
  return null;
}

/** Parses `git log --format=%H%x1f%P%x1f%s%x1e` output; drops merge commits (2+ parents). */
export function parseLog(raw) {
  const commits = [];
  for (const record of String(raw).split('\x1e')) {
    const trimmed = record.replace(/^\n+/, '');
    if (!trimmed) continue;
    const [sha, parents = '', subject = ''] = trimmed.split('\x1f');
    if (!/^[0-9a-f]{40,64}$/.test(sha)) continue;
    if (parents.trim().split(/\s+/).filter(Boolean).length > 1) continue;
    commits.push({ sha, subject: subject.replace(/\s+/g, ' ').trim() });
  }
  return commits;
}

/** Escapes Markdown/HTML-significant characters and defuses @mentions. */
export function escapeMarkdown(text) {
  return String(text)
    .replace(/[\\`*_{}[\]<>()|~#&!+-]/g, (c) => `\\${c}`)
    .replace(/@/g, '@​');
}

/** Escapes a subject, turning #123 references into links to pull requests/issues. */
export function formatSubject(subject, repoUrl) {
  return String(subject)
    .split(/(#\d+)/)
    .map((part) => {
      const m = /^#(\d+)$/.exec(part);
      return m ? `[#${m[1]}](${repoUrl}/pull/${m[1]})` : escapeMarkdown(part);
    })
    .join('');
}

export function buildNotes({ tag, version, repo, serverUrl = 'https://github.com', prevTag, commits, max = MAX_COMMITS }) {
  const repoUrl = `${serverUrl.replace(/\/+$/, '')}/${repo}`;
  const lines = ["## What's changed", ''];
  const shown = commits.slice(0, max);
  for (const { sha, subject } of shown) {
    lines.push(`- ${formatSubject(subject, repoUrl)} ([\`${sha.slice(0, 7)}\`](${repoUrl}/commit/${sha}))`);
  }
  if (!shown.length) lines.push('- No code changes since the previous release.');
  if (commits.length > shown.length) {
    lines.push(`- …and ${commits.length - shown.length} more commits.`);
  }
  lines.push('');
  if (prevTag) lines.push(`**Full changelog:** [${prevTag}...${tag}](${repoUrl}/compare/${prevTag}...${tag})`, '');
  lines.push('## Install', '', '```sh', `npm i -g @cdemi/tokenwise@${version}`, '# or', `npx @cdemi/tokenwise@${version}`, '```', '');
  return lines.join('\n');
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--')) throw new Error(`Unexpected argument: ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

export function generate({ tag, version, sha, repo, serverUrl }) {
  const tags = git(['tag', '--list', 'v*']).split('\n').filter(Boolean);
  const isAncestor = (t) => {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', `refs/tags/${t}`, sha], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  const prevTag = selectPreviousTag(tags, tag, isAncestor);
  const range = prevTag ? [`refs/tags/${prevTag}..${sha}`] : [sha];
  const raw = git(['log', '--format=%H%x1f%P%x1f%s%x1e', ...range]);
  return buildNotes({ tag, version, repo, serverUrl, prevTag, commits: parseLog(raw) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  for (const key of ['tag', 'version', 'sha', 'repo', 'out']) {
    if (!args[key]) {
      console.error(`Missing --${key}`);
      process.exit(2);
    }
  }
  writeFileSync(args.out, generate({ ...args, serverUrl: args['server-url'] || 'https://github.com' }));
}
