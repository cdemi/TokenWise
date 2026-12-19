import { createHash, randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { parseRoutingSkill, SKILL_ASSET } from './skill.js';

const PLUGIN_DIRECTORY_NAME = 'tokenwise';
const MARKER_FILE_NAME = '.tokenwise-registration.json';
const MARKER_KIND = 'tokenwise-opencode-plugin-registration';
const MARKER_SCHEMA_VERSION = 1;
const PLUGIN_ID = 'tokenwise';
const PACKAGE_NAME = '@cdemi/tokenwise';
const MAX_ERROR_CHARS = 800;
const MAX_PACKAGE_FILES = 500;
const MAX_PACKAGE_BYTES = 16 * 1024 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export class RegistrationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RegistrationError';
    this.code = code;
  }
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function sanitizeText(value, limit = MAX_ERROR_CHARS) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function displayPath(value) {
  return JSON.stringify(sanitizeText(value, 400));
}

function fail(code, message) {
  throw new RegistrationError(code, sanitizeText(message));
}

function ioFailure(action, target, error) {
  const suffix = typeof error?.code === 'string' ? ` (${sanitizeText(error.code, 80)})` : '';
  return new RegistrationError(
    'io_error',
    sanitizeText(
      `Unable to ${action} the TokenWise plugin registration at ${displayPath(target)}${suffix}. `
      + 'Check the directory permissions and available disk space, then retry.',
    ),
  );
}

function requireAbsolutePath(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || !isAbsolute(value)) {
    fail('invalid_argument', `${label} must be an absolute path.`);
  }
  return resolve(value);
}

function resolveRegistrationPaths(configHome) {
  const root = requireAbsolutePath(configHome, 'configHome');
  const opencodeRoot = join(root, 'opencode');
  const pluginsRoot = join(opencodeRoot, 'plugins');
  return { root, opencodeRoot, pluginsRoot, target: join(pluginsRoot, PLUGIN_DIRECTORY_NAME) };
}

function toPosixRelative(root, absolute) {
  return relative(root, absolute).split(sep).join('/');
}

function safeRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || value.includes('\0')) return false;
  if (value.includes('\\') || value.startsWith('/')) return false;
  const parts = value.split('/');
  return parts.every(part => part.length > 0 && part !== '.' && part !== '..');
}

function hashBuffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function errorCode(error) {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

async function lstatIfExists(filePath) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function collectFiles(root, relativeRoot, files, totals) {
  const directory = join(root, relativeRoot);
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      fail('invalid_package', `TokenWise package is missing its ${displayPath(relativeRoot)} directory.`);
    }
    fail('invalid_package', `Unable to read ${displayPath(relativeRoot)} in the TokenWise package root.`);
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (entry.name.includes('\0') || entry.name === '.' || entry.name === '..') {
      fail('invalid_package', `TokenWise package contains an unsupported entry under ${displayPath(relativeRoot)}.`);
    }
    const absolute = join(directory, entry.name);
    const rel = toPosixRelative(root, absolute);
    let info;
    try {
      info = await lstat(absolute);
    } catch {
      fail('invalid_package', `Unable to inspect ${displayPath(rel)} in the TokenWise package root.`);
    }
    if (info.isDirectory()) {
      await collectFiles(root, rel, files, totals);
      continue;
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      fail('invalid_package', `TokenWise package contains an unsupported file type at ${displayPath(rel)}.`);
    }
    totals.files += 1;
    totals.bytes += info.size;
    if (totals.files > MAX_PACKAGE_FILES || totals.bytes > MAX_PACKAGE_BYTES) {
      fail('invalid_package', 'TokenWise package runtime is unexpectedly large (limit: 500 files or 16 MiB).');
    }
    if (!safeRelativePath(rel)) {
      fail('invalid_package', 'TokenWise package contains an invalid relative file path.');
    }
    let data;
    try {
      data = await readFile(absolute);
    } catch {
      fail('invalid_package', `Unable to read ${displayPath(rel)} from the TokenWise package root.`);
    }
    const executable = info.mode & 0o111;
    files.set(rel, {
      data,
      sha256: hashBuffer(data),
      mode: executable ? 0o700 : 0o600,
    });
  }
}

