#!/usr/bin/env node
import {
  UsageError,
  runAdd,
  runCheck,
  runPermissions,
  runRemove,
  runRepoCheck,
  runStatus,
  runSync,
  runUpdate,
} from './index.mjs';

const COMMANDS = new Set([
  'sync',
  'status',
  'check',
  'permissions',
  'update',
  'add',
  'remove',
  'structure',
]);

const HELP = `uilo-subrepo <command> [options]

Commands:
  sync [paths...]           Initialize/update submodules to recorded gitlinks
  update [paths...]         Fetch latest remote branch commits (optional --stage)
  status [paths...]         Show local submodule state and cached permission info
  check                     Validate .gitmodules, gitlinks, paths and local drift
  structure                 Check project structure, rules mounts, CI and lockfiles
  add <url> <path>          Register a submodule (optional --permission-gated)
  remove <path>             Safely remove a submodule
  permissions <list|refresh|clear>
                            Manage local permission cache

Common options:
  --root <dir>              Repository root (default: cwd)
  --json                    Machine-readable JSON output
  --timeout <seconds>       Git/probe timeout (default: 15)
  --cache-file <path>       Override local permission cache path
  --cache-ttl <seconds>     Cache TTL (default: 86400)
  --verbose                 Show more details
  --strict                  Treat warnings as failures (structure command)
  --no-color                Disable colors (output is plain by default)
`;

const parseArgs = (argv) => {
  const positionals = [];
  const flags = { exclude: [] };
  const valueOptions = new Set([
    'root',
    'timeout',
    'cache-file',
    'cache-ttl',
    'exclude',
    'branch',
    'name',
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!token.startsWith('-')) {
      positionals.push(token);
      continue;
    }
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token === '--json') {
      flags.json = true;
      continue;
    }
    if (token === '--recursive') {
      flags.recursive = true;
      continue;
    }
    if (token === '--refresh-permissions') {
      flags.refreshPermissions = true;
      continue;
    }
    if (token === '--dry-run') {
      flags.dryRun = true;
      continue;
    }
    if (token === '--all') {
      flags.all = true;
      continue;
    }
    if (token === '--online') {
      flags.online = true;
      continue;
    }
    if (token === '--stage') {
      flags.stage = true;
      continue;
    }
    if (token === '--force') {
      flags.force = true;
      continue;
    }
    if (token === '--purge') {
      flags.purge = true;
      continue;
    }
    if (token === '--permission-gated') {
      flags.permissionGated = true;
      continue;
    }
    if (token === '--verbose') {
      flags.verbose = true;
      continue;
    }
    if (token === '--strict') {
      flags.strict = true;
      continue;
    }
    if (token === '--no-color') {
      flags.noColor = true;
      continue;
    }
    const equalIndex = token.indexOf('=');
    const rawName = equalIndex === -1 ? token.slice(2) : token.slice(2, equalIndex);
    if (valueOptions.has(rawName)) {
      const value = equalIndex !== -1 ? token.slice(equalIndex + 1) : argv[(index += 1)];
      if (value === undefined || value.startsWith('--'))
        throw new UsageError(`Option --${rawName} requires a value`);
      if (rawName === 'exclude') flags.exclude.push(value);
      else flags[rawName] = value;
      continue;
    }
    throw new UsageError(`Unknown option: ${token}`);
  }
  const command = positionals[0];
  return { command, args: positionals.slice(1), flags };
};

const printHuman = (command, result, flags) => {
  const actions = result.actions ?? [];
  for (const action of actions) {
    const parts = [
      action.path ?? action.url ?? '<entry>',
      action.status ?? action.permission ?? '',
    ];
    if (action.permission && action.status) parts.push(`permission=${action.permission}`);
    if (action.visibility) parts.push(`visibility=${action.visibility}`);
    if (action.warning) parts.push(`WARNING=${action.warning}`);
    if (action.reason && action.reason !== 'ok' && action.reason !== action.warning)
      parts.push(`reason=${action.reason}`);
    if (flags.verbose && action.message) parts.push(action.message);
    console.log(parts.filter(Boolean).join(' '));
  }
  if (result.errors?.length) {
    for (const error of result.errors)
      console.log(
        `ERROR ${error.path ?? ''} ${error.code}${error.message ? ` ${error.message}` : ''}`,
      );
  }
  if (result.warnings?.length) {
    for (const warning of result.warnings)
      console.log(
        `WARNING ${warning.path ?? ''} ${warning.code}${warning.message ? ` ${warning.message}` : ''}`,
      );
  }
  if (command === 'permissions' && Array.isArray(result.entries)) {
    for (const entry of result.entries) {
      console.log(
        `${entry.url} ${entry.result} visibility=${entry.visibility ?? 'unknown'} expires=${entry.expiresAt}`,
      );
    }
  } else if (command === 'permissions' && result.cleared) {
    console.log(
      `Cleared permissions: ${Array.isArray(result.cleared) ? result.cleared.join(', ') : result.cleared}`,
    );
  } else if (command === 'add' || command === 'remove') {
    if (result.path)
      console.log(`${result.path} ${result.status}${result.reason ? ` ${result.reason}` : ''}`);
  }
  if (result.summary) {
    const s = result.summary;
    console.log(
      `summary total=${s.total} up-to-date=${s.upToDate} initialized=${s.initialized} updated=${s.updated} skipped-denied=${s.skippedDenied} dirty=${s.dirty} invalid=${s.invalid} error=${s.error} warnings=${s.warnings}`,
    );
  }
  if (
    result.ok === false &&
    !result.errors?.length &&
    !actions.some(
      (item) => item.status === 'error' || item.status === 'invalid' || item.status === 'dirty',
    )
  ) {
    console.log(`error: ${result.reason ?? result.message ?? 'command failed'}`);
  }
};

