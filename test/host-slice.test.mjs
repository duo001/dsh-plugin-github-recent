// Standalone offline test for the github-recent host half — slice mode v2
// (sliceAnchor / sliceDepth / slicePart / truncated / seam-exclusive ranges).
//
// Run:   node test/host-slice.test.mjs
// Env:   DSH_INSTALL (default /opt/dsh-vps/dsh/0.2.2-rc.5) — the running DSH
//        installation whose node_modules anchors the bare @deepseek-ai/* imports,
//        exactly like the profile's two-anchor loader does after install.
//
// No network, no DSH services: apply() runs against a fake cordis ctx, a fake
// GitHub fetch, and a fake KV domain; Date.now is pinned for deterministic
// anchor math, so every boundary below is exact — no tolerance windows.
import assert from 'node:assert/strict'
import { register } from 'node:module'

// ---------------------------------------------------------------- resolve shim
const DSH_INSTALL = process.env.DSH_INSTALL ?? '/opt/dsh-vps/dsh/0.2.2-rc.5'
const ANCHOR = `file://${DSH_INSTALL}/node_modules/__anchor__.js`
const shimSource = `export async function resolve(specifier, context, next) {
  if (typeof specifier === 'string' && specifier.startsWith('@deepseek-ai/')) {
    return next(specifier, { ...context, parentURL: ${JSON.stringify(ANCHOR)} })
  }
  return next(specifier, context)
}`
register(`data:text/javascript,${encodeURIComponent(shimSource)}`)

const PLUGIN_URL = new URL('../index.js', import.meta.url)

// ---------------------------------------------------------------- fake ctx
const registered = { routes: [], tools: [], commands: [] }
const disposed = { routes: 0, tools: 0, commands: 0 }
const effectDisposers = []
let storageOpenCount = 0
let domainCloseCount = 0
const credentialRecords = new Map()
const kvStore = new Map()
const fakeCredentials = {
  async readRecord(key) { return credentialRecords.get(key) },
  async describeRecord(key) {
    const record = credentialRecords.get(key)
    return { configured: record !== undefined, kind: record?.kind, writable: true }
  },
  async modifyRecord(key, mutate) {
    const next = await mutate(credentialRecords.get(key))
    if (next !== undefined) credentialRecords.set(key, next)
    return next
  },
  async deleteRecord(key) { credentialRecords.delete(key) },
}
const fakeDomain = {
  table(name) {
    assert.equal(name, 'favorites')
    return {
      get: (key) => kvStore.get(key),
      put: async (key, value) => { kvStore.set(key, value) },
      delete: async (key) => { kvStore.delete(key) },
      entries: function* () { yield* kvStore.entries() },
      keys: function* () { yield* kvStore.keys() },
      get size() { return kvStore.size },
    }
  },
  close: async () => { domainCloseCount += 1 },
}
const fakeCtx = {
  webServer: {
    register(route) {
      registered.routes.push(route)
      return () => {
        disposed.routes += 1
        const i = registered.routes.indexOf(route)
        if (i >= 0) registered.routes.splice(i, 1)
      }
    },
  },
  credentials: fakeCredentials,
  storageDomain: { open: async () => { storageOpenCount += 1; return fakeDomain } },
  commands: {
    register(def) {
      registered.commands.push(def)
      return () => {
        disposed.commands += 1
        const i = registered.commands.indexOf(def)
        if (i >= 0) registered.commands.splice(i, 1)
      }
    },
  },
  tools: {
    register(def) {
      registered.tools.push(def)
      return () => {
        disposed.tools += 1
        const i = registered.tools.indexOf(def)
        if (i >= 0) registered.tools.splice(i, 1)
      }
    },
  },
  // cordis documents ctx.effect (src/fiber.ts: "Disposers run in reverse
  // registration order when the owning fiber unloads"): run the body now,
  // collect the returned disposer for fiber unload.
  effect(execute) {
    const dispose = execute()
    if (typeof dispose !== 'function') throw new Error('fake ctx.effect expects a disposer')
    effectDisposers.push(dispose)
    return () => { const i = effectDisposers.indexOf(dispose); if (i >= 0) effectDisposers.splice(i, 1) }
  },
}

