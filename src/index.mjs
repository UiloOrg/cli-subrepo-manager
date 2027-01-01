import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class UsageError extends Error {}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_VERSION = 1;
const CACHE_RELATIVE = '.uilo/subrepo-manager.cache.json';

const normalizeSlashes = (value) => value.replaceAll('\\', '/');

const runGit = (args, { cwd, env, timeout = DEFAULT_TIMEOUT_MS } = {}) => {
  const result = spawnSync('git', args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
};

const gitError = (result) => result.stderr.trim() || result.stdout.trim() || 'git command failed';

export const findRepoRoot = (cwd = process.cwd()) => {
  const result = runGit(['rev-parse', '--show-toplevel'], { cwd });
  if (!result.ok) throw new UsageError(`Not inside a git repository: ${cwd}`);
  return path.resolve(result.stdout.trim());
};

const parseNullConfig = (stdout) => {
  const map = new Map();
  for (const token of stdout.split('\0')) {
    if (!token) continue;
    const index = token.indexOf('\n');
    const key = index === -1 ? token : token.slice(0, index);
    const value = index === -1 ? '' : token.slice(index + 1);
    map.set(key, value);
  }
  return map;
};

export const parseGitmodules = (root) => {
  const file = path.join(root, '.gitmodules');
  if (!fs.existsSync(file)) return [];
  const result = runGit(['config', '--file', file, '--list', '--null'], { cwd: root });
  if (!result.ok) throw new UsageError(`Invalid .gitmodules: ${gitError(result)}`);
  const map = parseNullConfig(result.stdout);
  const byName = new Map();
  for (const [key, value] of map) {
    const match = key.match(/^submodule\.(.+)\.(path|url|branch|update)$/);
    if (!match) continue;
    const [, name, field] = match;
    const entry = byName.get(name) ?? { name };
    entry[field] = value;
    byName.set(name, entry);
  }
  return [...byName.values()]
    .filter((entry) => entry.path || entry.url)
    .sort((left, right) => (left.path ?? '').localeCompare(right.path ?? ''));
};

const readGitlinks = (root) => {
  const result = runGit(['ls-files', '--stage'], { cwd: root });
  if (!result.ok) throw new UsageError(`Unable to read git index: ${gitError(result)}`);
  const links = new Map();
  for (const line of result.stdout.split('\n')) {
    if (!line) continue;
    const match = line.match(/^(\d{6}) ([0-9a-f]+) (\d)\t(.+)$/);
    if (!match) continue;
    const [, mode, sha, , filePath] = match;
    if (mode === '160000') links.set(normalizeSlashes(filePath), { mode, sha });
  }
  return links;
};

const hasUrlCredentials = (url) => {
  const schemeMatch = url.match(/^([a-z][a-z0-9+.-]*):\/\/([^/]*)/i);
  if (schemeMatch) {
    const [, scheme, authority] = schemeMatch;
    const at = authority.lastIndexOf('@');
    if (at !== -1) {
      const userinfo = authority.slice(0, at);
      if (userinfo.includes(':')) return true;
      if (/^https?$/i.test(scheme) && userinfo.length > 0) return true;
    }
  }
  return /^[^/@\s]+:[^/@\s]+@[^:]+:/.test(url);
};

const isHttpUrl = (url) => /^https?:\/\//i.test(url);
const isSshUrl = (url) => /^ssh:\/\//i.test(url) || /^[^/@\s]+@[^:]+:/.test(url);

const hasSymlinkAncestor = (root, relativePath) => {
  const segments = normalizeSlashes(relativePath).split('/').filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }
  return false;
};

const validateEntries = (root, entries) => {
  const errors = [];
  const links = readGitlinks(root);
  const seenPaths = new Map();
  for (const entry of entries) {
    const label = entry.path || entry.name || '<unnamed>';
    if (!entry.name || !label)
      errors.push({
        path: label,
        code: 'INVALID_ENTRY',
        message: 'Missing submodule name or path',
      });
    if (!entry.url)
      errors.push({ path: label, code: 'MISSING_URL', message: 'Missing submodule url' });
    else if (hasUrlCredentials(entry.url)) {
      errors.push({
        path: label,
        code: 'URL_CREDENTIALS',
        message: 'Submodule url contains credentials',
      });
    }
    if (!entry.path) continue;
    const normalized = path.posix.normalize(normalizeSlashes(entry.path));
    if (
      path.posix.isAbsolute(normalized) ||
      normalized === '..' ||
      normalized.startsWith('../') ||
      normalized === '.' ||
      normalized.startsWith('/')
    ) {
      errors.push({
        path: label,
        code: 'INVALID_PATH',
        message: 'Submodule path escapes repository root',
      });
      continue;
    }
    if (normalized !== normalizeSlashes(entry.path)) {
      errors.push({
        path: label,
        code: 'INVALID_PATH',
        message: 'Submodule path must be normalized relative path',
      });
    }
    if (seenPaths.has(normalized)) {
      errors.push({
        path: label,
        code: 'DUPLICATE_PATH',
        message: `Duplicate submodule path: ${normalized}`,
      });
    }
    seenPaths.set(normalized, entry);
    if (hasSymlinkAncestor(root, normalized)) {
      errors.push({
        path: label,
        code: 'SYMLINK_PATH',
        message: 'Submodule path contains a symbolic link',
      });
    }
    if (!links.has(normalized)) {
      errors.push({
        path: label,
        code: 'MISSING_GITLINK',
        message: 'No gitlink found in index for submodule path',
      });
    }
  }
  return { errors, links };
};

const globToRegExp = (pattern) => {
  const normalized = normalizeSlashes(pattern).replace(/^\.\//, '');
  let source = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*' && normalized[i + 1] === '*') {
      source += '.*';
      i += 1;
    } else if (ch === '*') {
      source += '[^/]*';
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += ch.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
};

const matchesSelector = (entryPath, paths) =>
  paths.length === 0 ||
  paths.some((item) => entryPath === item || entryPath.startsWith(`${item.replace(/\/+$/, '')}/`));

const matchesExclude = (entryPath, excludes) =>
  excludes.some((pattern) => globToRegExp(pattern).test(entryPath));

const normalizeUrlForCache = (url) => url.replace(/\/+$/, '');

const userFingerprint = (root) => {
  const email = runGit(['config', '--get', 'user.email'], { cwd: root }).stdout.trim();
  let username = '';
  try {
    username = os.userInfo().username;
  } catch {
    username = '';
  }
  return crypto.createHash('sha256').update(`${email}\0${username}`).digest('hex').slice(0, 16);
};

const cacheKey = (url, root) =>
  crypto
    .createHash('sha256')
    .update(`${normalizeUrlForCache(url)}\0${userFingerprint(root)}`)
    .digest('hex');

const resolveCacheFile = (root, cacheFile) => {
  if (!cacheFile) return path.join(root, CACHE_RELATIVE);
  return path.isAbsolute(cacheFile) ? cacheFile : path.resolve(root, cacheFile);
};

const readCache = (file) => {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new UsageError(`Refusing symbolic-link cache file: ${file}`);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed?.version !== CACHE_VERSION || typeof parsed.entries !== 'object') {
      return { version: CACHE_VERSION, entries: {} };
    }
    return parsed;
  } catch (error) {
    if (error instanceof UsageError) throw error;
    return { version: CACHE_VERSION, entries: {} };
  }
};