const printStructure = (result, flags) => {
  for (const item of result.errors) {
    console.log(`- [error] ${item.message}${item.file ? ` (${item.file})` : ''}`);
  }
  const visible = new Set([
    'readme-user',
    'agents-rules',
    'agents-commands',
    'root-convention',
    'ci-shell',
  ]);
  for (const item of result.warnings.filter((entry) => visible.has(entry.code))) {
    console.log(`- [warn] ${item.message}${item.file ? ` (${item.file})` : ''}`);
  }
  const byCode = new Map();
  for (const item of result.warnings.filter((entry) => !visible.has(entry.code))) {
    byCode.set(item.code, (byCode.get(item.code) || 0) + 1);
  }
  if (byCode.size) {
    console.log(
      `- [warn] 其他：${[...byCode].map(([code, count]) => `${code}=${count}`).join(', ')}`,
    );
  }
  console.log(
    `\n结构检查：${result.projects.length} 个项目，错误 ${result.errors.length}，警告 ${result.warnings.length}`,
  );
  if (flags.strict && result.warnings.length) {
    console.log('严格模式：警告视为失败');
  }
};

const main = () => {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.flags.help || !parsed.command || parsed.command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (!COMMANDS.has(parsed.command)) throw new UsageError(`Unknown command: ${parsed.command}`);
  const { flags } = parsed;
  const common = {
    root: flags.root ?? process.cwd(),
    cacheFile: flags['cache-file'],
    cacheTtlSeconds: flags['cache-ttl'],
    timeoutMs: flags.timeout ? Number(flags.timeout) * 1000 : undefined,
  };
  let result;
  const command = parsed.command;
  switch (command) {
    case 'sync':
      result = runSync({
        ...common,
        paths: parsed.args,
        exclude: flags.exclude,
        recursive: Boolean(flags.recursive),
        refreshPermissions: Boolean(flags.refreshPermissions),
        dryRun: Boolean(flags.dryRun),
      });
      break;
    case 'status':
      result = runStatus({ ...common, paths: parsed.args, recursive: Boolean(flags.recursive) });
      break;
    case 'check':
      result = runCheck({
        ...common,
        recursive: Boolean(flags.recursive),
        online: Boolean(flags.online),
      });
      break;
    case 'structure':
      result = runRepoCheck(common.root);
      break;
    case 'permissions': {
      const action = parsed.args[0] ?? 'list';
      if (!['list', 'refresh', 'clear'].includes(action))
        throw new UsageError(`Unknown permissions action: ${action}`);
      result = runPermissions({
        ...common,
        action,
        paths: parsed.args.slice(1),
        all: Boolean(flags.all),
        dryRun: Boolean(flags.dryRun),
      });
      break;
    }
    case 'update':
      result = runUpdate({
        ...common,
        paths: parsed.args,
        stage: Boolean(flags.stage),
        recursive: Boolean(flags.recursive),
        refreshPermissions: Boolean(flags.refreshPermissions),
        dryRun: Boolean(flags.dryRun),
      });
      break;
    case 'add':
      result = runAdd({
        ...common,
        url: parsed.args[0],
        targetPath: parsed.args[1],
        name: flags.name,
        branch: flags.branch,
        permissionGated: Boolean(flags.permissionGated),
        refreshPermissions: Boolean(flags.refreshPermissions),
      });
      break;
    case 'remove':
      result = runRemove({
        ...common,
        targetPath: parsed.args[0],
        force: Boolean(flags.force),
        purge: Boolean(flags.purge),
      });
      break;
    default:
      throw new UsageError(`Unknown command: ${command}`);
  }
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (command === 'structure') {
    printStructure(result, flags);
  } else {
    printHuman(command, result, flags);
  }
  if (command === 'structure') {
    return result.errors.length > 0 || (flags.strict && result.warnings.length > 0) ? 1 : 0;
  }
  return result.ok === false ? 1 : 0;
};

try {
  process.exitCode = main();
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  } else {
    process.stderr.write(`${error?.message ?? String(error)}\n`);
    process.exitCode = 1;
  }
}
