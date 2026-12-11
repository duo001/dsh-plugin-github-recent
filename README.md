# @local/dsh-plugin-github-recent

GitHub repository browsing as a main panel, backed by host-side routes,
model tools, and slash commands. Browse repositories created in the last
1/7/30 days (optionally filtered by keyword, language, and star floor),
preview a repository with its README, and keep favorites. Past GitHub's
1,000-per-query search window (page 33), a "browse by time" mode extends
the list with hour-aligned rolling windows (4 h pieces for the 1-day
range, 24 h otherwise), newest first: pick any window from an explicit
local time-range selector, split windows that still exceed the 33-page
cap into newer/older halves down to quarter-hour depth, and jump back to
the top list at the page you left. A pinned server-side hour anchor
keeps every window on one stable grid, with a one-click update to the
latest hour.

- Build contract: `docs/CONTRACT.md` (authoritative).
- Panel guide: `docs/DETAIL.md` (bilingual).

## Parts

| Part | Where | Owner |
| --- | --- | --- |
| Host half: `/api/gh-recent` route, GitHub client, tools, commands | `index.js` | host half |
| Client half: main panel, slot, command cards | `client.js` | client half |
| Locales (Plugins-page meta: `meta.title`, `meta.description`, `meta.detail`) | `locale/en.json`, `locale/zh.json` | host half |
| Manifest, patch, icon, docs, vendored `zod` | `package.json`, `cordis.patch.yml`, `icon.svg`, `docs/`, `node_modules/zod` | frozen (lead) |

