# @uilo/cli-subrepo-manager

Generic native Git submodule manager.

## Commands

```bash
uilo-subrepo sync [paths...]
uilo-subrepo status [paths...]
uilo-subrepo check [--online]
uilo-subrepo structure [--strict]
uilo-subrepo permissions list|refresh|clear
uilo-subrepo update [paths...]
uilo-subrepo add <url> <path> [--permission-gated]
uilo-subrepo remove <path> [--force] [--purge]
```

- `update = none` is native Git configuration used for private/optional submodules.
- Permission checks use the current Git user, cached locally in `.uilo/subrepo-manager.cache.json`.
- Use `--refresh-permissions` or `uilo-subrepo permissions refresh` to bypass the cache.
- No credentials are stored or printed.
- The tool never creates symlinks, commits, pushes or deletes local commits automatically.
