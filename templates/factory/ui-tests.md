# What gets a UI test

Take the cheapest kind that turns red when the AC is broken.
- Texts, formats, sorting, the states of one component, keyboard rules without real focus: `[unit]`.
- `[e2e]` only for the main way through a feature, rights and loss of data as the user meets them, real
  layout, focus and scrolling.
- One case for each behaviour, in the theme and size that "UI tests" in `factory/architecture.md` names
  (none: the app's default theme at 1280×800). Another theme or size only when the request asks for it or
  something behaves differently there: one case, never a loop over all.
- First extend a test that is there and add the AC to its name, then write a new one.
- One screenshot for each view that is new or looks different, not one for each state. A design job also
  takes the one at the artboard's `Viewport:`.

A rule of the project in `factory/architecture.md` wins, also one that asks for more.
