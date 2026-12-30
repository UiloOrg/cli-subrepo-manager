import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  runAdd,
  runCheck,
  runPermissions,
  runRemove,
  runStatus,
  runSync,
  runUpdate,
} from '../src/index.mjs';

const tempDirs = [];

const makeTempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uilo-subrepo-test-'));
  tempDirs.push(dir);
  return dir;
};

const git = (cwd, args, options = {}) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...options.env },
  }).trim();

const initRepo = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', 'test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
};

const commitFile = (dir, file, content, message = 'update') => {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', message]);
  return git(dir, ['rev-parse', 'HEAD']);
};

const createSubmodule = (name = 'sub') => {
  const root = makeTempDir();
  const sub = path.join(root, name);
  initRepo(sub);
  const sha = commitFile(sub, 'README.md', 'sub\n', 'init sub');
  const parent = path.join(root, 'parent');
  initRepo(parent);
  commitFile(parent, 'root.txt', 'root\n', 'init parent');
  git(parent, ['submodule', 'add', '-q', sub, `libs/${name}`]);
  git(parent, ['commit', '-qm', 'add submodule']);
  return { root, sub, parent, sha, name };
};

test.after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('sync initializes public submodules and reports up-to-date', () => {
  const { parent } = createSubmodule();
  git(parent, ['submodule', 'deinit', '-f', '--', 'libs/sub']);
  fs.rmSync(path.join(parent, 'libs/sub'), { recursive: true, force: true });
  const first = runSync({ root: parent });
  assert.equal(first.ok, true);
  assert.equal(first.actions[0].status, 'initialized');
  assert.equal(first.actions[0].visibility, 'public');
  assert.equal(first.actions[0].warning, undefined);
  const second = runSync({ root: parent });
  assert.equal(second.ok, true);
  assert.equal(second.actions[0].status, 'up-to-date');
});

test('update=none without permission is skipped without failing', () => {
  const { parent, sha } = createSubmodule();
  const entry =
    '[submodule "libs/sub"]\n\tpath = libs/sub\n\turl = file:///definitely/missing/repo\n\tupdate = none\n';
  fs.writeFileSync(path.join(parent, '.gitmodules'), entry);
  git(parent, ['add', '.gitmodules']);
  git(parent, ['commit', '-qm', 'gate submodule']);
  git(parent, ['submodule', 'deinit', '-f', '--', 'libs/sub']);
  fs.rmSync(path.join(parent, 'libs/sub'), { recursive: true, force: true });
  assert.match(sha, /^[0-9a-f]{40}$/);
  const result = runSync({ root: parent });
  assert.equal(result.actions[0].status, 'skipped-denied');
  assert.equal(result.actions[0].permission, 'denied');
});