// ---------------------------------------------------------------- fake fetch
const fetchLog = []
let fakeFetchBehavior = null
globalThis.fetch = async (url, init) => {
  const urlString = String(url)
  assert.ok(urlString.startsWith('https://api.github.com/'), 'slice tests only talk to fake GitHub: ' + urlString)
  fetchLog.push({ url: urlString, init })
  if (fakeFetchBehavior === null) throw new Error('no fake behavior configured')
  return await fakeFetchBehavior(url, init)
}
const jsonResponse = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: async () => body,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
})
const ghRepo = (id, fullName, stars) => ({
  id, full_name: fullName, description: `desc ${id}`,
  stargazers_count: stars, forks_count: 2, language: 'TypeScript',
  pushed_at: '2026-12-01T10:00:00Z', html_url: `https://github.com/${fullName}`,
  owner: { avatar_url: 'https://avatars.githubusercontent.com/u/1' }, topics: ['demo'],
})
const searchBody = (items, total = items.length) => ({ total_count: total, items, incomplete_results: false })

// ---------------------------------------------------------------- req/res plumbing
function makeReq({ method = 'GET', url, headers = {}, chunks = [] }) {
  const handlers = {}
  return {
    method, url, headers,
    on(event, handler) { handlers[event] = handler; return this },
    _run() {
      for (const chunk of chunks) handlers.data?.(Buffer.from(chunk))
      handlers.end?.()
    },
  }
}
function makeRes() {
  return {
    statusCode: 0, headers: {}, headersSent: false, body: '', destroyed: false,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    end(body) { this.body = body ?? ''; this.headersSent = true },
    destroy() { this.destroyed = true },
  }
}
async function callRoute(handler, { method = 'GET', url, headers = {}, chunks = [] }) {
  const req = makeReq({ method, url, headers, chunks })
  const res = makeRes()
  const settled = handler(req, res)
  req._run()
  await settled
  return { status: res.statusCode, headers: res.headers, body: res.body === '' ? null : JSON.parse(res.body) }
}
const GH = { 'x-gh-recent': 'dsh' }

