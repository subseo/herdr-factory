# Triage

<!-- Managed by herdr-factory {{kitVersion}}. Project rules: factory/local/factory-manager.md -->

Read this after every merge with follow-ups, on `/factory triage`, and whenever
`factory triage` lists any line.

`factory triage` lists the `- [?]` lines below `## Triage` in `factory/backlog.md`. What
no one proved and all clean-up waits in `factory/later.md` already: `factory merge` puts it there, and
`factory later <job>` shows it to a job that changes its file. Never start a job for it. Decide
each line yourself; ask the human when one changes what the tool does for its users (reject or
warn, a default). Never append to an open line when that changes its size: write a new line.
Mark a reviewer claim you did not check with `(reviewer: …, unverified)` before the line's tag
bracket (only the last bracket holds tags). `after:` only as SKILL.md's "Feature texts and
notes" says. Each line is one of:
- **job**: a proven bug or a security problem (also a `Flaky:` step: 3 jobs had it), or a `(finding F<n>, …)` line. Read the proof first; with it the bug needs no `(diagnose)`.
  Move it above `## Triage` as `- [ ] <short title, 2–5 words> – <the item>`; the title names
  the job. Put it where it belongs in priority, not at the end by default, but below the open
  lines of a capability, unless it fixes a bug those features need: the autopilot takes lines
  from the top. An item that offers
  alternatives ("A or B"): decide one in the line, or write "size ≥ M" into it; an open look
  choice (how something looks): end the line in `(design)` instead.
- **combine**: job lines about the same file or theme become one `- [ ]` line.
- **later**: true, but no proven bug and no security problem (also an untagged line of an older job):
  `factory triage later "<title>"` moves it to `factory/later.md`. A line of several points: one line
  per place first. A `[later]` line is here because it names no file: write the file into the line, then move it;
  no file fits: drop it.
- **drop**: style, taste, "could later", or already done: `- [-] <item> (dropped: <why>)`;
  "comes later with X" names the line X it waits for.
  A `(finding F<n>, …)` line is never dropped: the human chose the backlog for it at the
  findings check, so it becomes a job or is combined.
Never make a change yourself in triage, not even one line in `project.json` or
`architecture.md`: what needs a change becomes a job line
or waits in `factory/later.md`.
Tell the human in one line what you kept, combined, moved to later and dropped. Your edits, `factory/backlog.md` and `factory/later.md` together, go into the next
`factory merge` commit, or commit them yourself when no merge is due.

**Open lines from before this rule** (the human asks for it, once after the update): go through the
`- [ ]` lines that came from earlier jobs, never a line the human or a capability added. Show the human one table: line,
bug / security / later, why. After their yes move the later ones with `factory triage later "<title>"`.
