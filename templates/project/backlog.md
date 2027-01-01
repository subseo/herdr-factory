# Backlog

One line per feature. `/factory next` starts the first unchecked one; `/factory auto standard [n]` keeps
starting them whenever a slot is free.

`/factory capability <text>` cuts a big request into features: `- [~]` lines with a tag like
`(cap: cap-auth, after: Session-Store)` that wait for `/factory approve cap-auth`. A line with
`after: <Title>` starts only once the line with that title is merged; you can add it by hand.

`/factory discover <idea>` clarifies a feature with you first and adds its line with
`(brief: <slug>)`: the job follows `factory/briefs/<slug>.md`.