// ---------------------------------------------------------------- deterministic clock
const T0 = Date.parse('2026-12-10T08:30:00Z') // pinned "now": mid-hour
const HOUR = Math.floor(T0 / 3_600_000) * 3_600_000 // 2026-12-10T08:00:00Z
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const realNow = Date.now
Date.now = () => T0
try {
  // ---------------------------------------------------------------- load + apply
  const plugin = await import(PLUGIN_URL)
  assert.equal(typeof plugin.apply, 'function')
  const cleanup = plugin.apply(fakeCtx, {})
  assert.equal(registered.routes.length, 1, 'one route registered')
  const route = registered.routes[0]
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/api/gh-recent')
  assert.equal(registered.tools.length, 2, 'two tools registered')
  assert.equal(registered.commands.length, 2, 'two commands registered')
  assert.equal(storageOpenCount, 1, 'domain opens exactly once, after registrations land')
  assert.equal(effectDisposers.length, 1, 'cleanup bound to the plugin fiber via ctx.effect')
  const handler = route.handler

  // ---------------------------------------------------------------- A. default anchor + contract field set
  fakeFetchBehavior = async () => jsonResponse(200, searchBody([ghRepo(1, 'a/one', 42)], 55))
  let out = await callRoute(handler, { url: '/api/gh-recent/search?slice=1&slicePage=1', headers: GH })
  assert.equal(out.status, 200, JSON.stringify(out.body))
  assert.deepEqual(Object.keys(out.body.data).sort(), [
    'incomplete', 'items', 'lastPage', 'sliceAnchor', 'sliceCount', 'sliceDepth', 'sliceEnd',
    'sliceIndex', 'slicePart', 'sliceStart', 'total', 'truncated',
  ], 'slice response field set')
  assert.equal(out.body.data.sliceAnchor, iso(HOUR), 'default anchor = current hour floored')
  assert.equal(out.body.data.sliceIndex, 1)
  assert.equal(out.body.data.sliceCount, 7)
  assert.equal(out.body.data.sliceDepth, 0, 'depth defaults to 0')
  assert.equal(out.body.data.slicePart, 0, 'part defaults to 0')
  assert.equal(out.body.data.sliceStart, iso(HOUR - 86_400_000), 'piece 1 = last day before anchor')
  assert.equal(out.body.data.sliceEnd, iso(HOUR), 'piece 1 ends at the anchor (logical, half-open)')
  assert.equal(out.body.data.truncated, false, '55 < 990 browseable results')
  let upstream = new URL(fetchLog.at(-1).url)
  assert.equal(upstream.searchParams.get('q'), `created:${iso(HOUR - 86_400_000)}..${iso(HOUR - 1_000)} stars:>20 fork:false`, 'upstream end is 1 s short (seam-exclusive)')
  assert.equal(upstream.searchParams.get('page'), '1')
  assert.equal(upstream.searchParams.get('per_page'), '30')

  // ---------------------------------------------------------------- B. explicit anchor pins the window
  const ANCHOR_A = HOUR - 2 * 3_600_000 // 2026-12-10T06:00:00Z — 2 h in the past
  out = await callRoute(handler, { url: `/api/gh-recent/search?slice=1&sliceAnchor=${iso(ANCHOR_A)}`, headers: GH })
  assert.equal(out.status, 200, JSON.stringify(out.body))
  assert.equal(out.body.data.sliceAnchor, iso(ANCHOR_A), 'explicit anchor echoed canonically')
  assert.equal(out.body.data.sliceStart, iso(ANCHOR_A - 86_400_000))
  assert.equal(out.body.data.sliceEnd, iso(ANCHOR_A))
  upstream = new URL(fetchLog.at(-1).url)
  assert.equal(upstream.searchParams.get('q'), `created:${iso(ANCHOR_A - 86_400_000)}..${iso(ANCHOR_A - 1_000)} stars:>20 fork:false`, 'query built from the explicit anchor, not the clock')

  // pinned anchor is cached like any other key: immediate repeat = cache hit
  const pinnedCalls = fetchLog.length
  out = await callRoute(handler, { url: `/api/gh-recent/search?slice=1&sliceAnchor=${iso(ANCHOR_A)}`, headers: GH })
  assert.equal(fetchLog.length, pinnedCalls, 'immediate repeat of the pinned anchor = cache hit, zero upstream')
  // one hour later the discover TTL (600 s) has lapsed, so the pinned call refetches
  // once — but the window must still come from the anchor, not the moved clock
  Date.now = () => T0 + 3_600_000
  out = await callRoute(handler, { url: `/api/gh-recent/search?slice=1&sliceAnchor=${iso(ANCHOR_A)}`, headers: GH })
  assert.equal(fetchLog.length, pinnedCalls + 1, 'TTL lapse refetches once — key/anchor unchanged by the flip')
  assert.equal(out.body.data.sliceAnchor, iso(ANCHOR_A), 'window still pinned to the explicit anchor after the hour flip')
  assert.equal(out.body.data.sliceEnd, iso(ANCHOR_A), 'pinned geometry unchanged after the flip')
  upstream = new URL(fetchLog.at(-1).url)
  assert.equal(upstream.searchParams.get('q'), `created:${iso(ANCHOR_A - 86_400_000)}..${iso(ANCHOR_A - 1_000)} stars:>20 fork:false`, 'upstream range rebuilt from the anchor, not the flipped clock')
  // default anchor after the flip moves with the clock and pays exactly one upstream call
  out = await callRoute(handler, { url: '/api/gh-recent/search?slice=1', headers: GH })
  assert.equal(fetchLog.length, pinnedCalls + 2, 'default anchor moved with the clock: one fresh upstream call')
  assert.equal(out.body.data.sliceAnchor, iso(HOUR + 3_600_000))
  Date.now = () => T0

  // ---------------------------------------------------------------- C. recursive bisection geometry (days=7, 24 h piece)
  const P1_START = HOUR - 86_400_000 // 2026-12-09T08:00:00Z
  const cases = [
    // [depth, part, expectedStart, expectedUpstreamEnd, expectedSliceEnd]
    [1, 0, iso(HOUR - 12 * 3_600_000), iso(HOUR - 1_000), iso(HOUR)], // newest half
    [1, 1, iso(P1_START), iso(HOUR - 12 * 3_600_000 - 1_000), iso(HOUR - 12 * 3_600_000)], // older half
    [2, 3, iso(P1_START), iso(P1_START + 6 * 3_600_000 - 1_000), iso(P1_START + 6 * 3_600_000)], // oldest quarter
    [6, 63, iso(P1_START), iso(P1_START + 1_350_000 - 1_000), iso(P1_START + 1_350_000)], // day piece depth 6: 22.5 min segments
  ]
  for (const [depth, part, start, upstreamEnd, end] of cases) {
    out = await callRoute(handler, { url: `/api/gh-recent/search?slice=1&sliceDepth=${depth}&slicePart=${part}&sliceAnchor=${iso(HOUR)}`, headers: GH })
    assert.equal(out.status, 200, `depth=${depth} part=${part}: ` + JSON.stringify(out.body))
    assert.equal(out.body.data.sliceDepth, depth)
    assert.equal(out.body.data.slicePart, part)
    assert.equal(out.body.data.sliceCount, 7, 'sliceCount counts primary pieces, not segments')
    assert.equal(out.body.data.sliceStart, start, `depth=${depth} part=${part} start`)
    assert.equal(out.body.data.sliceEnd, end, `depth=${depth} part=${part} end`)
    upstream = new URL(fetchLog.at(-1).url)
    assert.equal(upstream.searchParams.get('q'), `created:${start}..${upstreamEnd} stars:>20 fork:false`, `depth=${depth} part=${part} upstream range`)
  }
  // depth=1 halves tile the piece exactly, no overlap and no gap
  out = await callRoute(handler, { url: `/api/gh-recent/search?slice=1&sliceDepth=1&slicePart=0&sliceAnchor=${iso(HOUR)}`, headers: GH })
  const half0 = out.body.data
  out = await callRoute(handler, { url: `/api/gh-recent/search?slice=1&sliceDepth=1&slicePart=1&sliceAnchor=${iso(HOUR)}`, headers: GH })
  const half1 = out.body.data
  assert.equal(half1.sliceEnd, half0.sliceStart, 'older half ends exactly where the newer half starts')

  // days=1 pieces are 4 h; depth 6 reaches 3.75 min segments
  out = await callRoute(handler, { url: `/api/gh-recent/search?days=1&slice=1&sliceDepth=6&slicePart=63&sliceAnchor=${iso(HOUR)}`, headers: GH })
  assert.equal(out.status, 200, JSON.stringify(out.body))
  assert.equal(out.body.data.sliceCount, 6)
  assert.equal(out.body.data.sliceStart, iso(HOUR - 4 * 3_600_000))
  assert.equal(out.body.data.sliceEnd, iso(HOUR - 4 * 3_600_000 + 225_000))
  upstream = new URL(fetchLog.at(-1).url)
  assert.equal(upstream.searchParams.get('q'), `created:${iso(HOUR - 4 * 3_600_000)}..${iso(HOUR - 4 * 3_600_000 + 224_000)} stars:>20 fork:false`)

  // ---------------------------------------------------------------- D. truncated thresholds
  for (const [total, truncated, stars] of [[990, false, 21], [991, true, 22], [1500, true, 23]]) {
    fakeFetchBehavior = async () => jsonResponse(200, searchBody([ghRepo(2, 't/big', 5)], total))
    out = await callRoute(handler, { url: `/api/gh-recent/search?slice=2&sliceAnchor=${iso(HOUR)}&minStars=${stars}`, headers: GH })
    assert.equal(out.status, 200)
    assert.equal(out.body.data.total, total)
    assert.equal(out.body.data.truncated, truncated, `total ${total} → truncated ${truncated}`)
    assert.equal(out.body.data.lastPage, 33, 'lastPage stays capped at 33')
  }
  // incomplete is independent of truncated
  fakeFetchBehavior = async () => jsonResponse(200, { total_count: 50, items: [], incomplete_results: true })
  out = await callRoute(handler, { url: `/api/gh-recent/search?slice=3&sliceAnchor=${iso(HOUR)}&minStars=51`, headers: GH })
  assert.equal(out.body.data.truncated, false)
  assert.equal(out.body.data.incomplete, true, 'incomplete stays a separate upstream signal')

  // ---------------------------------------------------------------- E. validation errors (bad-request, exact fragments)
  const badCases = [
    ['sliceDepth=7', 'sliceDepth must be an integer between 0 and 6'],
    ['sliceDepth=-1', 'sliceDepth must be an integer between 0 and 6'],
    ['sliceDepth=abc', 'sliceDepth must be an integer'],
    ['slicePart=1', 'slicePart must be an integer between 0 and 0 (sliceDepth 0)'],
    ['sliceDepth=2&slicePart=4', 'slicePart must be an integer between 0 and 3 (sliceDepth 2)'],
    ['slicePart=-1', 'slicePart must be an integer between 0 and 0 (sliceDepth 0)'],
    ['slicePart=1.5', 'slicePart must be an integer'],
    [`sliceAnchor=${iso(HOUR + 3_600_000)}`, 'sliceAnchor must not be in the future'],
    [`sliceAnchor=${iso(HOUR - 49 * 3_600_000)}`, 'sliceAnchor must be within the past 48 hours (earliest allowed ' + iso(HOUR - 48 * 3_600_000) + ')'],
    ['sliceAnchor=2026-12-10T08:30:00Z', 'sliceAnchor must be a UTC hour in YYYY-MM-DDTHH:00:00Z form'],
    ['sliceAnchor=2026-02-31T00:00:00Z', 'sliceAnchor must be a real UTC hour'],
    ['sliceAnchor=2026-12-10t08:00:00z', 'sliceAnchor must be a UTC hour in YYYY-MM-DDTHH:00:00Z form'],
    ['page=2', 'page and slice cannot be combined'],
  ]
  for (const [params, fragment] of badCases) {
    out = await callRoute(handler, { url: `/api/gh-recent/search?slice=1&${params}`, headers: GH })
    assert.equal(out.status, 400, params + ' → ' + JSON.stringify(out.body))
    assert.equal(out.body.error.code, 'bad-request')
    assert.ok(out.body.error.message.includes(fragment), `${params} → ${out.body.error.message}`)
  }
  // exactly 48 h old is the accepted boundary
  fakeFetchBehavior = async () => jsonResponse(200, searchBody([ghRepo(3, 'b/old', 9)], 7))
  out = await callRoute(handler, { url: `/api/gh-recent/search?slice=1&sliceAnchor=${iso(HOUR - 48 * 3_600_000)}`, headers: GH })
  assert.equal(out.status, 200, JSON.stringify(out.body))
  assert.equal(out.body.data.sliceAnchor, iso(HOUR - 48 * 3_600_000))
  // new params without slice are rejected like slicePage
  for (const params of ['sliceAnchor=' + iso(HOUR), 'sliceDepth=1', 'slicePart=0']) {
    out = await callRoute(handler, { url: `/api/gh-recent/search?${params}`, headers: GH })
    assert.equal(out.status, 400, params)
    assert.ok(out.body.error.message.includes('requires slice'), `${params} → ${out.body.error.message}`)
  }

  // ---------------------------------------------------------------- F. exactly one upstream per turn, zero prefetch
  fakeFetchBehavior = async () => jsonResponse(200, searchBody([ghRepo(4, 'c/cnt', 6)], 40))
  const base = fetchLog.length
  out = await callRoute(handler, { url: `/api/gh-recent/search?q=cachetest&slice=1&sliceAnchor=${iso(HOUR)}`, headers: GH })
  assert.equal(fetchLog.length, base + 1)
  out = await callRoute(handler, { url: `/api/gh-recent/search?q=cachetest&slice=1&sliceAnchor=${iso(HOUR)}`, headers: GH })
  assert.equal(fetchLog.length, base + 1, 'identical anchor+depth+part+page repeat = cache hit')
  out = await callRoute(handler, { url: `/api/gh-recent/search?q=cachetest&slice=1&slicePart=1&sliceDepth=1&sliceAnchor=${iso(HOUR)}`, headers: GH })
  assert.equal(fetchLog.length, base + 2, 'switching part = one upstream call')
  out = await callRoute(handler, { url: `/api/gh-recent/search?q=cachetest&slice=1&slicePart=1&sliceDepth=1&slicePage=2&sliceAnchor=${iso(HOUR)}`, headers: GH })
  assert.equal(fetchLog.length, base + 3, 'page turn inside a segment = one upstream call')
  out = await callRoute(handler, { url: `/api/gh-recent/search?q=cachetest&slice=2&sliceAnchor=${iso(HOUR)}`, headers: GH })
  assert.equal(fetchLog.length, base + 4, 'neighbor piece fetched only on demand — never prefetched')

  // ---------------------------------------------------------------- G. non-slice responses stay v1-shaped
  fakeFetchBehavior = async () => jsonResponse(200, searchBody([ghRepo(5, 'd/plain', 3)], 12))
  out = await callRoute(handler, { url: '/api/gh-recent/search?q=plainv1', headers: GH })
  assert.equal(out.status, 200)
  assert.deepEqual(Object.keys(out.body.data).sort(), ['incomplete', 'items', 'lastPage', 'page', 'sliceCount', 'sliceable', 'total'], 'non-slice key set unchanged — no truncated/anchor keys')
  assert.equal(out.body.data.sliceable, true)
  assert.equal(out.body.data.sliceCount, 7)

  // ---------------------------------------------------------------- H. lifecycle: HMR replacement and rollback
  const mainCounts = () => [registered.routes.length, registered.tools.length, registered.commands.length]
  assert.deepEqual(mainCounts(), [1, 2, 2], 'main instance fully registered before lifecycle tests')
  assert.deepEqual([disposed.routes, disposed.tools, disposed.commands], [0, 0, 0], 'nothing disposed while the main instance is live')

  // Second instance factory: an isolated fake ctx that mirrors the production
  // failure modes dsh-hmr can hit when the previous fiber's teardown overlaps.
  const makeFakeCtx = ({ failRoute = false, failSecondTool = false } = {}) => {
    const state = {
      routes: [], tools: [], commands: [], effects: [],
      openCount: 0, closes: 0,
      routeDisposed: 0, toolsDisposed: 0, commandsDisposed: 0,
    }
    const ctx = {
      webServer: {
        register(route) {
          if (failRoute) throw new Error('webserver: duplicate prefix route "/api/gh-recent"')
          state.routes.push(route)
          return () => { state.routeDisposed += 1; state.routes.pop() }
        },
      },
      credentials: fakeCredentials,
      storageDomain: {
        open: async () => {
          state.openCount += 1
          return { table: fakeDomain.table, close: async () => { state.closes += 1 } }
        },
      },
      commands: { register(def) { state.commands.push(def); return () => { state.commandsDisposed += 1; state.commands.pop() } } },
      tools: {
        register(def) {
          if (failSecondTool && state.tools.length === 1) throw new Error('tools: duplicate definition name')
          state.tools.push(def)
          return () => { state.toolsDisposed += 1; state.tools.pop() }
        },
      },
      effect(execute) { const dispose = execute(); state.effects.push(dispose); return () => {} },
    }
    return { ctx, state }
  }

  // H1: duplicate prefix route aborts the new apply before anything else
  // registers; the previous instance keeps everything it owns.
  const dup = makeFakeCtx({ failRoute: true })
  let dupError = null
  try { plugin.apply(dup.ctx, {}) } catch (error) { dupError = error }
  assert.ok(dupError instanceof Error, 'duplicate route aborts apply')
  assert.equal(dupError.message, 'webserver: duplicate prefix route "/api/gh-recent"')
  assert.deepEqual([dup.state.routes.length, dup.state.tools.length, dup.state.commands.length], [0, 0, 0], 'failed apply leaves no registration behind')
  assert.equal(dup.state.openCount, 0, 'failed apply opens no storage domain')
  assert.equal(dup.state.effects.length, 0, 'failed apply binds no effect')
  assert.deepEqual(mainCounts(), [1, 2, 2], 'previous instance untouched')
  out = await callRoute(handler, { url: '/api/gh-recent/health', headers: GH })
  assert.equal(out.status, 200, 'previous instance still serves')

  // H2: a mid-sequence registration failure rolls back every landed registration.
  const partial = makeFakeCtx({ failSecondTool: true })
  let partialError = null
  try { plugin.apply(partial.ctx, {}) } catch (error) { partialError = error }
  assert.ok(partialError instanceof Error, 'mid-sequence failure aborts apply')
  assert.equal(partialError.message, 'tools: duplicate definition name')
  assert.equal(partial.state.routeDisposed, 1, 'the route that landed before the failure is released')
  assert.equal(partial.state.toolsDisposed, 1, 'the tool that landed before the failure is released')
  assert.equal(partial.state.commandsDisposed, 0, 'commands after the failure point never register')
  assert.deepEqual([partial.state.routes.length, partial.state.tools.length, partial.state.commands.length], [0, 0, 0], 'rollback leaves no residue')
  assert.equal(partial.state.openCount, 0, 'no domain opened for a failed apply')

  // H3: the ctx.effect binding alone releases a live instance (fiber unload
  // path), and the single-shot guard makes the returned disposer a no-op.
  const live = makeFakeCtx()
  const liveCleanup = plugin.apply(live.ctx, {})
  assert.equal(live.state.effects.length, 1, 'cleanup bound via ctx.effect')
  assert.equal(live.state.openCount, 1, 'domain opened after registrations land')
  live.state.effects[0]() // fiber unload
  await new Promise((resolve) => setTimeout(resolve, 0)) // domain close chains through a microtask
  assert.deepEqual([live.state.routes.length, live.state.tools.length, live.state.commands.length], [0, 0, 0], 'fiber unload unregisters everything')
  assert.equal(live.state.closes, 1, 'domain closed exactly once')
  liveCleanup() // returned disposer after the effect already ran
  assert.equal(live.state.closes, 1, 'single-shot guard: no double close')

  // ---------------------------------------------------------------- cleanup contract (main instance)
  assert.equal(typeof cleanup, 'function')
  cleanup()
  await new Promise((resolve) => setTimeout(resolve, 0)) // domain close chains through a microtask
  assert.deepEqual(mainCounts(), [0, 0, 0], 'returned disposer unregisters the main instance')
  assert.equal(domainCloseCount, 1, 'main instance domain closed once')
  console.log('HOST SLICE TESTS PASSED')
} finally {
  Date.now = realNow
}