test('non-public submodule without update=none warns and fails when denied', async () => {
  const { parent } = createSubmodule();
  const serverScript = `
    const http = require('node:http');
    const server = http.createServer((request, response) => {
      response.statusCode = 401;
      response.setHeader('www-authenticate', 'Basic realm="test"');
      response.end('Unauthorized');
    });
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));
    setInterval(() => {}, 1000);
  `;
  const server = spawn(process.execPath, ['-e', serverScript], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise((resolve) => {
    server.stdout.once('data', (chunk) => resolve(Number(chunk.toString().trim())));
  });
  try {
    const entry = `[submodule "libs/sub"]\n\tpath = libs/sub\n\turl = http://127.0.0.1:${port}/missing.git\n`;
    fs.writeFileSync(path.join(parent, '.gitmodules'), entry);
    git(parent, ['add', '.gitmodules']);
    git(parent, ['commit', '-qm', 'point to protected repo']);
    git(parent, ['submodule', 'deinit', '-f', '--', 'libs/sub']);
    fs.rmSync(path.join(parent, 'libs/sub'), { recursive: true, force: true });
    const result = runSync({ root: parent, timeoutMs: 3000 });
    assert.equal(result.ok, false);
    assert.equal(result.actions[0].permission, 'denied');
    assert.equal(result.actions[0].warning, 'NON_PUBLIC_SUBMODULE_NO_PERMISSION');
  } finally {
    server.kill();
  }
});

test('status and check validate state, ignore rules and local drift', () => {
  const { parent, sha } = createSubmodule();
  const status = runStatus({ root: parent });
  assert.equal(status.ok, true);
  assert.equal(status.actions[0].status, 'up-to-date');
  assert.equal(status.actions[0].gitlink, sha);
  assert.equal(status.actions[0].head, sha);
  const check = runCheck({ root: parent });
  assert.equal(check.ok, true);
  git(parent, ['config', 'submodule.libs/sub.ignore', 'all']);
  git(parent, ['config', 'submodule.libs/sub.url', 'git@example.com:wrong/repo.git']);
  const drift = runCheck({ root: parent });
  assert.equal(drift.ok, true);
  assert.ok(drift.warnings.some((item) => item.code === 'LOCAL_IGNORE_ALL'));
  assert.ok(drift.warnings.some((item) => item.code === 'LOCAL_URL_DRIFT'));
});

test('permissions cache supports list, refresh and clear', () => {
  const { parent } = createSubmodule();
  const cacheFile = path.join(parent, '.uilo/cache.json');
  fs.writeFileSync(path.join(parent, '.gitignore'), '.uilo/\n');
  const refreshed = runPermissions({ root: parent, action: 'refresh', all: true, cacheFile });
  assert.equal(refreshed.ok, true);
  assert.ok(refreshed.actions.length > 0);
  const listed = runPermissions({ root: parent, action: 'list', cacheFile });
  assert.ok(listed.entries.length > 0);
  const cleared = runPermissions({ root: parent, action: 'clear', all: true, cacheFile });
  assert.equal(cleared.ok, true);
  const afterClear = runPermissions({ root: parent, action: 'list', cacheFile });
  assert.equal(afterClear.entries.length, 0);
});

test('add, update and remove preserve native submodule behavior', () => {
  const root = makeTempDir();
  const sub = path.join(root, 'sub');
  initRepo(sub);
  const firstSha = commitFile(sub, 'a.txt', 'a\n', 'init');
  const parent = path.join(root, 'parent');
  initRepo(parent);
  commitFile(parent, 'root.txt', 'root\n', 'root');
  const added = runAdd({ root: parent, url: sub, targetPath: 'libs/sub' });
  assert.equal(added.ok, true);
  assert.equal(added.status, 'added');
  const newSha = commitFile(sub, 'a.txt', 'b\n', 'second');
  const updated = runUpdate({ root: parent, paths: ['libs/sub'], stage: true });
  assert.equal(updated.ok, true);
  assert.equal(updated.actions[0].status, 'updated');
  assert.equal(updated.actions[0].head, newSha);
  const staged = git(parent, ['ls-files', '--stage', 'libs/sub']);
  assert.match(staged, new RegExp(newSha));
  assert.notEqual(firstSha, newSha);
  const removed = runRemove({ root: parent, targetPath: 'libs/sub', purge: false });
  assert.equal(removed.ok, true);
  assert.equal(removed.status, 'removed');
  assert.equal(fs.existsSync(path.join(parent, '.git/modules/libs/sub')), true);
  const purgeTarget = path.join(root, 'parent2');
  initRepo(purgeTarget);
  commitFile(purgeTarget, 'root.txt', 'root\n', 'root');
  runAdd({ root: purgeTarget, url: sub, targetPath: 'libs/sub' });
  const purged = runRemove({ root: purgeTarget, targetPath: 'libs/sub', purge: true });
  assert.equal(purged.ok, true);
  assert.equal(fs.existsSync(path.join(purgeTarget, '.git/modules/libs/sub')), false);
});
