# Contributing

This is my own working setup, shared as a template and a source of ideas. So the best contribution is often a **fork**: change the prompts in
`templates/claude/`, the sizes, the reviewers, whatever fits your work.

- **Bug reports** are welcome. Say what you ran, what happened, and the output of `factory version`, `hc --version`, `claude --version` and
  `git --version`. Look through logs before you paste them: they can hold your code and secrets.
- **Small fixes** as pull requests are welcome too, with a test that fails without the fix.
- **New features**: please open an issue first. I say no to most of them, because I have to live with every line.
- There is no support, and an answer can take long or not come at all.

## Working on the code

```sh
pnpm install
pnpm typecheck
pnpm test                       # everything, some minutes
pnpm test test/next.test.js     # one file; always this way, never node --test directly
```

The tests need Linux, git 2.46 or newer and `flock`. They use a fake herdr and temp folders, so no agent starts and nothing of yours is touched.
Conventions are in [CLAUDE.md](CLAUDE.md): no runtime dependencies, no build step, simple sentences, a behaviour change comes with
its test and its lines in [the manual](docs/manual.md).

By contributing you agree that your contribution is under the [MIT license](LICENSE).