No build step and no new npm dependencies: `index.js` is plain Node ESM;
`zod` is vendored in this package's `node_modules/` and ships with this
repository. The two shipped packages (`@deepseek-ai/dsh-tools`,
`@deepseek-ai/dsh-storage-domain`) stay single-instance with the running
dsh installation through plugin-local symlinks created at install time —
see [Install](#install).

## Install

From a fresh clone to a working panel:

```shell
git clone https://github.com/duo001/dsh-plugin-github-recent.git
cd dsh-plugin-github-recent

# 1) Link the two shipped packages from your running dsh installation
#    (adjust DSH to your checkout path):
DSH=/opt/dsh-vps/dsh/<version>
mkdir -p node_modules/@deepseek-ai
ln -s "$DSH/node_modules/@deepseek-ai/dsh-tools" node_modules/@deepseek-ai/
ln -s "$DSH/node_modules/@deepseek-ai/dsh-storage-domain" node_modules/@deepseek-ai/

# 2) Install as a local bundle from your DSH session: the plugin manager
#    (Plugins page / plugin_manager install_bundle) pointed at this
#    package's directory, then enable the entry.
```

`zod` needs no `npm install` — it is vendored and committed. Reinstalling
an already-installed entry requires remove → install (`already-installed`
otherwise). After a symlinked local-bundle install, `client.js` changes
apply on browser refresh with no reinstall.

## HTTP API (host half)

Base path `/api/gh-recent`, served by the host web server.

- **Admission:** every request must carry header `x-gh-recent: dsh`, else
  `403 forbidden`. `OPTIONS` is always answered `405` (breaks CORS preflight).
- **Bodies:** JSON only, hard limit 64 KiB. Larger or malformed bodies get
  `400 bad-request`.
- **Envelope:** success `{ "ok": true, "data": … }`; failure
  `{ "ok": false, "error": { "code", "message", "retryAfterSeconds?" } }`.

| Endpoint | Method | Data |
| --- | --- | --- |
| `/health` | GET | `{ version }` |
| `/token-status` | GET | `{ configured, source, writable }` |
| `/token` | POST | body `{ token }` — empty string clears; data `{ configured }` |
| `/search` | GET | filters (see below); repoCards. Non-slice data adds `sliceable`/`sliceCount`; slice mode swaps in window keys (`sliceIndex`, `sliceAnchor`, `sliceStart`/`sliceEnd`, `truncated`, …). Exact shapes: [docs/CONTRACT.md](docs/CONTRACT.md) (authoritative) |
| `/repo` | GET | query `full` = `owner/name`; data `{ repo, readme: { markdown } }` |
| `/favorites` | GET | `{ items }` (favoriteCards, newest first) |
| `/favorites` | POST | body `{ repo: repoCard }`; data `{ items }` |
| `/favorites/remove` | POST | body `{ id }`; data `{ items }` |
| `/translate` | POST | body `{ text }` (non-empty after trim, ≤ 12 000 chars); data `{ text }` — markdown translated to zh-CN, fenced code blocks verbatim |

### Search parameters

`q` (optional keyword), `days` (`1|7|30`, default 7), `minStars`
(integer 0–500, default 20), `language` (optional, short name such as
`TypeScript`), `page` (clamped 1–33, GitHub's search window), `sort` (`stars|forks|updated`,
default `stars`), `order` (`desc|asc`, default `desc`).

With no `q` the panel runs **discover mode**: repositories created within
`days` days with at least `minStars` stars. With a keyword, GitHub's query
becomes `keyword created:>DATE stars:>N fork:false [language:X]` (date =
today minus `days`, UTC). Empty `q` is valid; invalid `days`/`minStars`/
`sort`/`order` values return `400 bad-request`; GitHub's 256-character
query limit is enforced. 30 repositories per page; `lastPage` is
`ceil(total/30)` capped at 33 — GitHub's search only serves the first
1 000 results, so with 30 per page, page 34 and beyond would answer 422;
`page` is clamped into that same window.

The same route also serves a **slice mode** for browsing past that
window: `slice` (window index) + `slicePage`, optionally refined by
`sliceAnchor` (a pinned UTC hour), `sliceDepth`/`slicePart` (recursive
halving of an over-limit window). Those parameters, their validation,
and both response shapes (non-slice and slice) are specified
authoritatively in [docs/CONTRACT.md](docs/CONTRACT.md) — this section
intentionally does not duplicate them.

### Errors

`bad-request` (400), `not-found` (404), `forbidden` (403), `rate-limited`
(429, with `retryAfterSeconds` from GitHub's `x-ratelimit-reset`),
`network` (502, fetch/timeout), `upstream` (502, GitHub/translation
non-2xx statuses), `storage` (500, domain or table errors). An unexpected
internal error answers **500 with code `upstream`** (message prefixed
`internal error:`) — never a bare stack trace.

## GitHub token

Optional: without a token the shared unauthenticated quota applies
(roughly 60 core requests/hour and 10 searches/minute per IP); with a PAT,
5000/hour and 30 searches/minute. The token is stored as an api-key record
at the credential key `github-recent/token` (both segments match
`/^[a-z][a-z0-9-]*$/`) and is attached as `Authorization: Bearer …` on
GitHub calls. **The stored value never appears in any response, log, or
error message.** Set it from the panel or `POST /api/gh-recent/token`
with `{ "token": "ghp_…" }`; clear it with `{ "token": "" }`.

## Favorites

Stored in the `github_recent` storage domain (domain names must match
`/^[a-z][a-z0-9_]*$/`, hence the underscore), table `favorites`, one
record per repository keyed by its numeric GitHub id. A record is the
repoCard plus `addedAt` (ISO timestamp). Re-adding an already-favorite
repository updates its fields but keeps the original `addedAt`. Favorites
are never cached and always read live.

## README translation

`POST /api/gh-recent/translate` turns the detail-pane translate toggle into
zh-CN markdown: fenced code blocks (``` lines) pass through **verbatim**,
the remaining prose is chunked at paragraph, then sentence, then hard
boundaries into segments of at most 380 characters (≤ ~32 translated
segments for the 12 000-character cap), and the reassembly reinserts the
original separators. Leading/trailing whitespace of each segment stays out
of the translated body, so the result is immune to provider-side trimming.

The provider is [MyMemory](https://mymemory.translated.net) — keyless, no
Authorization, no token involvement, called as
`GET https://api.mymemory.translated.net/get?q=<segment>&langpair=en|zh-CN`
with concurrency 4, a 12 s timeout per segment, and a 45 s overall cap.
Live probe from this host: "Deploy the server with Docker Compose" →
"使用 Docker Compose 部署服务器". Quota failures (a translatedText starting
with `MYMEMORY WARNING`, `responseStatus` 403, or `quotaFinished`) map to
`rate-limited`; other non-200 statuses map to `upstream`. Results are
cached 600 s (separate ~100-entry cache). The provider call lives in one
small adapter function (`translateSegmentViaMyMemory`), so a future swap
is a local change. en → zh-CN only: non-English READMEs may translate
poorly — `docs/DETAIL.md` says so in the panel.

## Tools and slash commands

Same service functions as the routes — one implementation, two more
callers. Both commands use `recordInput` defaults.

| Tool | Command | Result |
| --- | --- | --- |
| `gh_recent_search` | `/gh-recent-search [keyword]` | total, up to 30 lines `owner/name ★stars — description (language, pushed date)`, page hint |
| `gh_recent_read` | `/gh-recent-read <owner/name>` | repo summary lines + README (markdown truncated to 8000 chars; `(no README found)` when absent) |

`gh_recent_search` parameters: `query` (optional — omit for discover
mode), `page`, `sort`, `order`, `language`, `days` (`1|7|30`), `minStars`.
The tools DSL validates `days`/`sort`/`order` before execution. Empty
command input means discover mode.

## Caching

In-memory, per-plugin-lifetime, with in-flight deduplication for identical
concurrent calls and separate caps: GitHub responses up to ~200 entries
(oldest dropped) — discover searches 600 s, keyword searches 60 s, repo
summaries 300 s, README raw bodies 600 s (truncated at 200 000 characters
for the route) — and translation results up to ~100 entries, 600 s each.
Upstream fetches time out after 15 s (12 s per translation segment,
45 s overall).

## Self-check

```sh
node --check index.js
```

Import smoke (no plugin activation; anchors `@deepseek-ai/*` at the
running installation the way the profile's two-anchor loader does after
install): resolve `@deepseek-ai/*` bare imports against
`$DSH/node_modules` via a `node:module` `register()` hook, then
`await import('./index.js')` and check `apply` is a function and `inject`
is `["webServer","credentials","storageDomain","commands","tools"]`.
Loading the module has no top-level side effects beyond pure schema
construction; the domain spec name is validated eagerly at load.

## Host lifecycle

`apply` registers transactionally: the web route lands first (a duplicate
prefix route aborts the whole apply before anything else registers), then
tools, then commands; only then does the storage domain open. Any registration
failure runs the cleanup immediately and rethrows, so a half-activated instance
leaves nothing behind. On success the cleanup is bound to the plugin fiber via
`ctx.effect` (disposers documented to run in reverse order when the fiber
unloads — `@deepseek-ai/cordis/src/fiber.ts`) *and* returned to the caller;
it is single-shot and also clears the HTTP/translation caches and closes the
domain, so a live instance and a replacement can never double-release. HMR
consequently cannot strand a half-registered instance; note the production
incident this guards against was the *opposite* half — the old fiber's teardown
never ran, so its route stayed bound and the next apply collided with it.

## Version

0.1.0 — `/health` reports the version from `package.json`.