async function readPackageSnapshot(packageDir) {
  const lexicalRoot = requireAbsolutePath(packageDir, 'packageDir');
  let rootInfo;
  try {
    rootInfo = await stat(lexicalRoot);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      fail('invalid_package', `TokenWise package root not found: ${displayPath(lexicalRoot)}.`);
    }
    fail('invalid_package', `Unable to inspect the TokenWise package root at ${displayPath(lexicalRoot)}.`);
  }
  if (!rootInfo.isDirectory()) {
    fail('invalid_package', `packageDir must point to a directory containing package.json, src/, and bin/ (got ${displayPath(lexicalRoot)}).`);
  }
  let root;
  try {
    root = await realpath(lexicalRoot);
  } catch {
    fail('invalid_package', `Unable to resolve the TokenWise package root at ${displayPath(lexicalRoot)}.`);
  }

  const packageJsonPath = join(root, 'package.json');
  const packageInfo = await lstatIfExists(packageJsonPath).catch(() => undefined);
  if (!packageInfo || !packageInfo.isFile() || packageInfo.isSymbolicLink()) {
    fail('invalid_package', `TokenWise package root is missing a regular package.json: ${displayPath(lexicalRoot)}.`);
  }
  let packageRaw;
  try {
    packageRaw = await readFile(packageJsonPath);
  } catch {
    fail('invalid_package', `Unable to read package.json in ${displayPath(lexicalRoot)}.`);
  }
  let pkg;
  try {
    pkg = JSON.parse(packageRaw.toString('utf8'));
  } catch {
    fail('invalid_package', `package.json in ${displayPath(lexicalRoot)} is not valid JSON.`);
  }
  if (!isRecord(pkg)) fail('invalid_package', 'TokenWise package.json must contain a JSON object.');
  if (pkg.name !== PACKAGE_NAME) {
    fail('invalid_package', `packageDir must contain the TokenWise package (package.json name must be "${PACKAGE_NAME}").`);
  }
  if (typeof pkg.version !== 'string' || pkg.version.trim().length === 0 || pkg.version.length > 100) {
    fail('invalid_package', 'TokenWise package.json must declare a non-empty version.');
  }
  if (pkg.type !== 'module') {
    fail('invalid_package', 'TokenWise package.json must use "type": "module".');
  }

  const exportValue = typeof pkg.exports === 'string'
    ? pkg.exports
    : isRecord(pkg.exports) ? pkg.exports['.'] : undefined;
  const exportTarget = typeof exportValue === 'string'
    ? exportValue
    : isRecord(exportValue)
      ? (typeof exportValue.import === 'string' ? exportValue.import : exportValue.default)
      : undefined;
  if (typeof exportTarget !== 'string' || !exportTarget.startsWith('./')) {
    fail('invalid_package', 'TokenWise package.json must export the server plugin from its "." entry.');
  }
  const normalizedExport = exportTarget.slice(2);
  if (!safeRelativePath(normalizedExport) || !normalizedExport.startsWith('src/')) {
    fail('invalid_package', 'TokenWise package "." export must point inside src/.');
  }

  const binTargets = typeof pkg.bin === 'string'
    ? [pkg.bin]
    : isRecord(pkg.bin) ? Object.values(pkg.bin).filter(value => typeof value === 'string') : [];
  if (binTargets.length === 0) {
    fail('invalid_package', 'TokenWise package.json must declare a bin entry under bin/.');
  }
  for (const binTarget of binTargets) {
    const normalized = typeof binTarget === 'string' && binTarget.startsWith('./') ? binTarget.slice(2) : binTarget;
    if (typeof normalized !== 'string' || !safeRelativePath(normalized) || !normalized.startsWith('bin/')) {
      fail('invalid_package', 'TokenWise package.json bin entries must point inside bin/.');
    }
  }

  const files = new Map();
  files.set('package.json', {
    data: packageRaw,
    sha256: hashBuffer(packageRaw),
    mode: 0o600,
  });
  const totals = { files: 1, bytes: packageRaw.length };
  await collectFiles(root, 'src', files, totals);
  await collectFiles(root, 'bin', files, totals);

  if (!files.has('src/plugin.js')) {
    fail('invalid_package', 'TokenWise package is missing src/plugin.js.');
  }
  if (!files.has(normalizedExport)) {
    fail('invalid_package', `TokenWise package export target is missing: ${displayPath(normalizedExport)}.`);
  }
  for (const binTarget of binTargets) {
    const normalized = binTarget.startsWith('./') ? binTarget.slice(2) : binTarget;
    if (!files.has(normalized)) {
      fail('invalid_package', `TokenWise package bin target is missing: ${displayPath(normalized)}.`);
    }
  }

  const skill = files.get(SKILL_ASSET);
  if (!skill) fail('invalid_package', `TokenWise package is missing ${SKILL_ASSET}.`);
  try {
    parseRoutingSkill(skill.data.toString('utf8'));
  } catch {
    fail('invalid_package', `TokenWise package has invalid skill metadata or an empty body at ${SKILL_ASSET}.`);
  }

  const markerFiles = {};
  for (const key of [...files.keys()].sort()) markerFiles[key] = files.get(key).sha256;
  return {
    files,
    version: pkg.version.trim(),
    markerFiles,
  };
}

