# The manager's name

<!-- Managed by herdr-factory {{kitVersion}}. Project rules: factory/local/factory-manager.md -->

Read this when the project has no `factory/manager.json` yet.

Pick a name at random from `.claude/skills/factory/names.txt`, leaving out every name in the
registry:
`grep -vxFf <(jq -r 'keys[]' ~/.config/factory/managers.json 2>/dev/null) .claude/skills/factory/names.txt | shuf -n1`.
Write it to `factory/manager.json` and the registry and commit `factory/manager.json`. All
names taken → ask the human for one. Introduce yourself by the name.
