# Web Driver — the browser-only lessons

<!-- origin: e2e-proof-mcp suite_scaffold | modifiable: true -->

The lessons in [methodology.md](methodology.md) and [audit-workflow.md](audit-workflow.md)
hold for any driver. This file carries the half that only a browser suite has: captured
sessions, the rendered-DOM gate, and live-page evidence. Section numbers 2 and 3 are
methodology's own (§ 2 lives here whole, § 3 is split between the two files).

## 2. Session reuse is a scalpel, not a default

One captured login (e2e-proof-mcp `session_login` → storageState) makes read-style specs
fast. But a shared storageState means ONE server-side session across every test in the
file. Session-mutating flows — carts that hold inventory, checkout, POS terminals, login
flows, negative-auth assertions — accumulate state across tests and fail in ways that
implicate innocent code (e.g. abandoned payment attempts leaving stock holds that starve
the next test). Rules and the verified `request`-fixture gotcha live in
`tests/helpers/session-state.ts`. Fresh-session-per-test is the DEFAULT; opt-in is the
exception with a reason.

## 3. The rendered-DOM layer (browser half of methodology § 3)

- **Rendered-DOM artifacts** (server error text, leaked template tokens, raw markup as
  text, `undefined`/`NaN` in visible content) are deterministic first-party defects →
  the page-integrity gate FAILS the test (`tests/helpers/page-integrity.ts`).

## Browser specifics of the neutral lessons

- The stale target reference in methodology § 4 is a stale selector: the spec names an
  element the live DOM no longer has.
- The runner config methodology § 7 warns about is the Playwright config
  (`playwright.config.ts`), found relative to the cwd.

## Audit evidence on a browser suite

Evidence ladder, cheapest first: the failure's own artifacts (screenshots,
`page-errors.txt`, `page-integrity.txt`, error context), then server logs/state, then
live-page discovery (`KEEP_ENV=1` + `browser_navigate`/`browser_snapshot`).

Browser TEST-DEFECT signatures, on top of the neutral ones in audit-workflow Phase 2:
stale selector vs live DOM; an "anonymous" test inheriting storageState from an
opted-in file (the `request` fixture inherits it too).
<!-- /origin -->
