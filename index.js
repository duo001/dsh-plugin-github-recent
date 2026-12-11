/**
 * Host half of the github-recent bundle (@local/dsh-plugin-github-recent).
 *
 * Serves one prefix route `/api/gh-recent` (GitHub search / repo + README /
 * token management / favorites), and exposes the same operations as model
 * tools (`gh_recent_search`, `gh_recent_read`) and slash commands
 * (`gh-recent-search`, `gh-recent-read`). See docs/CONTRACT.md — the
 * authoritative build contract this file implements.
 *
 * No build step: plain Node ESM. `zod` is vendored in this package's
 * node_modules; `@deepseek-ai/dsh-tools` and `@deepseek-ai/dsh-storage-domain`
 * resolve from the dsh installation at runtime.
 */

import { readFileSync } from 'node:fs'

import { defineTool } from '@deepseek-ai/dsh-tools'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

/** Services required before this plugin may start. */
export const inject = ['webServer', 'credentials', 'storageDomain', 'commands', 'tools']

const ROUTE_PATH = '/api/gh-recent'
const ADMISSION_HEADER = 'x-gh-recent'
const ADMISSION_VALUE = 'dsh'
const FALLBACK_VERSION = '0.1.0'
const GITHUB_API = 'https://api.github.com'
const USER_AGENT = 'dsh-plugin-github-recent'
const FETCH_TIMEOUT_MS = 15_000
const BODY_LIMIT_BYTES = 64 * 1024
const README_ROUTE_MAX_CHARS = 200_000
const README_TOOL_MAX_CHARS = 8_000
const PER_PAGE = 30
// GitHub search only serves the first 1 000 results; with per_page 30, page 34+ answers 422.
const SEARCH_PAGE_MAX = 33
/** Slice-mode browseable cap: 33 pages × 30 items. Piece totals above it are reported as `truncated` (incomplete stays a separate upstream signal). */
const SEARCH_BROWSEABLE_MAX = SEARCH_PAGE_MAX * PER_PAGE
// Recursive bisection of a slice piece: depth 6 reaches 22.5 min segments (24 h piece) / 3.75 min (days=1 piece).
const SLICE_DEPTH_MAX = 6
/** Explicit slice anchors: full UTC hours only (`YYYY-MM-DDTHH:00:00Z`), never future, at most 48 h in the past. */
const SLICE_ANCHOR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/
const SLICE_ANCHOR_MAX_AGE_MS = 48 * 3_600_000
const SEARCH_TTL_DISCOVER_S = 600
const SEARCH_TTL_KEYWORD_S = 60
const REPO_TTL_S = 300
const README_TTL_S = 600
const CACHE_MAX_ENTRIES = 200
// Translation (MyMemory, keyless, en → zh-CN only).
const TRANSLATE_MAX_CHARS = 12_000
const TRANSLATE_TTL_S = 600
const TRANSLATE_CACHE_MAX_ENTRIES = 100
const TRANSLATE_SEG_MAX_CHARS = 380
const TRANSLATE_CONCURRENCY = 4
const TRANSLATE_SEG_TIMEOUT_MS = 12_000
const TRANSLATE_TOTAL_TIMEOUT_MS = 45_000
const MYMEMORY_ENDPOINT = 'https://api.mymemory.translated.net/get'
/** dsh-credentials record key: `<scope>/<id>`, both segments `/^[a-z][a-z0-9-]*$/`. */
const TOKEN_RECORD_KEY = 'github-recent/token'
/** dsh-storage-domain domain name: must match UNIT_NAME_RE `/^[a-z][a-z0-9_]*$/` (no hyphens). */
const FAVORITES_DOMAIN_NAME = 'github_recent'
const SORT_KEYS = ['stars', 'forks', 'updated']
const ORDER_KEYS = ['desc', 'asc']
const DAY_CHOICES = [1, 7, 30]
const LANGUAGE_PATTERN = /^[A-Za-z0-9+#._-]+$/
const FULL_NAME_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
/** GitHub rejects search queries longer than 256 characters. */
const GITHUB_QUERY_MAX_CHARS = 256
/** Commands/executor signals are deliberately NOT wired into upstream fetches:
 * identical in-flight calls are deduplicated and shared, so one caller's
 * abort would cancel other callers' result. The 15 s timeout bounds every
 * call, and a finished fetch lands in the cache for later callers anyway. */

/** Operation failure with a route-contract error code attached. */
class ServiceError extends Error {
  /**
   * @param {string} code - one of bad-request|not-found|forbidden|rate-limited|network|upstream|storage
   * @param {string} message - human-readable, never contains the stored token value
   * @param {{ retryAfterSeconds?: number }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'ServiceError'
    this.code = code
    if (Number.isFinite(extra.retryAfterSeconds)) this.retryAfterSeconds = extra.retryAfterSeconds
  }
}

/** HTTP status for each route-contract error code. */
function statusForCode(code) {
  switch (code) {
    case 'bad-request': return 400
    case 'forbidden': return 403
    case 'not-found': return 404
    case 'rate-limited': return 429
    case 'network': return 502
    case 'upstream': return 502
    case 'storage': return 500
    default: return 500
  }
}

/** `owner/name` accepted by the repo/readme paths (GitHub allows [A-Za-z0-9_.-]). */
function normalizeFullName(input) {
  if (typeof input !== 'string') throw new ServiceError('bad-request', 'repo must be a string "owner/name"')
  const value = input.trim()
  if (!FULL_NAME_PATTERN.test(value)) {
    throw new ServiceError('bad-request', 'repo must look like "owner/name" using letters, digits, "_", ".", "-"')
  }
  return value.toLowerCase()
}

/**
 * Validate and normalize search options shared by the route, the tool, and
 * the command. Empty/absent keyword is valid (discover mode); invalid
 * days/minStars/sort/order values are rejected; page clamps to 1..33 (GitHub search window).
 */
function normalizeSearchOptions({ keyword, days, minStars, language, page, sort, order, slice, slicePage, sliceAnchor, sliceDepth, slicePart }) {
  const problems = []
  let kw = ''
  if (keyword !== undefined && keyword !== null) {
    if (typeof keyword !== 'string') problems.push('q must be a string')
    else kw = keyword.trim()
  }
  let dayCount = 7
  if (days !== undefined && days !== null && days !== '') {
    dayCount = Number(days)
    if (!Number.isInteger(dayCount) || !DAY_CHOICES.includes(dayCount)) {
      problems.push('days must be one of 1, 7, 30')
    }
  }
  let stars = 20
  if (minStars !== undefined && minStars !== null && minStars !== '') {
    stars = Number(minStars)
    if (!Number.isInteger(stars) || stars < 0 || stars > 500) {
      problems.push('minStars must be an integer between 0 and 500')
    }
  }
  let lang = ''
  if (language !== undefined && language !== null) {
    if (typeof language !== 'string') problems.push('language must be a string')
    else {
      lang = language.trim()
      if (lang !== '' && !LANGUAGE_PATTERN.test(lang)) {
        problems.push('language must be a short name such as TypeScript, Go, or C++ (no spaces)')
      }
    }
  }
  // Slice mode (deep pagination): entered only by passing `slice`; `slicePage` defaults to 1.
  // `sliceAnchor` pins the window end (full UTC hour, default = current hour), `sliceDepth`/
  // `slicePart` recursively bisect the chosen piece (part 0 = newest segment).
  const sliceGiven = slice !== undefined && slice !== null && slice !== ''
  const slicePageGiven = slicePage !== undefined && slicePage !== null && slicePage !== ''
  const sliceAnchorGiven = sliceAnchor !== undefined && sliceAnchor !== null && sliceAnchor !== ''
  const sliceDepthGiven = sliceDepth !== undefined && sliceDepth !== null && sliceDepth !== ''
  const slicePartGiven = slicePart !== undefined && slicePart !== null && slicePart !== ''
  let sliceNumber = null
  let slicePageNumber = 1
  let sliceAnchorMs = null
  let sliceDepthNumber = 0
  let slicePartNumber = 0
  if (sliceGiven) {
    const max = sliceCountForDays(dayCount)
    const n = Number(slice)
    if (!Number.isInteger(n)) problems.push('slice must be an integer')
    else if (n < 1 || n > max) problems.push(`slice must be an integer between 1 and ${max}`)
    else sliceNumber = n
    const p = slicePageGiven ? Number(slicePage) : 1
    if (!Number.isInteger(p)) problems.push('slicePage must be an integer')
    else if (p < 1 || p > SEARCH_PAGE_MAX) problems.push(`slicePage must be an integer between 1 and ${SEARCH_PAGE_MAX}`)
    else slicePageNumber = p
    if (sliceAnchorGiven) {
      if (typeof sliceAnchor !== 'string' || !SLICE_ANCHOR_PATTERN.test(sliceAnchor)) {
        problems.push('sliceAnchor must be a UTC hour in YYYY-MM-DDTHH:00:00Z form')
      } else {
        const parsed = Date.parse(sliceAnchor)
        if (Number.isNaN(parsed) || isoSeconds(parsed) !== sliceAnchor) {
          problems.push('sliceAnchor must be a real UTC hour in YYYY-MM-DDTHH:00:00Z form')
        } else {
          const hourNow = Math.floor(Date.now() / 3_600_000) * 3_600_000
          if (parsed > hourNow) problems.push('sliceAnchor must not be in the future')
          else if (parsed < hourNow - SLICE_ANCHOR_MAX_AGE_MS) {
            problems.push(`sliceAnchor must be within the past 48 hours (earliest allowed ${isoSeconds(hourNow - SLICE_ANCHOR_MAX_AGE_MS)})`)
          } else sliceAnchorMs = parsed
        }
      }
    }
    if (sliceDepthGiven) {
      const d = Number(sliceDepth)
      if (!Number.isInteger(d)) problems.push('sliceDepth must be an integer')
      else if (d < 0 || d > SLICE_DEPTH_MAX) problems.push(`sliceDepth must be an integer between 0 and ${SLICE_DEPTH_MAX}`)
      else sliceDepthNumber = d
    }
    if (slicePartGiven) {
      const part = Number(slicePart)
      const maxPart = 2 ** sliceDepthNumber - 1
      if (!Number.isInteger(part)) problems.push('slicePart must be an integer')
      else if (part < 0 || part > maxPart) problems.push(`slicePart must be an integer between 0 and ${maxPart} (sliceDepth ${sliceDepthNumber})`)
      else slicePartNumber = part
    }
    if (page !== undefined && page !== null && page !== '') {
      problems.push('page and slice cannot be combined (use slicePage inside slice mode)')
    }
  } else {
    if (slicePageGiven) problems.push('slicePage requires slice')
    if (sliceAnchorGiven) problems.push('sliceAnchor requires slice')
    if (sliceDepthGiven) problems.push('sliceDepth requires slice')
    if (slicePartGiven) problems.push('slicePart requires slice')
  }
  let pageNumber = 1
  if (page !== undefined && page !== null && page !== '') {
    pageNumber = Number(page)
    if (!Number.isFinite(pageNumber)) pageNumber = 1
    pageNumber = Math.max(1, Math.min(SEARCH_PAGE_MAX, Math.trunc(pageNumber)))
  }
  let sortKey = 'stars'
  if (sort !== undefined && sort !== null && sort !== '') {
    if (!SORT_KEYS.includes(sort)) problems.push('sort must be one of stars, forks, updated')
    else sortKey = sort
  }
  let orderKey = 'desc'
  if (order !== undefined && order !== null && order !== '') {
    if (!ORDER_KEYS.includes(order)) problems.push('order must be desc or asc')
    else orderKey = order
  }
  if (problems.length > 0) throw new ServiceError('bad-request', problems.join('; '))
  return { keyword: kw, days: dayCount, minStars: stars, language: lang, page: pageNumber, sort: sortKey, order: orderKey, slice: sliceNumber, slicePage: slicePageNumber, sliceAnchor: sliceAnchorMs, sliceDepth: sliceDepthNumber, slicePart: slicePartNumber }
}

/** Shared filter suffix: `created:<qualifier> stars:>N fork:false [+ language:X] [+ keyword prefix]`. */
function appendSearchFilters(createdQualifier, { keyword, minStars, language }) {
  let q = `${createdQualifier} stars:>${minStars} fork:false`
  if (language !== '') q += ` language:${language}`
  if (keyword !== '') q = `${keyword} ${q}`
  if (q.length > GITHUB_QUERY_MAX_CHARS) {
    throw new ServiceError('bad-request', `search query is too long (GitHub allows at most ${GITHUB_QUERY_MAX_CHARS} characters)`)
  }
  return q
}

/**
 * Discover-first GitHub search query: `created:>DATE stars:>N fork:false`,
 * plus ` language:X` when given, with the keyword prefixed when present.
 * Date = today minus `days`, UTC ISO date.
 */
function buildSearchQuery(options) {
  const since = new Date(Date.now() - options.days * 86_400_000).toISOString().slice(0, 10)
  return appendSearchFilters(`created:>${since}`, options)
}

// -------------------------------------------------------------- day slices (deep pagination past the 1000-result window)
/** Slice count for a window: days=1 drills into 6 four-hour pieces, larger windows into one piece per day. */
function sliceCountForDays(days) {
  return days === 1 ? 6 : days
}

/** ISO timestamp with millisecond precision stripped — the shape GitHub's `created:A..B` qualifier and the panel labels share. */
function isoSeconds(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * Slice geometry. The window's last `days` days are split into equal pieces,
 * NEWEST FIRST: piece k (1-based) = [anchor − k×span, anchor − (k−1)×span].
 * The anchor defaults to the current hour floored, so piece boundaries (and
 * therefore cache keys) stay stable within an hour instead of drifting per
 * request; an explicit `sliceAnchor` pins it for session-stable pagination.
 */
function sliceBoundsFor(days, sliceIndex, anchorMs) {
  const anchor = anchorMs ?? Math.floor(Date.now() / 3_600_000) * 3_600_000
  const spanMs = days === 1 ? 4 * 3_600_000 : 86_400_000
  const pieceStartMs = anchor - sliceIndex * spanMs
  const pieceEndMs = anchor - (sliceIndex - 1) * spanMs
  return { anchorMs: anchor, pieceStartMs, pieceEndMs }
}

/**
 * Recursive bisection of a piece: `sliceDepth` d splits [pieceStartMs, pieceEndMs)
 * into 2^d equal segments, `slicePart` p (0-based, NEWEST FIRST) picks one:
 * segment = [pieceEndMs − (p+1)×span, pieceEndMs − p×span].
 */
function segmentBoundsFor(pieceStartMs, pieceEndMs, depth, part) {
  const segmentSpanMs = (pieceEndMs - pieceStartMs) / 2 ** depth
  const segmentEndMs = pieceEndMs - part * segmentSpanMs
  return { segmentStartMs: segmentEndMs - segmentSpanMs, segmentEndMs }
}

/**
 * GitHub's `created:A..B` qualifier is inclusive on BOTH ends (verified live:
 * `created:T..T` matches a repo created exactly at T), so adjacent segments
 * would double-count a repo created on the shared boundary. Upstream queries
 * therefore end 1 s short; response `sliceEnd` stays the logical half-open end.
 */
function inclusiveEndIso(endMs) {
  return isoSeconds(endMs - 1_000)
}

/** Slice-mode GitHub search query: same filters, `created:START..END` restricted to one segment (END already seam-exclusive). */
function buildSliceQuery(options, startIso, upstreamEndIso) {
  return appendSearchFilters(`created:${startIso}..${upstreamEndIso}`, options)
}

/** Map one GitHub repository object onto the route-contract repoCard. */
function mapRepoCard(repo) {
  return {
    id: repo.id,
    fullName: repo.full_name,
    description: repo.description ?? null,
    stars: repo.stargazers_count ?? 0,
    forks: repo.forks_count ?? 0,
    language: repo.language ?? null,
    pushedAt: repo.pushed_at ?? null,
    htmlUrl: repo.html_url,
    avatarUrl: repo.owner?.avatar_url ?? null,
    topics: Array.isArray(repo.topics) ? repo.topics : [],
  }
}

/** Collapse whitespace so one repo always renders as one result line. */
function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim()
}

/** Validate a client-submitted repoCard (POST /favorites body). */
function normalizeRepoCardInput(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ServiceError('bad-request', 'repo must be a repoCard object')
  }
  if (!Number.isInteger(raw.id)) throw new ServiceError('bad-request', 'repo.id must be an integer')
  if (typeof raw.fullName !== 'string' || raw.fullName.trim() === '') throw new ServiceError('bad-request', 'repo.fullName must be a non-empty string')
  if (typeof raw.htmlUrl !== 'string' || raw.htmlUrl.trim() === '') throw new ServiceError('bad-request', 'repo.htmlUrl must be a non-empty string')
  const text = (value) => (typeof value === 'string' ? value : null)
  return {
    id: raw.id,
    fullName: raw.fullName,
    description: text(raw.description),
    stars: typeof raw.stars === 'number' ? raw.stars : 0,
    forks: typeof raw.forks === 'number' ? raw.forks : 0,
    language: text(raw.language),
    pushedAt: text(raw.pushedAt),
    htmlUrl: raw.htmlUrl,
    avatarUrl: text(raw.avatarUrl),
    topics: Array.isArray(raw.topics) ? raw.topics.filter((topic) => typeof topic === 'string') : [],
  }
}

/** One line of tool/command search output: `owner/name ★stars — description (language, pushed date)`. */
function formatRepoLine(repo) {
  const meta = [repo.language, repo.pushedAt ? `pushed ${String(repo.pushedAt).slice(0, 10)}` : null]
    .filter(Boolean).join(', ')
  const description = repo.description ? ` — ${oneLine(repo.description)}` : ''
  return `${repo.fullName} ★${repo.stars}${description}${meta ? ` (${meta})` : ''}`
}

/** Shared text form (tool + command): total, up to 30 lines, page hint. */
function formatSearchResult({ items, total, page, lastPage, incomplete }) {
  const head = `${total} repositories matched (page ${page}/${lastPage}${incomplete ? ', results incomplete' : ''})`
  const foot = page < lastPage
    ? `Page ${page} of ${lastPage}; pass a higher page number for more.`
    : `End of results (page ${page} of ${lastPage}).`
  return [head, ...items.map(formatRepoLine), foot].join('\n')
}

/** Shared text form (tool + command): repo summary lines + README (8000 chars). */
function formatReadResult({ repo, readme }) {
  const meta = [
    `★ ${repo.stars} stars · ${repo.forks} forks`,
    repo.language,
    repo.pushedAt ? `pushed ${String(repo.pushedAt).slice(0, 10)}` : null,
  ].filter(Boolean).join(' · ')
  const head = [
    repo.fullName,
    repo.description ? oneLine(repo.description) : null,
    meta,
    repo.htmlUrl,
    repo.topics.length > 0 ? `topics: ${repo.topics.join(', ')}` : null,
  ].filter(Boolean).join('\n')
  let markdown
  if (readme.markdown === null) {
    markdown = '(no README found)'
  } else if (readme.markdown.length > README_TOOL_MAX_CHARS) {
    markdown = `${readme.markdown.slice(0, README_TOOL_MAX_CHARS)}\n…(README truncated at ${README_TOOL_MAX_CHARS} characters)`
  } else {
    markdown = readme.markdown
  }
  return `${head}\n\n${markdown}`
}

/** Shared error text for command results. */
function commandErrorText(commandName, error) {
  if (error instanceof ServiceError) return `${commandName} failed (${error.code}): ${error.message}`
  return `${commandName} failed: ${error instanceof Error ? error.message : String(error)}`
}

/** Shared error message for tool executions. */
function toolErrorText(toolName, error) {
  if (error instanceof ServiceError) return `${toolName} failed (${error.code}): ${error.message}`
  return `${toolName} failed: ${error instanceof Error ? error.message : String(error)}`
}

// ------------------------------------------------------------- translation
/**
 * MyMemory escapes quotes in translatedText ("&#39;", "&quot;"); undo only
 * those artifacts so rendered markdown reads naturally. Other entities are
 * left alone (they may be intentional in the source).
 */
function unescapeProviderQuotes(text) {
  return text
    .replaceAll('&#39;', "'")
    .replaceAll('&#x27;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&#34;', '"')
}

/**
 * THE translation provider adapter — the single place this bundle talks to
 * a translation service, so a future swap stays local. MyMemory is keyless:
 * GET get?q=<segment>&langpair=en|zh-CN. No Authorization, no token involvement.
 */
async function translateSegmentViaMyMemory(segment) {
  const url = `${MYMEMORY_ENDPOINT}?${new URLSearchParams({ q: segment, langpair: 'en|zh-CN' })}`
  let response
  try {
    response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(TRANSLATE_SEG_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ServiceError('network', `translation request failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) {
    throw new ServiceError('upstream', `translation provider responded with status ${response.status}`)
  }
  let data
  try {
    data = await response.json()
  } catch {
    throw new ServiceError('upstream', 'translation provider returned invalid JSON')
  }
  const translated = data?.responseData?.translatedText
  if (typeof translated !== 'string') {
    throw new ServiceError('upstream', 'translation provider returned no translatedText')
  }
  if (translated.startsWith('MYMEMORY WARNING')) {
    throw new ServiceError('rate-limited', 'translation quota exhausted (provider warning)')
  }
  const status = Number(data?.responseStatus)
  if (status !== 200) {
    if (data?.quotaFinished === true || status === 403) {
      throw new ServiceError('rate-limited', 'translation quota exhausted')
    }
    throw new ServiceError('upstream', `translation provider status ${data?.responseStatus ?? 'missing'}`)
  }
  return unescapeProviderQuotes(translated)
}

/**
 * Split markdown into fenced-code parts (passed through untranslated) and
 * prose parts. Line-based, so `parts.map(...).join('\n')` rebuilds the input
 * exactly: every part boundary is one original newline. An unclosed fence
 * swallows the rest of the document.
 */
function splitFencesAndProse(text) {
  const parts = []
  let proseLines = []
  let fenceLines = []
  let inFence = false
  const pushProse = () => {
    if (proseLines.length > 0) {
      parts.push({ fence: false, lines: proseLines })
      proseLines = []
    }
  }
  for (const line of text.split('\n')) {
    if (/^\s{0,3}```/.test(line)) {
      if (inFence) {
        fenceLines.push(line)
        parts.push({ fence: true, lines: fenceLines })
        fenceLines = []
        inFence = false
      } else {
        pushProse()
        fenceLines = [line]
        inFence = true
      }
      continue
    }
    if (inFence) fenceLines.push(line)
    else proseLines.push(line)
  }
  if (inFence) parts.push({ fence: true, lines: fenceLines })
  else pushProse()
  return parts
}

/**
 * Chunk one prose part into translation segments of at most 380 characters at
 * paragraph boundaries, then sentence boundaries, then hard slices. Each
 * segment carries its exact trailing separator (`tail`): interior separators
 * ride inside the translated body (providers preserve line structure well
 * enough for prose); the final tail is reinserted verbatim at reassembly so
 * joins stay deterministic. Blank segments are emitted for pass-through.
 */
function segmentProse(text) {
  const pieces = []
  const paragraphParts = text.split(/(\n\n+)/)
  for (let i = 0; i < paragraphParts.length; i += 2) {
    const body = paragraphParts[i] ?? ''
    const tail = paragraphParts[i + 1] ?? ''
    if (body.length <= TRANSLATE_SEG_MAX_CHARS) {
      pieces.push({ body, tail })
      continue
    }
    // Oversized paragraph: split at sentence ends, keeping the punctuation and
    // trailing whitespace attached to each sentence (it stays out of the
    // translated bodies via `tail`).
    const sentenceParts = body.split(/([.!?。！？]+["')\]]*\s*)/)
    for (let j = 0; j < sentenceParts.length; j += 2) {
      const sentence = sentenceParts[j] ?? ''
      const sentenceTail = sentenceParts[j + 1] ?? ''
      if (sentence.length <= TRANSLATE_SEG_MAX_CHARS) {
        pieces.push({ body: sentence, tail: sentenceTail })
        continue
      }
      // Pathological sentence: hard slices, tail attached to the last slice.
      for (let start = 0; start < sentence.length; start += TRANSLATE_SEG_MAX_CHARS) {
        const slice = sentence.slice(start, start + TRANSLATE_SEG_MAX_CHARS)
        pieces.push({ body: slice, tail: start + TRANSLATE_SEG_MAX_CHARS >= sentence.length ? sentenceTail : '' })
      }
    }
  }
  // Pack adjacent pieces up to 380 chars (≤ 12000/380 = 32 translated
  // segments, under the ~40 budget). Separator-only pieces extend the
  // previous tail instead of entering a translated body.
  const segments = []
  for (const piece of pieces) {
    const last = segments.at(-1)
    if (piece.body === '') {
      if (last !== undefined) last.tail += piece.tail
      else segments.push({ head: '', body: '', tail: piece.tail })
      continue
    }
    if (last !== undefined && last.body.length + last.tail.length + piece.body.length + piece.tail.length <= TRANSLATE_SEG_MAX_CHARS) {
      last.body += `${last.tail}${piece.body}`
      last.tail = piece.tail
    } else {
      segments.push({ head: '', body: piece.body, tail: piece.tail })
    }
  }
  // Providers trim whitespace at segment edges; keep leading/trailing
  // whitespace out of the translated body so reassembly is trim-immune.
  for (const segment of segments) {
    const leading = (/^\s*/.exec(segment.body) ?? [''])[0]
    const core = segment.body.slice(leading.length)
    const trailing = (/\s*$/.exec(core) ?? [''])[0]
    segment.head = leading
    segment.body = core.slice(0, core.length - trailing.length)
    segment.tail = `${trailing}${segment.tail}`
  }
  return segments
}

/** Run worker over items with at most `limit` concurrent calls; results in input order. */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const lanes = Array.from({ length: Math.max(0, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await worker(items[index])
    }
  })
  await Promise.all(lanes)
  return results
}

/** Reject with errorFactory() after ms; late rejections of the loser are swallowed. */
function withTimeoutMs(promise, ms, errorFactory) {
  void promise.catch(() => {})
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(errorFactory()), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Translate a README (or other markdown) to zh-CN, best effort. Fenced code
 * blocks pass through verbatim; prose is segmented (≤ 380 chars, ≤ ~40
 * segments), fetched with concurrency 4, 12 s per segment (inside the
 * adapter), 45 s overall, then reassembled with original separators.
 */
async function translateMarkdown(text) {
  const parts = splitFencesAndProse(text)
  const partSegments = parts.map((part) => (part.fence ? null : segmentProse(part.lines.join('\n'))))
  const jobs = []
  for (const segments of partSegments) {
    if (segments === null) continue
    for (const segment of segments) {
      if (segment.body.trim() !== '') jobs.push(segment)
    }
  }
  const translatedBodies = await withTimeoutMs(
    mapWithConcurrency(jobs, TRANSLATE_CONCURRENCY, (segment) => translateSegmentViaMyMemory(segment.body)),
    TRANSLATE_TOTAL_TIMEOUT_MS,
    () => new ServiceError('network', `translation timed out after ${TRANSLATE_TOTAL_TIMEOUT_MS / 1000} s`),
  )
  const done = new Map()
  translatedBodies.forEach((translated, index) => done.set(jobs[index], translated))
  return parts
    .map((part, partIndex) => {
      const segments = partSegments[partIndex]
      if (segments === null) return part.lines.join('\n')
      let out = ''
      for (const segment of segments) {
        out += segment.body.trim() === ''
          ? `${segment.head}${segment.body}${segment.tail}`
          : `${segment.head}${done.get(segment)}${segment.tail}`
      }
      return out
    })
    .join('\n')
}

/**
 * favoriteCard = repoCard & { addedAt }. All fields required except
 * description/language/pushedAt/avatarUrl/topics, which are nullable with
 * defaults (per contract). zod validates at the storage durable boundary.
 */
const favoriteSchema = z.object({
  id: z.number(),
  fullName: z.string(),
  description: z.string().nullable().default(null),
  stars: z.number(),
  forks: z.number(),
  language: z.string().nullable().default(null),
  pushedAt: z.string().nullable().default(null),
  htmlUrl: z.string(),
  avatarUrl: z.string().nullable().default(null),
  topics: z.array(z.string()).nullable().default([]),
  addedAt: z.string(),
})

/** Domain name must match UNIT_NAME_RE `/^[a-z][a-z0-9_]*$/` — underscores, not hyphens. */
const favoritesDomainSpec = defineDomain({
  name: FAVORITES_DOMAIN_NAME,
  version: 1,
  tables: { favorites: domainTable(favoriteSchema) },
})

/** Read this package's version from package.json (called inside apply, not at module load). */
function readPackageVersion() {
  try {
    const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    if (typeof manifest.version === 'string' && manifest.version !== '') return manifest.version
  } catch { /* fall through to the hardcoded default */ }
  return FALLBACK_VERSION
}

/**
 * Register the route, tools, and commands; return the cleanup disposer.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host runtime services.
 */
export function apply(ctx) {
  const version = readPackageVersion()

  // ---------------------------------------------------------------- caching
  /**
   * Bounded TTL cache; insertion-ordered so the oldest entry drops first.
   * HTTP responses hold up to ~200 entries, translation results up to ~100.
   */
  function makeCache(maxEntries) {
    const store = new Map()
    return {
      get(key) {
        const entry = store.get(key)
        if (entry === undefined) return undefined
        if (entry.expires <= Date.now()) {
          store.delete(key)
          return undefined
        }
        return entry.data
      },
      set(key, ttlSeconds, data) {
        store.set(key, { expires: Date.now() + ttlSeconds * 1000, data })
        while (store.size > maxEntries) {
          store.delete(store.keys().next().value)
        }
      },
      clear() { store.clear() },
    }
  }

  const httpCache = makeCache(CACHE_MAX_ENTRIES)
  const translationCache = makeCache(TRANSLATE_CACHE_MAX_ENTRIES)
  /** key -> Promise for identical in-flight calls (shared by both caches; keys are namespaced). */
  const inflight = new Map()

  /** Cache + dedupe one operation. Favorites are never routed through here. */
  async function cached(store, key, ttlSeconds, produce) {
    const hit = store.get(key)
    if (hit !== undefined) return hit
    let pending = inflight.get(key)
    if (pending === undefined) {
      pending = (async () => {
        try {
          const data = await produce()
          store.set(key, ttlSeconds, data)
          return data
        } finally {
          inflight.delete(key)
        }
      })()
      inflight.set(key, pending)
    }
    return pending
  }

  // -------------------------------------------------------------- token
  /** The stored PAT value never leaves this closure except into GitHub's Authorization header. */
  async function readToken() {
    const record = await ctx.credentials.readRecord(TOKEN_RECORD_KEY)
    if (record !== undefined && record.kind === 'api-key' && typeof record.key === 'string' && record.key !== '') {
      return record.key
    }
    return null
  }

  async function getTokenStatus() {
    const info = await ctx.credentials.describeRecord(TOKEN_RECORD_KEY)
    return {
      configured: info.configured === true,
      source: info.configured === true ? 'credential-record' : null,
      writable: info.writable === true,
    }
  }

  async function setToken(rawToken) {
    if (typeof rawToken !== 'string') throw new ServiceError('bad-request', 'token must be a string')
    const token = rawToken.trim()
    if (token === '') {
      await ctx.credentials.deleteRecord(TOKEN_RECORD_KEY)
      return { configured: false }
    }
    if (token.length > 4096) throw new ServiceError('bad-request', 'token is too long (at most 4096 characters)')
    await ctx.credentials.modifyRecord(TOKEN_RECORD_KEY, () => ({ kind: 'api-key', key: token }))
    return { configured: true }
  }

  // -------------------------------------------------------------- github client
  async function ghFetch(pathname, { accept = 'application/vnd.github+json' } = {}) {
    const token = await readToken()
    const headers = { accept, 'user-agent': `${USER_AGENT}/${version}` }
    if (token !== null) headers.authorization = `Bearer ${token}`
    try {
      return await fetch(`${GITHUB_API}${pathname}`, {
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
    } catch (error) {
      throw new ServiceError('network', `GitHub request failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** GitHub 403 with x-ratelimit-remaining: 0 → rate-limited (+ retryAfterSeconds from x-ratelimit-reset). */
  function checkRateLimit(response) {
    if (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0') {
      const nowSeconds = Math.floor(Date.now() / 1000)
      const reset = Number(response.headers.get('x-ratelimit-reset'))
      const retryAfterSeconds = Number.isFinite(reset) ? Math.max(1, reset - nowSeconds) : NaN
      const extra = Number.isFinite(retryAfterSeconds) ? { retryAfterSeconds } : {}
      throw new ServiceError('rate-limited', 'GitHub API rate limit reached', extra)
    }
  }

  async function ghJson(pathname) {
    const response = await ghFetch(pathname)
    checkRateLimit(response)
    if (response.ok) return await response.json()
    if (response.status === 404) throw new ServiceError('not-found', 'GitHub reports this resource does not exist')
    throw new ServiceError('upstream', `GitHub API responded with status ${response.status}`)
  }

  /** README raw body; null when GitHub answers 404; truncated for the route contract. */
  async function ghReadmeRaw(full) {
    const response = await ghFetch(`/repos/${full}/readme`, { accept: 'application/vnd.github.raw+json' })
    checkRateLimit(response)
    if (response.status === 404) return null
    if (!response.ok) throw new ServiceError('upstream', `GitHub API responded with status ${response.status}`)
    const text = await response.text()
    return text.length > README_ROUTE_MAX_CHARS ? text.slice(0, README_ROUTE_MAX_CHARS) : text
  }

  // -------------------------------------------------------------- services
  /** One operation, many callers: route, tool, command. */
  async function searchRepositories(rawOptions) {
    const options = normalizeSearchOptions(rawOptions ?? {})
    const ttl = options.keyword === '' ? SEARCH_TTL_DISCOVER_S : SEARCH_TTL_KEYWORD_S
    if (options.slice !== null) {
      // Slice mode: exactly one upstream query per request; boundaries come from the
      // explicit or current-hour anchor, then the piece may be bisected by depth/part.
      const { anchorMs, pieceStartMs, pieceEndMs } = sliceBoundsFor(options.days, options.slice, options.sliceAnchor)
      const anchorIso = isoSeconds(anchorMs)
      const { segmentStartMs, segmentEndMs } = segmentBoundsFor(pieceStartMs, pieceEndMs, options.sliceDepth, options.slicePart)
      const startIso = isoSeconds(segmentStartMs)
      const endIso = isoSeconds(segmentEndMs)
      const cacheKey = ['search', options.keyword, options.days, options.minStars, options.language, 'slice', options.slice, options.sliceDepth, options.slicePart, options.slicePage, options.sort, options.order, anchorIso].join('|')
      return await cached(httpCache, cacheKey, ttl, async () => {
        const params = new URLSearchParams({
          q: buildSliceQuery(options, startIso, inclusiveEndIso(segmentEndMs)),
          page: String(options.slicePage),
          per_page: String(PER_PAGE),
          sort: options.sort,
          order: options.order,
        })
        const data = await ghJson(`/search/repositories?${params}`)
        const total = typeof data.total_count === 'number' ? data.total_count : 0
        return {
          items: Array.isArray(data.items) ? data.items.map(mapRepoCard) : [],
          total,
          lastPage: Math.max(1, Math.min(SEARCH_PAGE_MAX, Math.ceil(total / PER_PAGE))),
          incomplete: data.incomplete_results === true,
          truncated: total > SEARCH_BROWSEABLE_MAX,
          sliceIndex: options.slice,
          sliceCount: sliceCountForDays(options.days),
          sliceAnchor: anchorIso,
          sliceDepth: options.sliceDepth,
          slicePart: options.slicePart,
          sliceStart: startIso,
          sliceEnd: endIso,
        }
      })
    }
    const query = buildSearchQuery(options)
    const cacheKey = ['search', options.keyword, options.days, options.minStars, options.language, options.page, options.sort, options.order].join('|')
    return await cached(httpCache, cacheKey, ttl, async () => {
      const params = new URLSearchParams({
        q: query,
        page: String(options.page),
        per_page: String(PER_PAGE),
        sort: options.sort,
        order: options.order,
      })
      const data = await ghJson(`/search/repositories?${params}`)
      const total = typeof data.total_count === 'number' ? data.total_count : 0
      return {
        items: Array.isArray(data.items) ? data.items.map(mapRepoCard) : [],
        total,
        page: options.page,
        lastPage: Math.max(1, Math.min(SEARCH_PAGE_MAX, Math.ceil(total / PER_PAGE))),
        incomplete: data.incomplete_results === true,
        sliceable: true,
        sliceCount: sliceCountForDays(options.days),
      }
    })
  }

  async function readRepository(fullInput) {
    const full = normalizeFullName(fullInput)
    return await cached(httpCache, `repo|${full}`, REPO_TTL_S, async () => {
      const [owner, name] = full.split('/')
      const repo = await ghJson(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`)
      return { repo: mapRepoCard(repo) }
    })
  }

  async function readRepositoryWithReadme(fullInput) {
    const full = normalizeFullName(fullInput)
    const { repo } = await readRepository(full)
    const markdown = await cached(httpCache, `readme|${full}`, README_TTL_S, () => ghReadmeRaw(full))
    return { repo, readme: { markdown } }
  }

  /** Translate README markdown to zh-CN (MyMemory, keyless). Cached 600 s, capped separately. */
  async function translateText(rawText) {
    if (typeof rawText !== 'string') throw new ServiceError('bad-request', 'text must be a string')
    if (rawText.length > TRANSLATE_MAX_CHARS) {
      throw new ServiceError('bad-request', `text is too long (at most ${TRANSLATE_MAX_CHARS} characters)`)
    }
    if (rawText.trim() === '') throw new ServiceError('bad-request', 'text must not be empty')
    return await cached(translationCache, `translate|${rawText}`, TRANSLATE_TTL_S, async () => ({ text: await translateMarkdown(rawText) }))
  }

  // -------------------------------------------------------------- favorites storage
  /**
   * Storage-domain open promise. The registration block assigns it only after
   * every registration landed, so an apply that fails (for example a duplicate
   * route while dsh-hmr is replacing this plugin) never opens a domain handle;
   * the open itself stays in the background so a broken backend degrades
   * favorites only, not the whole plugin.
   */
  let domainOpen = null
  const openDomain = () => {
    domainOpen = Promise.resolve(ctx.storageDomain.open(favoritesDomainSpec))
    domainOpen.catch(() => {}) // failures surface per request as storage errors
  }

  async function favoritesTable() {
    try {
      const domain = await domainOpen
      return domain.table('favorites')
    } catch (error) {
      if (error instanceof ServiceError) throw error
      throw new ServiceError('storage', `favorites storage is unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Table-level calls are wrapped so a failing backend always surfaces as error code 'storage', never a 500. */
  async function withStorageErrors(what, work) {
    try {
      return await work()
    } catch (error) {
      if (error instanceof ServiceError) throw error
      throw new ServiceError('storage', `favorites ${what} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function listFavorites() {
    const table = await favoritesTable()
    return await withStorageErrors('list', async () => {
      const items = Array.from(table.entries(), ([, card]) => card)
      items.sort((a, b) => String(b.addedAt ?? '').localeCompare(String(a.addedAt ?? '')) || b.id - a.id)
      return items
    })
  }

  async function addFavorite(rawCard) {
    const card = normalizeRepoCardInput(rawCard)
    const table = await favoritesTable()
    await withStorageErrors('add', async () => {
      const existing = table.get(String(card.id))
      const record = {
        ...card,
        addedAt: typeof existing?.addedAt === 'string' ? existing.addedAt : new Date().toISOString(),
      }
      await table.put(String(card.id), record)
    })
    return await listFavorites()
  }

  async function removeFavorite(rawId) {
    if (!Number.isInteger(rawId)) throw new ServiceError('bad-request', 'id must be an integer')
    const table = await favoritesTable()
    await withStorageErrors('remove', () => table.delete(String(rawId)))
    return await listFavorites()
  }

  // -------------------------------------------------------------- route plumbing
  function sendJson(res, status, payload) {
    if (res.headersSent) {
      try { res.destroy() } catch { /* already gone */ }
      return
    }
    const body = JSON.stringify(payload)
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('content-length', Buffer.byteLength(body))
    res.end(body)
  }

  function sendOk(res, data) {
    sendJson(res, 200, { ok: true, data })
  }

  function sendError(res, status, code, message, retryAfterSeconds) {
    const error = Number.isFinite(retryAfterSeconds) ? { code, message, retryAfterSeconds } : { code, message }
    sendJson(res, status, { ok: false, error })
  }

  /** UTF-8 JSON request body, hard-limited to 64 KiB (drains oversized bodies so the 400 can be sent). */
  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      let overflowed = false
      req.on('data', (chunk) => {
        if (overflowed) return
        size += chunk.length
        if (size > BODY_LIMIT_BYTES) {
          overflowed = true
          chunks.length = 0
          reject(new ServiceError('bad-request', 'request body exceeds 64 KiB'))
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (overflowed) return
        try {
          const text = Buffer.concat(chunks).toString('utf8')
          if (text.trim() === '') return resolve({})
          resolve(JSON.parse(text))
        } catch {
          reject(new ServiceError('bad-request', 'request body is not valid JSON'))
        }
      })
      req.on('error', (error) => {
        reject(new ServiceError('network', `reading request body failed: ${error.message}`))
      })
    })
  }

  /** Turn any thrown value into the JSON error envelope. */
  function sendThrown(res, error) {
    if (error instanceof ServiceError) {
      sendError(res, statusForCode(error.code), error.code, error.message, error.retryAfterSeconds)
      return
    }
    sendError(res, 500, 'upstream', `internal error: ${error instanceof Error ? error.message : String(error)}`)
  }

  async function handleRoute(req, res) {
    try {
      // Break CORS preflights unconditionally, before admission.
      if (req.method === 'OPTIONS') {
        sendError(res, 405, 'bad-request', 'method not allowed')
        return
      }
      if (req.headers[ADMISSION_HEADER] !== ADMISSION_VALUE) {
        sendError(res, 403, 'forbidden', `requests must carry header ${ADMISSION_HEADER}: ${ADMISSION_VALUE}`)
        return
      }
      const url = new URL(req.url, 'http://localhost')
      const path = url.pathname.replace(/\/+$/, '')
      const query = url.searchParams

      if (path === `${ROUTE_PATH}/health`) {
        if (req.method !== 'GET') return sendError(res, 405, 'bad-request', 'method not allowed')
        return sendOk(res, { version })
      }
      if (path === `${ROUTE_PATH}/token-status`) {
        if (req.method !== 'GET') return sendError(res, 405, 'bad-request', 'method not allowed')
        return sendOk(res, await getTokenStatus())
      }
      if (path === `${ROUTE_PATH}/token`) {
        if (req.method !== 'POST') return sendError(res, 405, 'bad-request', 'method not allowed')
        const body = await readJsonBody(req)
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          throw new ServiceError('bad-request', 'request body must be a JSON object')
        }
        if (typeof body.token !== 'string') throw new ServiceError('bad-request', 'token must be a string (empty string clears it)')
        return sendOk(res, await setToken(body.token))
      }
      if (path === `${ROUTE_PATH}/search`) {
        if (req.method !== 'GET') return sendError(res, 405, 'bad-request', 'method not allowed')
        const data = await searchRepositories({
          keyword: query.get('q') ?? undefined,
          days: query.get('days'),
          minStars: query.get('minStars'),
          language: query.get('language') ?? undefined,
          page: query.get('page'),
          slice: query.get('slice'),
          slicePage: query.get('slicePage'),
          sliceAnchor: query.get('sliceAnchor'),
          sliceDepth: query.get('sliceDepth'),
          slicePart: query.get('slicePart'),
          sort: query.get('sort'),
          order: query.get('order'),
        })
        return sendOk(res, data)
      }
      if (path === `${ROUTE_PATH}/repo`) {
        if (req.method !== 'GET') return sendError(res, 405, 'bad-request', 'method not allowed')
        const full = query.get('full')
        if (full === null || full.trim() === '') throw new ServiceError('bad-request', 'query parameter full (owner/name) is required')
        return sendOk(res, await readRepositoryWithReadme(full))
      }
      if (path === `${ROUTE_PATH}/favorites`) {
        if (req.method === 'GET') return sendOk(res, { items: await listFavorites() })
        if (req.method !== 'POST') return sendError(res, 405, 'bad-request', 'method not allowed')
        const body = await readJsonBody(req)
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          throw new ServiceError('bad-request', 'request body must be a JSON object')
        }
        return sendOk(res, { items: await addFavorite(body.repo) })
      }
      if (path === `${ROUTE_PATH}/favorites/remove`) {
        if (req.method !== 'POST') return sendError(res, 405, 'bad-request', 'method not allowed')
        const body = await readJsonBody(req)
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          throw new ServiceError('bad-request', 'request body must be a JSON object')
        }
        return sendOk(res, { items: await removeFavorite(body.id) })
      }
      if (path === `${ROUTE_PATH}/translate`) {
        if (req.method !== 'POST') return sendError(res, 405, 'bad-request', 'method not allowed')
        const body = await readJsonBody(req)
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          throw new ServiceError('bad-request', 'request body must be a JSON object')
        }
        return sendOk(res, await translateText(body.text))
      }
      sendError(res, 404, 'not-found', 'unknown endpoint')
    } catch (error) {
      sendThrown(res, error)
    }
  }

  // -------------------------------------------------------------- tools
  const searchTool = defineTool({
    name: 'gh_recent_search',
    description: 'Search GitHub repositories created in the last few days. Without a keyword it discovers recently created popular repositories (created within `days` days, at least `minStars` stars, sorted by stars). With a keyword it searches only repositories matching that keyword, still restricted to the same recency and star floor. Returns up to 30 repositories per page with star counts, language, and last-push dates.',
    parameters: {
      query: { type: 'string', description: 'Optional keyword to require in the match. Omit or leave empty to discover recently created popular repositories.' },
      page: { type: 'integer', description: '1-based result page (30 repositories per page); clamped to 1..33 (GitHub search window).' },
      sort: { type: 'string', enum: SORT_KEYS, description: 'Sort key: stars (default), forks, or updated.' },
      order: { type: 'string', enum: ORDER_KEYS, description: 'Sort direction: desc (default) or asc.' },
      language: { type: 'string', description: 'Optional GitHub language filter, such as TypeScript, Go, or C++.' },
      days: { type: 'integer', enum: DAY_CHOICES, description: 'How many days back to look: 1, 7 (default), or 30.' },
      minStars: { type: 'integer', description: 'Minimum star count, an integer from 0 to 500; default 20.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      try {
        const data = await searchRepositories({
          keyword: args.query,
          days: args.days,
          minStars: args.minStars,
          language: args.language,
          page: args.page,
          sort: args.sort,
          order: args.order,
        })
        return formatSearchResult(data)
      } catch (error) {
        throw new Error(toolErrorText('gh_recent_search', error))
      }
    },
    presentCall: (args) => ({ card: 'generic', title: 'gh_recent_search', rawInput: args }),
  })

  const readTool = defineTool({
    name: 'gh_recent_read',
    description: 'Read one GitHub repository: a summary (stars, forks, language, last push, topics, description, URL) followed by its README content, with markdown truncated to 8000 characters.',
    parameters: {
      repo: { type: 'string', required: true, description: 'Repository to read, as "owner/name".' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      try {
        return formatReadResult(await readRepositoryWithReadme(args.repo))
      } catch (error) {
        throw new Error(toolErrorText('gh_recent_read', error))
      }
    },
    presentCall: (args) => ({ card: 'generic', title: 'gh_recent_read', rawInput: args }),
  })

  // -------------------------------------------------------------- commands
  /** Same service functions as the tools — one operation, two callers. */
  const searchCommand = {
    name: 'gh-recent-search',
    description: 'Search recently created GitHub repositories; empty input discovers popular new repositories',
    input: { hint: '[keyword]' },
    async handler({ rawInput }) {
      try {
        const data = await searchRepositories({ keyword: rawInput })
        return { kind: 'success', text: formatSearchResult(data) }
      } catch (error) {
        return { kind: 'error', text: commandErrorText('gh-recent-search', error) }
      }
    },
  }

  const readCommand = {
    name: 'gh-recent-read',
    description: 'Show one GitHub repository (owner/name) with its README',
    input: { hint: '<owner/name>' },
    async handler({ rawInput }) {
      try {
        const full = rawInput.trim()
        if (full === '') return { kind: 'error', text: 'usage: /gh-recent-read <owner/name>' }
        return { kind: 'success', text: formatReadResult(await readRepositoryWithReadme(full)) }
      } catch (error) {
        return { kind: 'error', text: commandErrorText('gh-recent-read', error) }
      }
    },
  }

  // -------------------------------------------------------------- registration + cleanup
  /**
   * Transactional registration: the prefix route lands first, so a duplicate
   * collision — dsh-host-webserver throws on a repeated (kind, path) because
   * route patterns are a composition-level contract, and dsh-hmr's replacement
   * can overlap the previous instance's teardown — aborts before any other
   * registration; every landed registration is released when any later step
   * throws.
   */
  const registered = []
  let cleaned = false
  /** Single-shot release, so the two binding paths below cannot double-dispose. */
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    for (let i = registered.length - 1; i >= 0; i--) {
      try { registered[i]() } catch { /* registration cleanup must not throw */ }
    }
    httpCache.clear()
    translationCache.clear()
    inflight.clear()
    if (domainOpen !== null) void domainOpen.then((domain) => domain.close()).catch(() => {})
  }
  try {
    registered.push(ctx.webServer.register({ kind: 'prefix', path: ROUTE_PATH, handler: handleRoute }))
    registered.push(ctx.tools.register(searchTool))
    registered.push(ctx.tools.register(readTool))
    registered.push(ctx.commands.register(searchCommand))
    registered.push(ctx.commands.register(readCommand))
    openDomain()
  } catch (error) {
    // Roll the partial registration back, then surface the failure: the Plugin
    // Manager reports the refused reload while the previously running
    // instance keeps what it still owns.
    cleanup()
    throw error
  }
  // Fiber lifecycle (documented in @deepseek-ai/cordis/src/fiber.ts: a
  // disposer returned by ctx.effect "runs in reverse registration order when
  // the owning fiber unloads"; pre-activation effects are unloaded when a
  // failed start is reported disposed). Bind cleanup to this plugin's fiber
  // so HMR replacement and disable both release the route even when the host
  // does not collect apply's return value.
  if (typeof ctx.effect === 'function') ctx.effect(() => cleanup)
  return cleanup
}
