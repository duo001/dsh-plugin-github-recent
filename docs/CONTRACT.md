# github-recent bundle — build contract (authoritative)

Package `@local/dsh-plugin-github-recent` v0.1.0, dir `/home/dsh/dshspace/dsh-plugin-github-recent/`.
No build step, no TypeScript, no bundler. Host half = plain Node ESM (`index.js`); client half = browser module (`client.js`) loaded by `window.__ModuleLoader__`. React comes from the browser module table via `require('react')` inside the factory — never bundle your own React.

## File ownership

| File | Owner |
|---|---|
| `index.js`, `locale/en.json`, `locale/zh.json` | host-dev |
| `client.js`, `icon.svg`, `docs/DETAIL.md` | client-dev |
| `package.json`, `cordis.patch.yml`, `node_modules/`, `docs/CONTRACT.md` | lead (frozen unless a defect requires a change) |
| `README.md` | host-dev |

`package.json` + `cordis.patch.yml` are already final; do not rewrite them.

## Shared UI strings

Visible UI strings live inline in `client.js` (en + zh dictionaries); `locale/*.json` carries only `meta.title` / `meta.description` / `meta.detail` for the Plugins page. Do not add files beyond the ownership table without lead approval.

## HTTP route contract (Host serves, browser fetches)

One prefix route registered as `{ kind: 'prefix', path: '/api/gh-recent', handler }` — the handler matches `req.url` internally. Raw Node `IncomingMessage`/`ServerResponse` (see `@deepseek-ai/dsh-host-webserver` `lib/types/index.d.ts`: `WebRoute = { kind, path, handler(req, res) }`; `register` returns a disposer; register inside `apply` with `ctx.effect`).

**Admission (anti cross-site):** every request must carry header `x-gh-recent: dsh`, else respond `403 {"ok":false,"error":{"code":"forbidden","message":"..."}}`. Answer `OPTIONS` with 405 (breaks CORS preflight). Parse request bodies as UTF-8 JSON, limit 64 KiB.

All responses: `Content-Type: application/json; charset=utf-8`, body `{"ok":true,"data":...}` or `{"ok":false,"error":{"code":string,"message":string,"retryAfterSeconds?":number}}`.