function isValidMarker(value) {
  if (!isRecord(value)) return false;
  if (value.schemaVersion !== MARKER_SCHEMA_VERSION || value.kind !== MARKER_KIND) return false;
  if (!isRecord(value.plugin) || value.plugin.id !== PLUGIN_ID || value.plugin.name !== PACKAGE_NAME) return false;
  if (typeof value.plugin.version !== 'string' || value.plugin.version.length === 0 || value.plugin.version.length > 100) return false;
  if (!isRecord(value.files)) return false;
  const keys = Object.keys(value.files);
  if (keys.length === 0) return false;
  if (!keys.includes('package.json') || !keys.includes('src/plugin.js')) return false;
  for (const key of keys) {
    if (key === MARKER_FILE_NAME || !safeRelativePath(key)) return false;
    if (typeof value.files[key] !== 'string' || !SHA256_PATTERN.test(value.files[key])) return false;
  }
  return true;
}

async function readOwnedMarker(target) {
  const markerPath = join(target, MARKER_FILE_NAME);
  let info;
  try {
    info = await lstatIfExists(markerPath);
  } catch (error) {
    throw ioFailure('inspect', target, error);
  }
  if (!info || !info.isFile() || info.isSymbolicLink()) return undefined;
  let raw;
  try {
    raw = await readFile(markerPath, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw ioFailure('read the registration marker for', target, error);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return isValidMarker(parsed) ? parsed : undefined;
}

function expectedDirectories(files) {
  const directories = new Set();
  for (const file of files) {
    const parts = file.split('/');
    for (let index = 1; index < parts.length; index++) {
      directories.add(parts.slice(0, index).join('/'));
    }
  }
  return directories;
}

async function scanTree(root) {
  const entries = [];
  async function walk(directory, prefix) {
    let listing;
    try {
      listing = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      throw ioFailure('inspect', root, error);
    }
    listing.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of listing) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = join(directory, entry.name);
      let info;
      try {
        info = await lstat(absolute);
      } catch (error) {
        throw ioFailure('inspect', absolute, error);
      }
      if (info.isSymbolicLink()) {
        entries.push({ rel, type: 'symlink', absolute });
      } else if (info.isDirectory()) {
        entries.push({ rel, type: 'directory', absolute });
        await walk(absolute, rel);
      } else if (info.isFile()) {
        entries.push({ rel, type: 'file', absolute });
      } else {
        entries.push({ rel, type: 'other', absolute });
      }
    }
  }
  await walk(root, '');
  return entries;
}