const writeCache = (file, data) => {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new UsageError(`Refusing symbolic-link cache file: ${file}`);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (error.code !== 'ENOENT') throw error;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
};

const createCache = ({ root, cacheFile, ttlMs }) => {
  const file = resolveCacheFile(root, cacheFile);
  const data = readCache(file);
  let dirty = false;
  const now = () => Date.now();
  const isFresh = (entry) =>
    entry && typeof entry.expiresAt === 'string' && Date.parse(entry.expiresAt) > now();
  const cache = {
    file,
    ttlMs,
    get(url) {
      const entry = data.entries[cacheKey(url, root)];
      return isFresh(entry) ? entry : null;
    },
    raw(url, userRoot = root) {
      return data.entries[cacheKey(url, userRoot)];
    },
    set(url, patch, userRoot = root) {
      const key = cacheKey(url, userRoot);
      const checkedAt = new Date(now()).toISOString();
      data.entries[key] = {
        ...(data.entries[key] ?? {}),
        ...patch,
        url: normalizeUrlForCache(url),
        checkedAt,
        expiresAt: new Date(now() + ttlMs).toISOString(),
      };
      dirty = true;
    },
    remove(url, userRoot = root) {
      const key = cacheKey(url, userRoot);
      if (key in data.entries) {
        Reflect.deleteProperty(data.entries, key);
        dirty = true;
        return true;
      }
      return false;
    },
    clear() {
      data.entries = {};
      dirty = true;
    },
    entries() {
      return Object.values(data.entries);
    },
    save(force = false) {
      if ((dirty || force) && !forceDisabled) {
        writeCache(file, data);
        dirty = false;
      }
    },
    setForceDisabled(value) {
      forceDisabled = value;
    },
  };
  let forceDisabled = false;
  return cache;
};

const classifyProbeFailure = (result) => {
  if (result.error) {
    if (result.error.code === 'ETIMEDOUT' || result.error.code === 'ESRCH' || result.signal) {
      return { result: 'error', reason: 'timeout' };
    }
    return { result: 'error', reason: 'spawn' };
  }
  const text = `${result.stderr}\n${result.stdout}`;
  if (
    /authentication failed|permission denied|could not read (username|password)|terminal prompts disabled|repository not found|repository does not exist|not found|access denied|http basic: access denied|invalid username or password|host key verification failed|does not appear to be a git repository|does not exist|(?:returned error|http)[: ]+40[13]/i.test(
      text,
    )
  ) {
    return { result: 'denied', reason: 'auth-or-not-found' };
  }
  if (
    /could not resolve host|connection refused|timed out|operation timed out|failed to connect|ssl|certificate|tls|temporary failure|429|500|502|503|504|early eof|unexpected disconnect|network is unreachable/i.test(
      text,
    )
  ) {
    return { result: 'error', reason: 'network' };
  }
  return { result: 'error', reason: 'unknown' };
};

const cleanEnvForProbe = (baseEnv, anonymous) => {
  const env = { ...baseEnv, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_ASKPASS;
  if (anonymous) {
    env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
    env.GIT_CONFIG_NOSYSTEM = '1';
  }
  return env;
};

const localExtraHeaderKeys = (root) => {
  const result = runGit(['config', '--local', '--get-regexp', '^http\\..*\\.extraheader$'], {
    cwd: root,
  });
  if (!result.ok) return [];
  return result.stdout
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0])
    .filter(Boolean);
};

export const probeRemote = ({ root, url, anonymous = false, timeoutMs = DEFAULT_TIMEOUT_MS }) => {
  if (anonymous && isSshUrl(url)) {
    return { result: 'unknown', reason: 'anonymous-ssh-unsupported' };
  }
  const args = [];
  if (anonymous) {
    args.push('-c', 'credential.helper=', '-c', 'core.askPass=', '-c', 'http.extraHeader=');
    for (const key of localExtraHeaderKeys(root)) args.push('-c', `${key}=`);
  } else {
    args.push('-c', 'core.askPass=');
  }
  args.push('-c', 'protocol.file.allow=always', 'ls-remote', url, 'HEAD');
  const result = runGit(args, {
    cwd: root,
    env: cleanEnvForProbe(process.env, anonymous),
    timeout: timeoutMs,
  });
  if (result.ok) return { result: 'allowed', reason: 'ok' };
  return classifyProbeFailure(result);
};