| Method+Path | Body/Query | data |
|---|---|---|
| GET `/api/gh-recent/health` | — | `{version:"0.1.0"}` |
| GET `/api/gh-recent/token-status` | — | `{configured:boolean, source:string\|null, writable:boolean}` (never the value) |
| POST `/api/gh-recent/token` | `{token:string}` (empty string = clear) | `{configured:boolean}` |
| GET `/api/gh-recent/search` | `q` (**optional** — empty/absent = discover mode), `days` (`1\|7\|30`, default 7), `minStars` (integer 0..500, default 20), `language` (optional), `page` (1-based, clamp 1..33, default 1; **mutually exclusive with `slice`**), `sort` (`stars\|forks\|updated`, default `stars`), `order` (`desc\|asc`, default `desc`), `slice` (optional 1-based piece index `1..sliceCount` — enters slice mode, see below), `slicePage` (1..33, default 1, requires `slice`), `sliceAnchor` (optional UTC full hour `YYYY-MM-DDTHH:00:00Z`, default = current hour; future anchors and anchors older than 48 h are rejected), `sliceDepth` (optional integer 0..6, default 0), `slicePart` (optional integer `0..2^sliceDepth−1`, default 0; `sliceAnchor`/`sliceDepth`/`slicePart` each require `slice`) | non-slice: `{items:[repoCard], total:number, page:number, lastPage:number, incomplete:boolean, sliceable:true, sliceCount:number}` (last four keys' meaning unchanged; `sliceable`/`sliceCount` are additive). slice mode: `{items:[repoCard], total:number, lastPage:number, incomplete:boolean, truncated:boolean, sliceIndex:number, sliceCount:number, sliceAnchor:string, sliceDepth:number, slicePart:number, sliceStart:string, sliceEnd:string}` — no `page`/`sliceable` keys |
| GET `/api/gh-recent/repo` | `full` (`owner/name`, required) | `{repo:repoCard, readme:{markdown:string\|null}}` (markdown raw, truncated to 200_000 chars; null when 404) |
| GET `/api/gh-recent/favorites` | — | `{items:[favoriteCard]}` |
| POST `/api/gh-recent/favorites` | `{repo:repoCard}` (idempotent upsert) | `{items:[favoriteCard]}` |
| POST `/api/gh-recent/favorites/remove` | `{id:number}` | `{items:[favoriteCard]}` |
| POST `/api/gh-recent/translate` | `{text:string}` (non-empty after trim, ≤ 12_000 chars, else `bad-request`) | `{text:string}` — best-effort machine translation to zh-CN (see provider bullet below) |

`repoCard = { id:number, fullName:string, description:string|null, stars:number, forks:number, language:string|null, pushedAt:string|null, htmlUrl:string, avatarUrl:string|null, topics:string[] }`
`favoriteCard = repoCard & { addedAt:string }`

Error codes: `bad-request`, `not-found`, `forbidden`, `rate-limited` (GitHub 403 with `x-ratelimit-remaining: 0` → include `retryAfterSeconds` from `x-ratelimit-reset`), `network` (fetch reject/timeout), `upstream` (other non-2xx; include status in message), `storage` (domain errors).

### Slice mode (deep pagination past GitHub's 1000-result window)

GitHub search only serves the first 1 000 results of any single query (`page` × `per_page` ≤ 1 000 → with `per_page=30`, page 34+ answers 422). Slice mode partitions the same `days` window into equal time pieces and runs ONE query per piece with a `created:{start}..{end}` range, giving each piece its own 1 000-result budget. Route-only feature: the tools/commands never expose it.

- **Pieces, newest first**: `slice=1` is the piece ending at the anchor; higher indices go back in time. `days=7` → 7 pieces of 24 h each; `days=30` → 30 pieces of 24 h; `days=1` → 6 pieces of 4 h. `sliceCount` in every response tells the client how many pieces the current `days` window has.
- **Anchor**: default = the current UTC hour (`floor(now, 1 h)`), so boundaries are stable within an hour and cached pieces stay coherent. `sliceAnchor` (UTC full hour, `YYYY-MM-DDTHH:00:00Z`) pins it — future anchors and anchors more than 48 h old are `bad-request` (the 48 h message includes the earliest allowed value); the response always echoes the canonical `sliceAnchor` actually used, so the client can label results deterministically even across an hour boundary.
- **Subdivision**: `sliceDepth` (0..6) recursively bisects the selected piece into `2^depth` equal time segments; `slicePart` (0..`2^depth−1`, 0 = newest) picks one. Segment sizes: 24 h piece at depth 6 → 22.5 min; `days=1` 4 h piece at depth 6 → 3.75 min. `sliceDepth`/`slicePart` do NOT change `sliceCount` (it stays the primary-piece count: 6/7/30).
- **Piece query**: GitHub `created:` ranges are INCLUSIVE at both ends (verified live, m00572), so the upstream query ends at `sliceEnd − 1 s` — adjacent pieces/segments never overlap and never drop a repo created exactly at a seam. `created:{sliceStart}..{sliceEnd−1s}` plus the same filters as non-slice search — `{q} ` keyword prefix, `stars:>{minStars} fork:false`, optional `language:{lang}` — with `sort`/`order` carried unchanged; `per_page=30`; `slicePage` is the upstream page (1..33). Response `sliceStart`/`sliceEnd` are the LOGICAL half-open segment bounds (no −1 s in the response — only in the upstream query).
- **Slice response**: `items` (up to 30 repoCards), `total` = the piece/segment's own `total_count`, `lastPage` = `ceil(total/30)` capped at 33, `incomplete`, `truncated`, `sliceIndex`, `sliceCount`, `sliceAnchor`, `sliceDepth`, `slicePart`, `sliceStart`, `sliceEnd`. No `page`/`sliceable` keys. `sliceStart`/`sliceEnd` describe the actually-queried segment (piece when depth=0), so the client can render the exact range.
- **truncated** (new): `true` when `total > 990` (= `lastPage` cap 33 × 30 browsable). Independent of `incomplete`: GitHub's literal 1 000-result window still hides the deep tail — totals 991..1 000 are reachable only to page 33 (pages 34+ answer 422), so they are flagged truncated too. Render per-piece/segment numbers, never a grand total.
- **Non-slice responses** keep their exact old shape plus `sliceable:true` and `sliceCount` — no `truncated`/anchor keys there; old clients ignore the two new keys.
- **Exactly one upstream query per request**; neighbors are never prefetched — the client fetches piece N only when the user opens it.
- **Cache**: same TTLs as search (600 s discover / 60 s with keyword); the slice cache key adds `slice`, `sliceDepth`, `slicePart`, `slicePage`, and the anchor (explicit or hour-floored, whichever is in effect), so an identical anchor+subdivision+page repeat is a cache hit and each page/segment turn costs at most one upstream call.
- **Validation** (`bad-request`, existing style): `slice` outside `1..sliceCount`, non-integer `slice`/`slicePage`, `slicePage` outside `1..33`, `slicePage`/`sliceAnchor`/`sliceDepth`/`slicePart` without `slice`, `page` combined with `slice`, `sliceAnchor` not matching `YYYY-MM-DDTHH:00:00Z` (format) or not a real UTC hour (e.g. Feb 31), `sliceAnchor` in the future or older than 48 h (message names the earliest allowed hour), `sliceDepth` outside 0..6 or non-integer, `slicePart` outside `0..2^depth−1` or non-integer (message names the current max and depth).
- **Coverage note**: pieces tile the anchor-relative `[anchor − days×24 h, anchor]` window (4 h pieces for `days=1`); per-piece/segment `total`s may sum to more than the single-query `total` when GitHub's ranking drops results deep in the window — render per-piece numbers, never a grand total.

**Client acceptance (slice v2 UX):**
- The default popular view stays on the plain non-slice interface — browsing it makes NO slice-mode calls.
- Time mode is a parallel view entered from the popular view; the two modes keep independent state.
- Piece/segment labels use the response's exact `sliceStart`/`sliceEnd`/canonical `sliceAnchor` — never client-side recomputation.
- The client pins the echoed `sliceAnchor` for all follow-up piece/segment/page calls and offers a one-click renew to the current hour; a rejected stale anchor surfaces the host's `bad-request` (with its earliest-allowed message) instead of a silent refetch.
- `truncated:true` renders a warning plus on-demand halving (`sliceDepth`+`slicePart`) — deeper segments are fetched only when the user expands them.
- Leaving time mode returns to the popular view's original page unless filters changed in between.

## Host half (`index.js`) — verified facts

- Export form: `export function apply(ctx, config)` + `export const inject = [...]` (no `Config` in v0.1.0 — token goes to credentials, not config). Register everything inside `apply`, return cleanup disposers (`ctx.effect(fn)` returns a disposer; route/`commands`/`tools` registrations also return disposers — dispose all).
- `inject`: `['webServer', 'credentials', 'storageDomain', 'commands', 'tools']` — all exist in this profile's host runtime (verified by inspection).
- GitHub API: plain `fetch` (Node 22 native). Endpoints: `GET https://api.github.com/search/repositories?q=&page=&per_page=30&sort=&order=`, `GET https://api.github.com/repos/{full}`, `GET https://api.github.com/repos/{full}/readme` with header `Accept: application/vnd.github.raw+json`. Send `Accept: application/vnd.github+json`, optional `Authorization: Bearer <token>` when a token record exists. 15 s abort timeout per call.
- Search query builder (discover-first): GitHub `q` = `created:>YYYY-MM-DD stars:>{minStars} fork:false` (append ` language:{language}` when given; prefix `{q} ` when a keyword is present). Date = today minus `days`, UTC ISO date. Empty `q` is valid and must NOT return bad-request; invalid `days`/`minStars` values do. Slice mode (route-only) swaps the date floor for a `created:{sliceStart}..{sliceEnd−1s}` range (GitHub's created ranges are inclusive at both ends — verified live) built by the same filter suffix — see the Slice mode section.
- Translation provider (lead-verified probe 2026-12-08): `GET https://api.mymemory.translated.net/get?q=<urlencoded seg>&langpair=en|zh-CN` — keyless, confirmed working from this host ("Deploy the server with Docker Compose" → "使用 Docker Compose 部署服务器"). REJECTED providers, do not add: Google `translate.googleapis.com/...client=gtx` answers HTTP 429 from this VPS; Microsoft keyless endpoints are dead (edge.microsoft.com/translate/auth → 404) and Azure Translator needs a key. Implementation: extract fenced code blocks (``` lines) and pass them through UNtranslated; chunk the remaining prose at paragraph/sentence boundaries into segments ≤ 380 chars (max ~40 segments); fetch with concurrency 4, 12 s timeout per chunk, 45 s overall cap; reassemble with original separators. Response JSON: `responseData.translatedText` + `responseStatus` + `quotaFinished` — when `translatedText` starts with `MYMEMORY WARNING` or `responseStatus` is not 200 → `rate-limited` (quota) / `upstream`. No Authorization, no token involvement, en→zh-CN only (document that non-English READMEs may translate poorly). Cache by input-text key 600 s, cap ~100 entries. Keep the provider behind one small adapter function so a future swap is local.
- Cache (in-memory, per-plugin-lifetime): search 600 s in discover mode (no `q`), 60 s with a keyword, repo 300 s, readme 600 s, translations 600 s (~100 entries); slice mode shares the search TTLs and its key adds `slice`, `sliceDepth`, `slicePart`, `slicePage`, and the anchor (explicit or hour-floored — see Slice mode above); dedup identical inflight calls by cache key; cap each cache at ~200 entries (drop oldest). NEVER cache favorites (storage is source of truth).
- Token storage: `ctx.credentials.modifyRecord(key, mutate)` — read `@deepseek-ai/dsh-credentials/README.md` (records section) for the exact record-key format and mutation semantics, and `src/` or `lib/types` if the README leaves ambiguity. The record value stores the raw PAT. `token-status` uses the describe/readRecord path that never returns the value. If the record API differs from this sketch, adapt `index.js` and update this section of CONTRACT.md via the lead — the route contract above stays fixed.
- Favorites storage: `ctx.storageDomain.open(spec)` with `defineDomain({ name:'github_recent', version:1, tables:{ favorites: domainTable(favoriteSchema) } })` (underscore, NOT hyphen — `UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/` in `@deepseek-ai/dsh-storage/src/backend.ts:10` rejects hyphens and `defineDomain` throws at module load; verified by lead) from `@deepseek-ai/dsh-storage-domain` (ESM import — package is resolvable at runtime because profile bundles resolve from the dsh installation; `zod` is vendored in this package's `node_modules/`). `favoriteSchema` = zod object over favoriteCard (all fields required except description/language/pushedAt/avatarUrl/topics nullable with defaults). Use `domain.table('favorites').put(id, card)`, `.get(id)`, `.delete(id)`, and a way to list all (see `lib/types/domain.d.ts`; if there is no list API, keep an index record in a second table `index` or read keys from... check the type file — do not guess). Keep the handle in `apply`, `domain.close()` in cleanup.
- Tools (same service functions the routes call — one operation, two callers):
  - `gh_recent_search(query?: string, page?: number, sort?: 'stars'|'forks'|'updated', order?: 'desc'|'asc', language?: string, days?: number, minStars?: number)` → discover-first, same service function + defaults as the route (empty/absent query = discover: days=7, minStars=20, sort=stars, order=desc); tool result text: total + up to 30 lines `owner/name ★stars — description (language, pushed YYYY-MM-DD)` + `page x/y` hint.
  - `gh_recent_read(repo: "owner/name")` → repo summary lines + README markdown truncated to 8000 chars.
  - Definition shape: read `@deepseek-ai/dsh-tools/README.md` AND a real usage example in `@deepseek-ai/dsh-experimental-tool-worktree/src/` (`ctx.tools.register(definition, options)`). Follow the DSH tool schema DSL exactly as the example does. Do not invent a DSL.
- Commands: `ctx.commands.register({ name, description, input:{hint}, handler })` — `@deepseek-ai/dsh-commands/README.md`. Register `gh-recent-search` (hint `[keyword]`, empty rawInput = discover mode) and `gh-recent-read` (hint `<owner/name>`); handler returns `{kind:'success'|'error', text}`; set `recordInput` default. Both call the same service functions as tools.
- Locale files: `locale/en.json` + `locale/zh.json`, shape `{ "meta": { "title": "...", "description": "...", "detail": "docs/DETAIL.md" } }`. English sentence case. Title: "GitHub recent projects" (en) / "GitHub 项目浏览" (zh) — adjust wording if you have better copy, keep meaning.

## Client half (`client.js`) — verified facts

- Exact module shape (from the official template):
  ```js
  window.__ModuleLoader__.load({
    id: '@local/dsh-plugin-github-recent',
    factory(require) {
      const React = require('react');
      // ...components...
      return {
        inject: ['slots', 'locale'],
        apply(ctx) { /* ctx.slots.inject(...); return cleanup */ },
      };
    },
  });
  ```
- Slots (verified via `cordis_inspect_query` Client `Slots.listSubTree`):
  - Sidebar icon: `ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name:'sidebar.panellist', id:'github-recent', order:60, label:<localized thunk> }, (ownerProps) => <svg/>))`. ownerProps = `{ size:number, active:boolean }` — draw an original square icon (do NOT draw the GitHub octocat/logo: trademark); a simple repo/book glyph is fine.
  - Main panel: `ctx.slots.inject('main', () => ctx.slots.register({ name:'main', key:'github-recent' }, GitHubRecentPage))`. Standard slot props include `useResource`, `usePanelInfo`, `useSessions`, etc. — root-scope panel gets no Session binding; do not rely on session props.
- The client plugin's `apply` returns its cleanup. Register styles/timers inside `apply` (or component effects), never at factory top level.
- Locale: read `@deepseek-ai/dsh-client-locale/README.md` + `src/` for the exact `register`/`bind` usage; route ALL visible strings through it (zh + en dictionaries). Fallback to en for missing locales.
- Theme: style with `--dsw-alias-*` tokens only (corrected — the family in `dsh-client-ui-theme/src/styles/design-platform.css` is `--dsw-alias-*`, ~190+ tokens, and `practices.md:34` says the same; there is no `--dsh-alias-*` family. Radius tokens `--dsw-radius-xs..panel` with literal fallbacks are allowed. Query Client `Theme.listTokens` via `cordis_inspect_query` if a Client page is connected; else use installed source files as authority; copy spacing/type scale from the Plugin Manager page patterns — see `@deepseek-ai/dsh-client-ui-plugin-manager/src/` for markup/CSS patterns you may COPY (rename classes under `ghr-` prefix); never `import` that package.
- Rendering rules (practices.md): React components only, no iframe, no DOM writes outside your component subtree, no appending to document.body, one `<style>` node rendered as a React element (unmount removes it). CSS classes prefixed `ghr-`. Light/dark via alias tokens only — the panel must follow the app theme automatically.
- README rendering: hand-written GFM-subset renderer, **escape all HTML first**, then support: headings, bold/italic/strikethrough, inline code, fenced code blocks, links (render as `<a target="_blank" rel="noreferrer">`), images (render `src` as-is; GitHub raw URLs work), unordered/ordered lists (one nesting level), blockquotes, `---` hr, tables optional. Everything untrusted — no `dangerouslySetInnerHTML` with un-escaped content. Render via React (`dangerouslySetInnerHTML` after your own escaping is acceptable; document why it is safe in a code comment).
- Fetch helper: same-origin `fetch(path, { headers: { 'x-gh-recent': 'dsh' } })`, JSON decode, surface `{ok:false,error}` codes as localized banner text with retry where sensible.
- Page layout (single main panel `github-recent`):
  1. Header — filters first (discover experience, no keyword required): time range select (last 1 d / 7 d / 30 d, default 7 d), language select (few common presets + "All"), min stars select (0 / 10 / 20 / 50 / 100, default 20), then a SECONDARY optional keyword input (placeholder explicitly marks it optional), sort selector (stars default / forks / updated), order toggle (desc default), refresh button; token settings button (gear) opening an inline settings area/modal: token status line + password input + save/clear buttons calling `/token` routes; never display the stored value.
  2. Two views switched by tabs: Recent projects (discover/search results) / My favorites. Favorites tab lists favoriteCards with remove buttons and opens the same detail pane.
  3. List column: repo rows (avatar, `owner/name`, ★count, language with colored dot, 2-line description clamp, relative updated time). Pagination footer: prev/next + `page n / lastPage` + total count + a jump-to-page control (user request m00724): small localized input (zh「跳至第 [n] 页」/ en "Go to page [n]"), Enter applies; value clamped into `1..lastPage`; a jump follows the same page-change semantics as prev/next (cache lookup by key, scroll-to-top reset).
  4. Detail pane (right side or expandable, your layout call — keep it usable at 1000 px width): selected repo summary + "Open in GitHub" external link + favorite toggle + README rendered (scrollable) + a **translate toggle**: button offers 原文/中文 switch; when ON the client POSTs the README markdown to `/translate` (client truncates to 12_000 chars first and shows a localized note when truncation happened), renders the returned markdown through the SAME GFM renderer; per-repo translated state cached in component state (not storage); translating shows a spinner; failure shows a localized best-effort note (rate-limited = anonymous quota exhausted) and keeps the original text. en→zh-CN only; non-English READMEs may translate poorly — DETAIL.md says so.
  5. States: loading (skeleton/spinner), error banner (localized, with code), no-results (when filters are strict offer a "relax filters" quick action, e.g. reset minStars to 10 / widen days), README-missing note. Refresh policy (user ruling m00445): results live in a MODULE-scope cache (survives panel remounts within one page session, keyed by full filter set incl. keyword/page). On panel entry: show cached results for the current filter set INSTANTLY; auto-fetch only when that key is uncached or its fetchedAt is older than 24 h — at most one automatic refresh per day, everything else is the manual refresh button (which always forces a re-fetch). Changing any filter still fetches normally (~300 ms debounce); pressing Enter skips both the debounce and the cache and forces a re-fetch immediately. There is no required-keyword empty state. Remount must not reset browsing (user defect m00707): keyword, filters (days/minStars/language/sort/order), current page, and active tab live in a module-scope UI-state store next to the results cache and are restored on every panel entry — switching a dsh left-side tab away and back continues exactly where the user left off, served from cache per the 24 h rule. Restore the selected repo id as well (detail pane re-renders; host-side caches make the refetch cheap; per-repo translate state may reset to 原文).
  6. Scrolling (user defect m00445: "页面太长，内容无法滚动"): the panel root fills the slot and must NEVER let the whole page overflow. Header stays fixed; the list column and the detail pane each get their own `overflow-y: auto` region with independent scrollbars. Verify the layout holds with 100 rows and a 12_000-char rendered README at ~1400 px viewport height. Page switches (prev/next/jump) and result refreshes reset the list column's scroll to the top instantly (`scrollTop = 0`, behavior `auto`, no smooth animation) — the user must never land mid-list on the new page (user defect m00707). Narrow single-scroll layouts apply the same to the body scroll container.
- `docs/DETAIL.md`: bilingual (en then zh) — what the panel does, how to set the token, favorites behavior, rate-limit notes, what the tools/commands do. State only implemented behavior.

## Non-negotiables

- No new npm dependencies. No TypeScript. No JSX (plain `React.createElement`). No CDN. No `import` of any `@deepseek-ai/*` client package inside `client.js` (host half MAY import `@deepseek-ai/dsh-storage-domain` — it resolves from the dsh installation).
- `node --check index.js` and a `node --check client.js` equivalent (e.g. `node --input-type=module --check` on the file content) must pass before you report done.
- Escalate any API mismatch (a fact above turns out wrong in source) to the lead via team_report + a message instead of improvising around the contract.