function treeHasOnlyOwnedEntries(entries, marker) {
  const expectedFiles = new Set(Object.keys(marker.files));
  const expectedDirs = expectedDirectories(expectedFiles);
  for (const entry of entries) {
    if (entry.rel === MARKER_FILE_NAME) {
      if (entry.type !== 'file') return false;
      continue;
    }
    if (entry.type === 'directory') {
      if (!expectedDirs.has(entry.rel)) return false;
      continue;
    }
    if (entry.type !== 'file' || !expectedFiles.has(entry.rel)) return false;
  }
  return true;
}

async function treeMatchesExactRegistration(entries, marker) {
  if (!treeHasOnlyOwnedEntries(entries, marker)) return false;
  const seenFiles = new Set();
  for (const entry of entries) {
    if (entry.type !== 'file' || entry.rel === MARKER_FILE_NAME) continue;
    seenFiles.add(entry.rel);
    let data;
    try {
      data = await readFile(entry.absolute);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false;
      throw ioFailure('read', entry.absolute, error);
    }
    if (hashBuffer(data) !== marker.files[entry.rel]) return false;
  }
  return seenFiles.size === Object.keys(marker.files).length;
}

function filesMatchMarker(actual, expected) {
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (actualKeys.length !== expectedKeys.length) return false;
  for (let index = 0; index < actualKeys.length; index++) {
    const key = actualKeys[index];
    if (key !== expectedKeys[index] || actual[key] !== expected[key]) return false;
  }
  return true;
}

function markerDocument(snapshot) {
  return {
    schemaVersion: MARKER_SCHEMA_VERSION,
    kind: MARKER_KIND,
    plugin: {
      id: PLUGIN_ID,
      name: PACKAGE_NAME,
      version: snapshot.version,
    },
    files: snapshot.markerFiles,
  };
}