const resolveEntryUrl = (root, url) => {
  if (!url || (!/^\.\.?\//.test(url) && !/^\.\.?$/.test(url))) return url;
  const origin = runGit(['config', '--get', 'remote.origin.url'], { cwd: root }).stdout.trim();
  if (!origin) return url;
  try {
    const parsed = new URL(url, origin.endsWith('/') ? origin : `${origin}/`);
    return parsed.toString().replace(/\/$/, '');
  } catch {
    const base = origin.slice(0, origin.lastIndexOf('/') + 1);
    return path.posix.normalize(`${base}${url}`);
  }
};

const resolveProbeResult = ({
  root,
  url,
  cache,
  refresh,
  timeoutMs,
  dryRun,
  forceVisibility = false,
}) => {
  const resolvedUrl = resolveEntryUrl(root, url);
  const cached = !refresh ? cache.get(resolvedUrl) : null;
  if (cached && cached.result && !forceVisibility) {
    return {
      permission: cached.result,
      visibility: cached.visibility,
      method: cached.method,
      reason: cached.reason,
      cached: true,
    };
  }
  let visibility = cached?.visibility;
  let anonymousReason = cached?.reason;
  if (forceVisibility || !visibility) {
    if (
      isHttpUrl(resolvedUrl) ||
      resolvedUrl.startsWith('file://') ||
      path.isAbsolute(resolvedUrl)
    ) {
      const anonymous = probeRemote({ root, url: resolvedUrl, anonymous: true, timeoutMs });
      if (anonymous.result === 'allowed') {
        visibility = 'public';
        anonymousReason = 'ok';
      } else if (anonymous.result === 'denied') {
        visibility = 'restricted';
        anonymousReason = anonymous.reason;
      } else {
        visibility = 'unknown';
        anonymousReason = anonymous.reason;
      }
    } else {
      visibility = 'unknown';
      anonymousReason = 'anonymous-ssh-unsupported';
    }
  }
  if (visibility === 'public' && !forceVisibility) {
    if (!dryRun) {
      cache.set(resolvedUrl, {
        result: 'allowed',
        visibility,
        method: 'git-ls-remote-anonymous',
        reason: 'ok',
      });
    }
    return {
      permission: 'allowed',
      visibility,
      method: 'git-ls-remote-anonymous',
      reason: 'ok',
      cached: false,
    };
  }
  const currentCached = !refresh ? cache.get(resolvedUrl) : null;
  let permission = currentCached?.result ?? null;
  let reason = currentCached?.reason ?? null;
  let method = currentCached?.method ?? null;
  if (!permission || refresh || forceVisibility) {
    const current = probeRemote({ root, url: resolvedUrl, anonymous: false, timeoutMs });
    permission = current.result;
    reason = current.reason;
    method = 'git-ls-remote';
  }
  if (!dryRun && permission !== 'error') {
    cache.set(resolvedUrl, {
      result: permission,
      visibility,
      method,
      reason: reason === anonymousReason ? reason : (reason ?? anonymousReason),
    });
  }
  return { permission, visibility, method, reason, cached: false };
};

const emptyDirectory = (dir) => {
  try {
    return fs.readdirSync(dir).length === 0;
  } catch {
    return false;
  }
};

const getSubmoduleState = (root, entry, gitlink) => {
  const fullPath = path.join(root, entry.path);
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing', fullPath };
    return { status: 'invalid', reason: 'stat-failed', fullPath };
  }
  if (stat.isSymbolicLink()) return { status: 'invalid', reason: 'symlink', fullPath };
  if (!stat.isDirectory()) return { status: 'invalid', reason: 'not-directory', fullPath };
  if (emptyDirectory(fullPath)) return { status: 'missing', fullPath };
  const inside = runGit(['rev-parse', '--show-toplevel'], { cwd: fullPath });
  if (!inside.ok) return { status: 'invalid', reason: 'not-git-repository', fullPath };
  const head = runGit(['rev-parse', 'HEAD'], { cwd: fullPath });
  const status = runGit(['status', '--porcelain'], { cwd: fullPath });
  if (!head.ok || !status.ok)
    return { status: 'invalid', reason: 'unreadable-repository', fullPath };
  if (status.stdout.trim()) return { status: 'dirty', head: head.stdout.trim(), fullPath };
  if (gitlink && head.stdout.trim() === gitlink.sha)
    return { status: 'up-to-date', head: head.stdout.trim(), fullPath };
  return { status: 'outdated', head: head.stdout.trim(), fullPath };
};

const warningFromResolution = (entry, resolution) => {
  if (entry.update === 'none') return null;
  if (resolution.visibility === 'public') return null;
  if (resolution.visibility === 'restricted') {
    if (resolution.permission === 'allowed') {
      return { code: 'NON_PUBLIC_SUBMODULE_WITHOUT_UPDATE_NONE', fatal: false };
    }
    if (resolution.permission === 'denied') {
      return { code: 'NON_PUBLIC_SUBMODULE_NO_PERMISSION', fatal: true };
    }
    return { code: 'NON_PUBLIC_SUBMODULE_WITHOUT_UPDATE_NONE', fatal: true };
  }
  if (resolution.permission === 'denied') {
    return { code: 'NON_PUBLIC_SUBMODULE_NO_PERMISSION', fatal: true };
  }
  if (resolution.permission === 'allowed') {
    return { code: 'SUBMODULE_VISIBILITY_UNKNOWN', fatal: false };
  }
  return { code: 'SUBMODULE_VISIBILITY_UNKNOWN', fatal: true };
};

const performUpdate = (root, entry, timeoutMs) => {
  const syncResult = runGit(['submodule', 'sync', '--', entry.path], {
    cwd: root,
    timeout: timeoutMs,
  });
  const args = [
    '-c',
    `submodule.${entry.name}.update=checkout`,
    '-c',
    `submodule.${entry.name}.ignore=none`,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'update',
    '--init',
    '--checkout',
    '--',
    entry.path,
  ];
  const updateResult = runGit(args, { cwd: root, timeout: timeoutMs });
  if (updateResult.ok) return { ok: true, detail: syncResult.ok ? '' : gitError(syncResult) };
  return { ok: false, detail: gitError(updateResult) };
};

const addAction = (actions, action) => {
  actions.push(action);
  return action;
};

const summarizeActions = (actions) => {
  const summary = {
    total: actions.length,
    upToDate: 0,
    initialized: 0,
    updated: 0,
    skippedDenied: 0,
    dirty: 0,
    invalid: 0,
    error: 0,
    warnings: 0,
  };
  for (const action of actions) {
    if (action.status === 'up-to-date') summary.upToDate += 1;
    else if (action.status === 'initialized') summary.initialized += 1;
    else if (action.status === 'updated') summary.updated += 1;
    else if (action.status === 'skipped-denied') summary.skippedDenied += 1;
    else if (action.status === 'dirty') summary.dirty += 1;
    else if (action.status === 'invalid') summary.invalid += 1;
    else if (action.status === 'error') summary.error += 1;
    if (action.fatal && action.status !== 'error') summary.error += 1;
    if (action.warning) summary.warnings += 1;
  }
  return summary;
};

const resolveUngatedResolution = ({
  root,
  entry,
  cache,
  state,
  refreshPermissions,
  timeoutMs,
  dryRun,
}) => {
  if (state.status === 'up-to-date' && !refreshPermissions) {
    const cached = cache.get(resolveEntryUrl(root, entry.url));
    if (cached?.visibility === 'public' || !cached) {
      return resolveProbeResult({
        root,
        url: entry.url,
        cache,
        refresh: false,
        timeoutMs,
        dryRun,
      });
    }
    return {
      permission: cached.result,
      visibility: cached.visibility,
      method: cached.method,
      reason: cached.reason,
      cached: true,
    };
  }
  return resolveProbeResult({
    root,
    url: entry.url,
    cache,
    refresh: refreshPermissions,
    timeoutMs,
    dryRun,
  });
};

const syncChildRepository = ({
  recursive,
  fullPath,
  cache,
  excludes,
  refreshPermissions,
  dryRun,
  timeoutMs,
  display,
  actions,
  rawActions,
  depth,
}) => {
  if (!recursive) return;
  syncRepository({
    root: fullPath,
    cache,
    selectedPaths: [],
    excludes,
    recursive,
    refreshPermissions,
    dryRun,
    timeoutMs,
    prefix: display,
    actions,
    rawActions,
    depth: depth + 1,
  });
};

const addUpdateFailureAction = ({
  root,
  entry,
  base,
  resolution,
  cache,
  timeoutMs,
  dryRun,
  updateResult,
  actions,
}) => {
  if (resolution.cached) {
    const fresh = resolveProbeResult({
      root,
      url: entry.url,
      cache,
      refresh: true,
      timeoutMs,
      dryRun,
    });
    const freshWarning = warningFromResolution(entry, fresh);
    addAction(actions, {
      ...base,
      status: fresh.permission === 'denied' ? 'skipped-denied' : 'error',
      permission: fresh.permission,
      visibility: fresh.visibility,
      warning: freshWarning?.code,
      reason: fresh.reason,
      message: updateResult.detail,
    });
    return;
  }
  const warning = warningFromResolution(entry, resolution);
  addAction(actions, {
    ...base,
    status: 'error',
    permission: resolution.permission,
    visibility: resolution.visibility,
    warning: warning?.code,
    reason: 'update-failed',
    message: updateResult.detail,
  });
};

const syncRepository = ({
  root,
  cache,
  selectedPaths = [],
  excludes = [],
  recursive = false,
  refreshPermissions = false,
  dryRun = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  prefix = '',
  actions = [],
  rawActions = [],
  depth = 0,
}) => {
  if (depth > 8) return;
  const entries = parseGitmodules(root);
  const { errors, links } = validateEntries(root, entries);
  const structuralErrors = errors.filter(
    (error) =>
      matchesSelector(error.path, selectedPaths) &&
      !matchesExclude(prefix ? `${prefix}/${error.path}` : error.path, excludes),
  );
  if (structuralErrors.length > 0) {
    for (const error of structuralErrors) {
      addAction(actions, {
        path: prefix ? `${prefix}/${error.path}` : error.path,
        status: 'invalid',
        reason: error.code,
        message: error.message,
      });
    }
    return;
  }
  for (const entry of entries) {
    const display = prefix ? `${prefix}/${entry.path}` : entry.path;
    if (!matchesSelector(display, selectedPaths) && !matchesSelector(entry.path, selectedPaths))
      continue;
    if (matchesExclude(display, excludes)) continue;
    const gitlink = links.get(entry.path);
    if (!gitlink) continue;
    const state = getSubmoduleState(root, entry, gitlink);
    const base = {
      path: display,
      url: entry.url,
      update: entry.update ?? null,
      branch: entry.branch ?? null,
    };
    if (state.status === 'invalid') {
      addAction(actions, { ...base, status: 'invalid', reason: state.reason });
      continue;
    }
    if (state.status === 'dirty') {
      addAction(actions, {
        ...base,
        status: 'dirty',
        head: state.head,
        gitlink: gitlink.sha,
        reason: 'dirty',
      });
      continue;
    }
    const gated = entry.update === 'none';
    let resolution = null;
    if (gated) {
      if (state.status !== 'up-to-date' || refreshPermissions) {
        resolution = resolveProbeResult({
          root,
          url: entry.url,
          cache,
          refresh: refreshPermissions,
          timeoutMs,
          dryRun,
        });
      }
      if (state.status === 'up-to-date') {
        addAction(actions, {
          ...base,
          status: 'up-to-date',
          head: state.head,
          gitlink: gitlink.sha,
          permission:
            resolution?.permission ??
            cache.get(resolveEntryUrl(root, entry.url))?.result ??
            'unknown',
          visibility: resolution?.visibility ?? null,
        });
        syncChildRepository({
          recursive,
          fullPath: state.fullPath,
          cache,
          excludes,
          refreshPermissions,
          dryRun,
          timeoutMs,
          display,
          actions,
          rawActions,
          depth,
        });
        continue;
      }
      if (resolution?.permission === 'denied') {
        addAction(actions, {
          ...base,
          status: 'skipped-denied',
          permission: 'denied',
          visibility: resolution.visibility,
        });
        continue;
      }
      if (resolution?.permission === 'error') {
        addAction(actions, {
          ...base,
          status: 'error',
          permission: 'error',
          reason: resolution.reason,
          message: 'Permission probe failed',
        });
        continue;
      }
    } else {
      resolution = resolveUngatedResolution({
        root,
        entry,
        cache,
        state,
        refreshPermissions,
        timeoutMs,
        dryRun,
      });
      const warning = warningFromResolution(entry, resolution);
      if (state.status === 'up-to-date') {
        addAction(actions, {
          ...base,
          status: 'up-to-date',
          head: state.head,
          gitlink: gitlink.sha,
          permission: resolution.permission,
          visibility: resolution.visibility,
          warning: warning?.code,
          reason: warning?.code ?? 'ok',
        });
        syncChildRepository({
          recursive,
          fullPath: state.fullPath,
          cache,
          excludes,
          refreshPermissions,
          dryRun,
          timeoutMs,
          display,
          actions,
          rawActions,
          depth,
        });
        continue;
      }
      if (resolution.permission === 'denied') {
        addAction(actions, {
          ...base,
          status: 'skipped-denied',
          permission: 'denied',
          visibility: resolution.visibility,
          warning: warning?.code,
          reason: warning?.code ?? 'denied',
          fatal: Boolean(warning?.fatal),
        });
        continue;
      }
      if (resolution.permission === 'error') {
        addAction(actions, {
          ...base,
          status: 'error',
          permission: 'error',
          visibility: resolution.visibility,
          reason: resolution.reason,
          warning: warning?.code,
          message: 'Permission probe failed',
        });
        continue;
      }
      if (dryRun) {
        addAction(actions, {
          ...base,
          status: state.status === 'missing' ? 'would-initialize' : 'would-update',
          permission: resolution.permission,
          visibility: resolution.visibility,
          warning: warning?.code,
          reason: warning?.code ?? 'dry-run',
        });
        continue;
      }
      const updateResult = performUpdate(root, entry, timeoutMs);
      if (!updateResult.ok) {
        addUpdateFailureAction({
          root,
          entry,
          base,
          resolution,
          cache,
          timeoutMs,
          dryRun,
          updateResult,
          actions,
        });
        continue;
      }
      const updatedState = getSubmoduleState(root, entry, gitlink);
      addAction(actions, {
        ...base,
        status: state.status === 'missing' ? 'initialized' : 'updated',
        head: updatedState.head,
        gitlink: gitlink.sha,
        permission: resolution.permission,
        visibility: resolution.visibility,
        warning: warning?.code,
        reason: warning?.code ?? 'ok',
      });
      syncChildRepository({
        recursive,
        fullPath: updatedState.fullPath,
        cache,
        excludes,
        refreshPermissions,
        dryRun,
        timeoutMs,
        display,
        actions,
        rawActions,
        depth,
      });
    }
    if (gated) {
      if (dryRun) {
        addAction(actions, {
          ...base,
          status: state.status === 'missing' ? 'would-initialize' : 'would-update',
          permission: resolution.permission,
          visibility: resolution.visibility,
          reason: 'dry-run',
        });
        continue;
      }
      const updateResult = performUpdate(root, entry, timeoutMs);
      if (!updateResult.ok) {
        addAction(actions, {
          ...base,
          status: 'error',
          permission: resolution.permission,
          visibility: resolution.visibility,
          reason: 'update-failed',
          message: updateResult.detail,
        });
        continue;
      }
      const updatedState = getSubmoduleState(root, entry, gitlink);
      addAction(actions, {
        ...base,
        status: state.status === 'missing' ? 'initialized' : 'updated',
        head: updatedState.head,
        gitlink: gitlink.sha,
        permission: resolution.permission,
        visibility: resolution.visibility,
        reason: 'ok',
      });
      syncChildRepository({
        recursive,
        fullPath: updatedState.fullPath,
        cache,
        excludes,
        refreshPermissions,
        dryRun,
        timeoutMs,
        display,
        actions,
        rawActions,
        depth,
      });
    }
  }
};

export const runSync = ({
  root = process.cwd(),
  paths = [],
  exclude = [],
  recursive = false,
  refreshPermissions = false,
  dryRun = false,
  cacheFile,
  cacheTtlSeconds,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) => {
  const repoRoot = findRepoRoot(root);
  const ttlMs = cacheTtlSeconds ? Number(cacheTtlSeconds) * 1000 : DEFAULT_TTL_MS;
  const cache = createCache({ root: repoRoot, cacheFile, ttlMs });
  cache.setForceDisabled(dryRun);
  const actions = [];
  const selectedPaths = paths.map((item) => normalizeSlashes(item).replace(/^\.\//, ''));
  syncRepository({
    root: repoRoot,
    cache,
    selectedPaths,
    excludes: exclude.map(normalizeSlashes),
    recursive,
    refreshPermissions,
    dryRun,
    timeoutMs,
    actions,
  });
  if (!dryRun) cache.save();
  const summary = summarizeActions(actions);
  const ok = summary.error === 0 && summary.invalid === 0 && summary.dirty === 0;
  return { ok, actions, summary };
};

export const runStatus = ({
  root = process.cwd(),
  paths = [],
  recursive = false,
  cacheFile,
  cacheTtlSeconds,
} = {}) => {
  const repoRoot = findRepoRoot(root);
  const ttlMs = cacheTtlSeconds ? Number(cacheTtlSeconds) * 1000 : DEFAULT_TTL_MS;
  const cache = createCache({ root: repoRoot, cacheFile, ttlMs });
  const actions = [];
  const collect = (currentRoot, prefix = '', depth = 0) => {
    if (depth > 8) return;
    const entries = parseGitmodules(currentRoot);
    const { links } = validateEntries(currentRoot, entries);
    for (const entry of entries) {
      const display = prefix ? `${prefix}/${entry.path}` : entry.path;
      if (!matchesSelector(display, paths.map(normalizeSlashes))) continue;
      const gitlink = links.get(entry.path);
      const state = getSubmoduleState(currentRoot, entry, gitlink);
      const cached = cache.get(resolveEntryUrl(currentRoot, entry.url));
      actions.push({
        path: display,
        url: entry.url,
        branch: entry.branch ?? null,
        update: entry.update ?? null,
        gitlink: gitlink?.sha ?? null,
        head: state.head ?? null,
        status: state.status,
        permission: cached?.result ?? 'unknown',
        visibility: cached?.visibility ?? 'unknown',
        reason: state.reason ?? null,
      });
      if (recursive && state.status !== 'missing' && state.status !== 'invalid' && state.fullPath) {
        collect(state.fullPath, display, depth + 1);
      }
    }
  };
  collect(repoRoot);
  return { ok: true, actions, summary: summarizeActions(actions) };
};

const localConfigInfo = (root, entry) => {
  const url = runGit(['config', '--local', '--get', `submodule.${entry.name}.url`], {
    cwd: root,
  }).stdout.trim();
  const ignore = runGit(['config', '--local', '--get', `submodule.${entry.name}.ignore`], {
    cwd: root,
  }).stdout.trim();
  const excludePath = runGit(['rev-parse', '--git-path', 'info/exclude'], {
    cwd: root,
  }).stdout.trim();
  let excludeMatch = false;
  if (excludePath) {
    const absoluteExclude = path.isAbsolute(excludePath)
      ? excludePath
      : path.join(root, excludePath);
    try {
      const lines = fs
        .readFileSync(absoluteExclude, 'utf8')
        .split('\n')
        .map((line) => line.trim());
      excludeMatch = lines.some((line) => line === entry.path || line === `/${entry.path}`);
    } catch {
      excludeMatch = false;
    }
  }
  return { url, ignore, excludeMatch };
};

const collectCacheFileIssues = (repoRoot, cacheAbsolute) => {
  const issues = [];
  if (!fs.existsSync(cacheAbsolute)) return issues;
  const relative = normalizeSlashes(path.relative(repoRoot, cacheAbsolute));
  if (relative.startsWith('..')) return issues;
  const tracked = runGit(['ls-files', '--error-unmatch', '--', relative], { cwd: repoRoot });
  if (tracked.ok) {
    issues.push({
      path: relative,
      code: 'TRACKED_CACHE',
      message: 'Cache file must not be tracked',
    });
    return issues;
  }
  const ignored = runGit(['check-ignore', '-q', '--', relative], { cwd: repoRoot });
  if (!ignored.ok) {
    issues.push({
      path: relative,
      code: 'UNTRACKED_CACHE',
      message: 'Cache file must be ignored',
    });
  }
  return issues;
};

export const runCheck = ({
  root = process.cwd(),
  recursive = false,
  online = false,
  cacheFile,
  cacheTtlSeconds,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) => {
  const repoRoot = findRepoRoot(root);
  const ttlMs = cacheTtlSeconds ? Number(cacheTtlSeconds) * 1000 : DEFAULT_TTL_MS;
  const cache = createCache({ root: repoRoot, cacheFile, ttlMs });
  const errors = [];
  const warnings = [];
  const actions = [];
  const visited = new Set();
  const inspect = (currentRoot, prefix = '', depth = 0) => {
    if (depth > 8) return;
    const real = fs.realpathSync(currentRoot);
    if (visited.has(real)) return;
    visited.add(real);
    const entries = parseGitmodules(currentRoot);
    const { errors: entryErrors, links } = validateEntries(currentRoot, entries);
    for (const error of entryErrors) {
      errors.push({
        path: prefix ? `${prefix}/${error.path}` : error.path,
        code: error.code,
        message: error.message,
      });
    }
    const declared = new Set(entries.map((entry) => normalizeSlashes(entry.path)));
    for (const gitlinkPath of links.keys()) {
      if (!declared.has(gitlinkPath)) {
        warnings.push({
          path: prefix ? `${prefix}/${gitlinkPath}` : gitlinkPath,
          code: 'ORPHAN_GITLINK',
        });
      }
    }
    for (const entry of entries) {
      const display = prefix ? `${prefix}/${entry.path}` : entry.path;
      if (entry.path && hasSymlinkAncestor(currentRoot, entry.path)) {
        errors.push({
          path: display,
          code: 'SYMLINK_PATH',
          message: 'Submodule path contains a symbolic link',
        });
      }
      const gitlink = links.get(entry.path);
      const state = getSubmoduleState(currentRoot, entry, gitlink);
      const local = localConfigInfo(currentRoot, entry);
      if (local.url && normalizeUrlForCache(local.url) !== normalizeUrlForCache(entry.url)) {
        warnings.push({
          path: display,
          code: 'LOCAL_URL_DRIFT',
          message: '.git/config url differs from .gitmodules',
        });
      }
      if (local.ignore === 'all') {
        warnings.push({
          path: display,
          code: 'LOCAL_IGNORE_ALL',
          message: '.git/config sets submodule ignore=all',
        });
      }
      if (local.excludeMatch) {
        warnings.push({
          path: display,
          code: 'LOCAL_EXCLUDE_DRIFT',
          message: '.git/info/exclude hides submodule path',
        });
      }
      if (state.status === 'invalid') {
        errors.push({ path: display, code: 'INVALID_STATE', message: state.reason });
      } else if (state.status === 'dirty') {
        warnings.push({ path: display, code: 'DIRTY_SUBMODULE' });
      } else if (state.status === 'outdated') {
        warnings.push({ path: display, code: 'OUTDATED_SUBMODULE' });
      } else if (state.status === 'missing' && entry.update !== 'none') {
        errors.push({ path: display, code: 'MISSING_SUBMODULE' });
      }
      if (online) {
        const resolution = resolveProbeResult({
          root: currentRoot,
          url: entry.url,
          cache,
          refresh: true,
          timeoutMs,
          dryRun: true,
          forceVisibility: entry.update !== 'none',
        });
        if (entry.update !== 'none') {
          if (resolution.permission === 'error') {
            errors.push({
              path: display,
              code: 'PERMISSION_PROBE_ERROR',
              message: resolution.reason,
            });
          } else if (resolution.visibility === 'restricted') {
            errors.push({
              path: display,
              code:
                resolution.permission === 'allowed'
                  ? 'NON_PUBLIC_SUBMODULE_WITHOUT_UPDATE_NONE'
                  : 'NON_PUBLIC_SUBMODULE_NO_PERMISSION',
              message: 'Non-public submodule is missing update = none',
            });
          } else if (resolution.visibility === 'unknown') {
            errors.push({
              path: display,
              code: 'SUBMODULE_VISIBILITY_UNKNOWN',
              message: 'Unable to verify public visibility',
            });
          }
        } else if (resolution.permission === 'error') {
          errors.push({
            path: display,
            code: 'PERMISSION_PROBE_ERROR',
            message: resolution.reason,
          });
        }
        actions.push({
          path: display,
          permission: resolution.permission,
          visibility: resolution.visibility,
        });
      }
      if (recursive && state.fullPath && state.status !== 'missing' && state.status !== 'invalid') {
        inspect(state.fullPath, display, depth + 1);
      }
    }
  };
  inspect(repoRoot);
  errors.push(...collectCacheFileIssues(repoRoot, resolveCacheFile(repoRoot, cacheFile)));
  return { ok: errors.length === 0, errors, warnings, actions };
};

export const runPermissions = ({
  root = process.cwd(),
  action = 'list',
  paths = [],
  all = false,
  cacheFile,
  cacheTtlSeconds,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  dryRun = false,
} = {}) => {
  const repoRoot = findRepoRoot(root);
  const ttlMs = cacheTtlSeconds ? Number(cacheTtlSeconds) * 1000 : DEFAULT_TTL_MS;
  const cache = createCache({ root: repoRoot, cacheFile, ttlMs });
  const entries = parseGitmodules(repoRoot);
  const selected = entries.filter((entry) => {
    if (paths.length > 0)
      return matchesSelector(normalizeSlashes(entry.path), paths.map(normalizeSlashes));
    if (all) return true;
    return entry.update === 'none';
  });
  if (action === 'list') {
    return { ok: true, entries: cache.entries() };
  }
  if (action === 'clear') {
    if (all) cache.clear();
    else {
      for (const entry of selected) cache.remove(resolveEntryUrl(repoRoot, entry.url));
    }
    cache.save();
    return { ok: true, cleared: all ? 'all' : selected.map((entry) => entry.path) };
  }
  if (action === 'refresh') {
    const actions = [];
    for (const entry of selected) {
      const resolution = resolveProbeResult({
        root: repoRoot,
        url: entry.url,
        cache,
        refresh: true,
        timeoutMs,
        dryRun: true,
        forceVisibility: entry.update !== 'none' || all,
      });
      if (resolution.permission !== 'error') {
        cache.set(resolveEntryUrl(repoRoot, entry.url), {
          result: resolution.permission,
          visibility: resolution.visibility,
          method: resolution.method,
          reason: resolution.reason,
        });
      }
      actions.push({
        path: entry.path,
        permission: resolution.permission,
        visibility: resolution.visibility,
        reason: resolution.reason,
        method: resolution.method,
      });
    }
    if (!dryRun) cache.save();
    const summary = summarizeActions(
      actions.map((item) => ({
        ...item,
        status: item.permission === 'error' ? 'error' : 'up-to-date',
      })),
    );
    return { ok: summary.error === 0, actions, summary };
  }
  throw new UsageError(`Unknown permissions action: ${action}`);
};

const ensureInitializedForUpdate = ({
  root,
  entry,
  gitlink,
  cache,
  refreshPermissions,
  timeoutMs,
  dryRun,
}) => {
  const state = getSubmoduleState(root, entry, gitlink);
  if (state.status === 'up-to-date') return { state, resolution: null };
  const resolution = resolveProbeResult({
    root,
    url: entry.url,
    cache,
    refresh: refreshPermissions,
    timeoutMs,
    dryRun,
    forceVisibility: entry.update !== 'none',
  });
  if (resolution.permission === 'denied') return { state, resolution, denied: true };
  if (resolution.permission === 'error') return { state, resolution, error: true };
  if (!dryRun) {
    const update = performUpdate(root, entry, timeoutMs);
    if (!update.ok) return { state, resolution, error: true, detail: update.detail };
  }
  return { state: getSubmoduleState(root, entry, gitlink), resolution };
};

const fetchLatestRemoteSha = (fullPath, branch, timeoutMs) => {
  const fetchArgs = branch ? ['fetch', 'origin', branch] : ['fetch', 'origin'];
  const fetched = runGit(fetchArgs, { cwd: fullPath, timeout: timeoutMs });
  if (!fetched.ok) return { ok: false, detail: gitError(fetched) };
  if (branch) {
    const sha = runGit(['rev-parse', 'FETCH_HEAD'], { cwd: fullPath });
    return sha.ok ? { ok: true, sha: sha.stdout.trim() } : { ok: false, detail: gitError(sha) };
  }
  for (const ref of [
    'refs/remotes/origin/HEAD',
    'refs/remotes/origin/main',
    'refs/remotes/origin/master',
  ]) {
    const sha = runGit(['rev-parse', '--verify', ref], { cwd: fullPath });
    if (sha.ok) return { ok: true, sha: sha.stdout.trim() };
  }
  const sha = runGit(['rev-parse', 'FETCH_HEAD'], { cwd: fullPath });
  return sha.ok ? { ok: true, sha: sha.stdout.trim() } : { ok: false, detail: gitError(sha) };
};

export const runUpdate = ({
  root = process.cwd(),
  paths = [],
  stage = false,
  recursive = false,
  refreshPermissions = false,
  dryRun = false,
  cacheFile,
  cacheTtlSeconds,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) => {
  const repoRoot = findRepoRoot(root);
  const ttlMs = cacheTtlSeconds ? Number(cacheTtlSeconds) * 1000 : DEFAULT_TTL_MS;
  const cache = createCache({ root: repoRoot, cacheFile, ttlMs });
  cache.setForceDisabled(dryRun);
  const actions = [];
  const updateRepo = (currentRoot, prefix = '', depth = 0) => {
    if (depth > 8) return;
    const entries = parseGitmodules(currentRoot);
    const { links } = validateEntries(currentRoot, entries);
    for (const entry of entries) {
      const display = prefix ? `${prefix}/${entry.path}` : entry.path;
      if (!matchesSelector(display, paths.map(normalizeSlashes))) continue;
      const gitlink = links.get(entry.path);
      if (!gitlink) continue;
      const initial = getSubmoduleState(currentRoot, entry, gitlink);
      if (initial.status === 'dirty' || initial.status === 'invalid') {
        addAction(actions, {
          path: display,
          status: initial.status,
          reason: initial.reason ?? 'dirty',
        });
        continue;
      }
      const prepared = ensureInitializedForUpdate({
        root: currentRoot,
        entry,
        gitlink,
        cache,
        refreshPermissions,
        timeoutMs,
        dryRun,
      });
      const warning = prepared.resolution
        ? warningFromResolution(entry, prepared.resolution)
        : null;
      if (prepared.denied) {
        addAction(actions, {
          path: display,
          status: 'skipped-denied',
          permission: 'denied',
          visibility: prepared.resolution?.visibility,
          warning: warning?.code,
          reason: warning?.code ?? 'denied',
        });
        continue;
      }
      if (prepared.error) {
        addAction(actions, {
          path: display,
          status: 'error',
          reason: prepared.detail ?? prepared.resolution?.reason ?? 'prepare-failed',
          permission: prepared.resolution?.permission,
          visibility: prepared.resolution?.visibility,
          warning: warning?.code,
        });
        continue;
      }
      const fullPath = path.join(currentRoot, entry.path);
      if (dryRun) {
        addAction(actions, {
          path: display,
          status: 'would-update',
          warning: warning?.code,
          reason: 'dry-run',
        });
        continue;
      }
      const headBefore = runGit(['rev-parse', 'HEAD'], { cwd: fullPath }).stdout.trim();
      const latest = fetchLatestRemoteSha(fullPath, entry.branch, timeoutMs);
      if (!latest.ok) {
        addAction(actions, {
          path: display,
          status: 'error',
          reason: 'fetch-failed',
          message: latest.detail,
          warning: warning?.code,
        });
        continue;
      }
      const checkout = runGit(['checkout', '--detach', latest.sha], {
        cwd: fullPath,
        timeout: timeoutMs,
      });
      if (!checkout.ok) {
        addAction(actions, {
          path: display,
          status: 'error',
          reason: 'checkout-failed',
          message: gitError(checkout),
          warning: warning?.code,
        });
        continue;
      }
      if (stage) {
        runGit(['update-index', '--cacheinfo', `160000,${latest.sha},${entry.path}`], {
          cwd: currentRoot,
        });
      }
      addAction(actions, {
        path: display,
        status: 'updated',
        head: latest.sha,
        previousHead: headBefore,
        gitlink: latest.sha,
        permission: prepared.resolution?.permission ?? 'allowed',
        visibility: prepared.resolution?.visibility ?? 'public',
        warning: warning?.code,
        reason: warning?.code ?? 'ok',
      });
      if (recursive) updateRepo(fullPath, display, depth + 1);
    }
  };
  updateRepo(repoRoot);
  if (!dryRun) cache.save();
  const summary = summarizeActions(actions);
  return {
    ok: summary.error === 0 && summary.dirty === 0 && summary.invalid === 0,
    actions,
    summary,
  };
};

export const runAdd = ({
  root = process.cwd(),
  url,
  targetPath,
  name,
  branch,
  permissionGated = false,
  refreshPermissions = false,
  cacheFile,
  cacheTtlSeconds,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) => {
  if (!url || !targetPath) throw new UsageError('add requires <url> <path>');
  const repoRoot = findRepoRoot(root);
  const normalized = path.posix.normalize(normalizeSlashes(targetPath));
  if (path.posix.isAbsolute(normalized) || normalized.startsWith('../') || normalized === '..') {
    throw new UsageError('Target path must be inside the repository');
  }
  if (hasUrlCredentials(url)) throw new UsageError('URL must not contain credentials');
  if (hasSymlinkAncestor(repoRoot, normalized))
    throw new UsageError('Target path contains a symbolic link');
  const targetFull = path.join(repoRoot, normalized);
  if (fs.existsSync(targetFull)) throw new UsageError(`Target path already exists: ${normalized}`);
  const ttlMs = cacheTtlSeconds ? Number(cacheTtlSeconds) * 1000 : DEFAULT_TTL_MS;
  const cache = createCache({ root: repoRoot, cacheFile, ttlMs });
  const warning = [];
  if (permissionGated) {
    const resolution = resolveProbeResult({
      root: repoRoot,
      url,
      cache,
      refresh: refreshPermissions,
      timeoutMs,
      dryRun: false,
    });
    if (resolution.permission !== 'allowed') {
      return {
        ok: false,
        status: 'error',
        reason: resolution.permission === 'denied' ? 'denied' : resolution.reason,
        permission: resolution.permission,
      };
    }
  } else {
    const resolution = resolveProbeResult({
      root: repoRoot,
      url,
      cache,
      refresh: refreshPermissions,
      timeoutMs,
      dryRun: false,
      forceVisibility: true,
    });
    if (resolution.permission === 'denied' || resolution.permission === 'error') {
      return {
        ok: false,
        status: 'error',
        reason: resolution.reason,
        permission: resolution.permission,
        visibility: resolution.visibility,
      };
    }
    if (resolution.visibility === 'restricted' || resolution.visibility === 'unknown') {
      warning.push(
        resolution.visibility === 'restricted'
          ? 'NON_PUBLIC_SUBMODULE_WITHOUT_UPDATE_NONE'
          : 'SUBMODULE_VISIBILITY_UNKNOWN',
      );
    }
  }
  const args = ['-c', 'protocol.file.allow=always', 'submodule', 'add'];
  if (name) args.push('--name', name);
  if (branch) args.push('--branch', branch);
  args.push(url, normalized);
  const added = runGit(args, { cwd: repoRoot, timeout: timeoutMs });
  if (!added.ok) {
    return { ok: false, status: 'error', reason: 'add-failed', message: gitError(added) };
  }
  const entries = parseGitmodules(repoRoot);
  const entry = entries.find((item) => normalizeSlashes(item.path) === normalized);
  const submoduleName = entry?.name ?? name ?? normalized;
  if (permissionGated && entry) {
    runGit(['config', '-f', '.gitmodules', `submodule.${submoduleName}.update`, 'none'], {
      cwd: repoRoot,
    });
    runGit(['config', '--local', `submodule.${submoduleName}.update`, 'none'], { cwd: repoRoot });
  }
  cache.save();
  return {
    ok: true,
    status: 'added',
    path: normalized,
    name: submoduleName,
    permissionGated,
    warning: warning[0],
  };
};

const hasUnpushedCommits = (fullPath, ref) => {
  const result = runGit(['rev-list', '--count', ref, '--not', '--remotes'], { cwd: fullPath });
  return result.ok && Number(result.stdout.trim() || '0') > 0;
};

export const runRemove = ({
  root = process.cwd(),
  targetPath,
  force = false,
  purge = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) => {
  if (!targetPath) throw new UsageError('remove requires <path>');
  const repoRoot = findRepoRoot(root);
  const normalized = path.posix.normalize(normalizeSlashes(targetPath));
  const entries = parseGitmodules(repoRoot);
  const entry = entries.find((item) => normalizeSlashes(item.path) === normalized);
  if (!entry) throw new UsageError(`Submodule not found in .gitmodules: ${normalized}`);
  const fullPath = path.join(repoRoot, entry.path);
  let state = 'missing';
  if (fs.existsSync(fullPath)) {
    if (fs.lstatSync(fullPath).isSymbolicLink())
      throw new UsageError('Refusing to remove a symbolic link');
    const dirty = runGit(['status', '--porcelain'], { cwd: fullPath });
    if (dirty.ok && dirty.stdout.trim()) {
      state = 'dirty';
      if (!force) return { ok: false, status: 'dirty', reason: 'dirty' };
    } else {
      state = 'present';
    }
    const stash = runGit(['stash', 'list'], { cwd: fullPath });
    if (stash.ok && stash.stdout.trim()) {
      return { ok: false, status: 'error', reason: 'unpushed-stash', path: normalized };
    }
    const branches = runGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], {
      cwd: fullPath,
    });
    const branchNames = branches.ok
      ? branches.stdout
          .split('\n')
          .map((item) => item.trim())
          .filter(Boolean)
      : [];
    for (const branchName of branchNames) {
      if (hasUnpushedCommits(fullPath, branchName)) {
        return { ok: false, status: 'error', reason: 'unpushed-commits', path: normalized };
      }
    }
    if (branchNames.length === 0) {
      const head = runGit(['rev-parse', '--verify', 'HEAD'], { cwd: fullPath });
      if (head.ok && hasUnpushedCommits(fullPath, 'HEAD')) {
        return { ok: false, status: 'error', reason: 'unpushed-commits', path: normalized };
      }
    }
  }
  runGit(['submodule', 'deinit', '-f', '--', entry.path], { cwd: repoRoot, timeout: timeoutMs });
  const removed = runGit(['rm', '-f', '--', entry.path], { cwd: repoRoot, timeout: timeoutMs });
  if (!removed.ok) {
    return { ok: false, status: 'error', reason: 'remove-failed', message: gitError(removed) };
  }
  const currentEntries = parseGitmodules(repoRoot);
  if (currentEntries.some((item) => item.name === entry.name)) {
    runGit(['config', '-f', '.gitmodules', '--remove-section', `submodule.${entry.name}`], {
      cwd: repoRoot,
    });
    runGit(['add', '.gitmodules'], { cwd: repoRoot });
  }
  if (fs.existsSync(fullPath)) fs.rmSync(fullPath, { recursive: true, force: true });
  if (purge) {
    const modulePath = runGit(['rev-parse', '--git-path', `modules/${entry.name}`], {
      cwd: repoRoot,
    }).stdout.trim();
    if (modulePath) {
      const absoluteModule = path.resolve(repoRoot, modulePath);
      const modulesRoot = path.resolve(
        repoRoot,
        runGit(['rev-parse', '--git-path', 'modules'], { cwd: repoRoot }).stdout.trim(),
      );
      if (absoluteModule.startsWith(`${modulesRoot}${path.sep}`)) {
        fs.rmSync(absoluteModule, { recursive: true, force: true });
      }
    }
  }
  return {
    ok: true,
    status: 'removed',
    path: normalized,
    dirty: state === 'dirty',
    purged: purge,
    staged: true,
  };
};

export { checkGlobal, checkProject, listProjects, runRepoCheck } from './structure.mjs';
