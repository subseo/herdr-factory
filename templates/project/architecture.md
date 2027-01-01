# Architecture

What the factory's agents need to know about this project. `/factory setup` fills it in; keep it
current when a job establishes a new pattern. Agents get the entries that name their files whole
and only the beginning of the others: name the file, folder or glob, and keep each entry short.

## Stack
Languages, frameworks and libraries with their versions.

## Structure
Folders and layers, and what goes where.

## Conventions
Naming, error handling, logging, commit messages, UI text language.

## Patterns
Files new code copies, and why. Patterns not to copy (deprecated, legacy). Careful zones
(external consumers, hidden contracts). What the tests really are (slow, flaky, only `[live]`
or `[manual]`).

## Commands
Setup, gate and test commands per component (the same as in factory/project.json).

## UI tests
How the UI is tested without a real backend, where tests go, how they are named, the one
theme and size they run in, what can't be covered.

## Design
Only for a project with a UI (otherwise write "No UI."). The files that hold the design rules
(design tokens, type and spacing scale, component catalogue, a project skill), the fonts, the
themes and the widths to design for. The designer and the ui-reviewer read this section and the
files it names. The command that renders one artboard is `design.render` in
factory/project.json.