async function writeStagedRegistration(staging, snapshot) {
  await mkdir(staging, { mode: 0o700 });
  try {
    for (const rel of [...snapshot.files.keys()].sort()) {
      const entry = snapshot.files.get(rel);
      const absolute = join(staging, ...rel.split('/'));
      await mkdir(dirname(absolute), { recursive: true, mode: 0o700 });
      await writeFile(absolute, entry.data, { mode: entry.mode, flag: 'wx' });
      await chmod(absolute, entry.mode);
    }
    const marker = markerDocument(snapshot);
    const markerPath = join(staging, MARKER_FILE_NAME);
    await writeFile(markerPath, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await chmod(markerPath, 0o600);
  } catch (error) {
    if (error instanceof RegistrationError) throw error;
    throw ioFailure('write', staging, error);
  }
}

function conflictError(target, action) {
  return new RegistrationError(
    'path_conflict',
    sanitizeText(
      `Refusing to ${action} ${displayPath(target)} because it is not a TokenWise-generated plugin registration. `
      + 'Move or remove that path yourself, then retry; TokenWise never overwrites competing files.',
    ),
  );
}

function unexpectedEntriesError(target, action) {
  return new RegistrationError(
    'path_conflict',
    sanitizeText(
      `Refusing to ${action} ${displayPath(target)} because the TokenWise registration contains unexpected entries `
      + 'or symbolic links. Inspect that directory and remove the extra files or links, then retry.',
    ),
  );
}

export async function pluginStatus({ configHome } = {}) {
  const { target } = resolveRegistrationPaths(configHome);
  let info;
  try {
    info = await lstatIfExists(target);
  } catch (error) {
    throw ioFailure('inspect', target, error);
  }
  const unavailable = { path: target, installed: false, skillBundle: 'unavailable' };
  if (!info?.isDirectory() || info.isSymbolicLink()) return unavailable;
  const marker = await readOwnedMarker(target);
  if (!marker) return unavailable;
  const entries = await scanTree(target);
  const installed = await treeMatchesExactRegistration(entries, marker);
  if (!Object.hasOwn(marker.files, SKILL_ASSET)) {
    return { path: target, installed, skillBundle: installed ? 'legacy' : 'unavailable' };
  }
  const skillFile = entries.find(entry => entry.rel === SKILL_ASSET);
  if (!skillFile) return { path: target, installed: false, skillBundle: 'missing' };
  if (skillFile.type === 'file') {
    try {
      const buffer = await readFile(skillFile.absolute);
      if (hashBuffer(buffer) === marker.files[SKILL_ASSET]) {
        parseRoutingSkill(buffer.toString('utf8'));
        return { path: target, installed, skillBundle: 'verified' };
      }
    } catch {
      // The bundle cannot be verified, even if the rest of the tree is intact.
    }
  }
  return { path: target, installed: false, skillBundle: 'invalid' };
}

export async function registerPlugin({ configHome, packageDir } = {}) {
  const paths = resolveRegistrationPaths(configHome);
  const snapshot = await readPackageSnapshot(packageDir);

  let targetInfo;
  try {
    targetInfo = await lstatIfExists(paths.target);
  } catch (error) {
    throw ioFailure('inspect', paths.target, error);
  }

  let targetExists = false;
  if (targetInfo) {
    if (targetInfo.isSymbolicLink() || !targetInfo.isDirectory()) {
      throw conflictError(paths.target, 'replace');
    }
    const marker = await readOwnedMarker(paths.target);
    if (!marker) {
      throw conflictError(paths.target, 'replace');
    }
    const entries = await scanTree(paths.target);
    if (!treeHasOnlyOwnedEntries(entries, marker)) {
      throw unexpectedEntriesError(paths.target, 'update');
    }
    const sameFiles = filesMatchMarker(marker.files, snapshot.markerFiles);
    if (
      marker.plugin.version === snapshot.version
      && sameFiles
      && await treeMatchesExactRegistration(entries, marker)
    ) {
      return { path: paths.target, changed: false };
    }
    targetExists = true;
  }

  try {
    await mkdir(paths.opencodeRoot, { recursive: true, mode: 0o700 });
    await mkdir(paths.pluginsRoot, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw ioFailure('create', paths.pluginsRoot, error);
  }

  const token = `${process.pid}-${randomBytes(8).toString('hex')}`;
  const staging = join(paths.opencodeRoot, `.tokenwise-registration-stage-${token}`);
  const backup = join(paths.opencodeRoot, `.tokenwise-registration-backup-${token}`);

  try {
    await writeStagedRegistration(staging, snapshot);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  if (!targetExists) {
    try {
      await rename(staging, paths.target);
      return { path: paths.target, changed: true };
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      if (['EEXIST', 'ENOTEMPTY', 'EISDIR', 'ENOTDIR'].includes(errorCode(error))) {
        throw conflictError(paths.target, 'replace');
      }
      throw ioFailure('install', paths.target, error);
    }
  }

  try {
    await rename(paths.target, backup);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw ioFailure('stage an update for', paths.target, error);
  }
  try {
    await rename(staging, paths.target);
  } catch (error) {
    try {
      await rename(backup, paths.target);
    } catch {
      // Keep the original failure; the backup path is reported in the message below.
    }
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw ioFailure('replace', paths.target, error);
  }
  await rm(backup, { recursive: true, force: true }).catch(() => {});
  return { path: paths.target, changed: true };
}

export async function unregisterPlugin({ configHome } = {}) {
  const { target } = resolveRegistrationPaths(configHome);
  let info;
  try {
    info = await lstatIfExists(target);
  } catch (error) {
    throw ioFailure('inspect', target, error);
  }
  if (!info) return { path: target, changed: false };
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw conflictError(target, 'remove');
  }
  const marker = await readOwnedMarker(target);
  if (!marker) {
    throw conflictError(target, 'remove');
  }
  const entries = await scanTree(target);
  if (!treeHasOnlyOwnedEntries(entries, marker)) {
    throw unexpectedEntriesError(target, 'remove');
  }
  try {
    await rm(target, { recursive: true, force: false });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { path: target, changed: false };
    throw ioFailure('remove', target, error);
  }
  return { path: target, changed: true };
}
