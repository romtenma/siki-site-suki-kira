// Siki site plugin for 好き嫌い.com (suki-kira.com).
//
//   https://suki-kira.com/                               → board trend
//   https://suki-kira.com/ranking/<trend|like|dislike|people>/ → board <kind>
//   https://suki-kira.com/people/result/<name>/[<num>]   → thread <name> (board trend)
//   https://suki-kira.com/people/vote/<name>             → thread <name> (board trend)
//
// Thread keys keep the built-in interpreter's encodeURIComponent(name) form under board
// "trend", so logs saved by the built-in interpreter continue directly. Comments are read
// in 20-post pages (?nxc=N) using partial loading and a sliding window (size 2000, step
// 1000). Unvoted threads throw ctx.errors.browser so the user can vote in Siki's browser
// and automatically reload once redirected to /people/result/<name>.

import type {
  ActionResult, BoardInfo, BoardRef, FetchResult, Post, PostContext, PostDraft, PostResult, SiteContext, SitePlugin,
  SiteRef, ThreadFetchOptions, ThreadPage, ThreadRef, ThreadRow, VoteKind, VoteResult,
} from '@romtenma/siki-site-plugin-sdk'

export const HOST = 'suki-kira.com'
const ORIGIN = `https://${HOST}`
const API_ORIGIN = 'https://api.suki-kira.com'
export const DEFAULT_BOARD = 'trend'
export const PAGE_SIZE = 20
const BOARD_PAGES = 3
const NONAME = '匿名@'
const META_STORE_KEY = 'thread_meta'
const META_MAX_ENTRIES = 50

export const BOARDS: Record<string, string> = {
  trend: '好き嫌い.com',
  like: '好き嫌い.com（好き）',
  dislike: '好き嫌い.com（嫌い）',
  people: '好き嫌い.com（人物）',
}

export type StoredThreadMeta = {
  formAttr: Record<string, string>
  pidHash?: string
  xdate?: string
  skType?: '0' | '1'
  updatedAt: number
}

/** Encodes a person slug the same way the built-in interpreter did, escaping `*` for filenames. */
export function toThreadKey(raw: string): string {
  const trimmed = raw.trim()
  let decoded = trimmed
  try { decoded = decodeURIComponent(trimmed) } catch { /* keep as-is */ }
  return encodeURIComponent(decoded).replace(/\*/g, '%2A')
}

export function decodeThreadName(threadkey: string): string {
  try { return decodeURIComponent(threadkey) } catch { return threadkey }
}

export const resultUrl = (threadkey: string) => `${ORIGIN}/people/result/${threadkey}/`
export const resultDonePrefix = (threadkey: string) => `${ORIGIN}/people/result/${threadkey}`
export const boardUrl = (board: string, page = 1) => page > 1 ? `${ORIGIN}/ranking/${board}/${page}/` : `${ORIGIN}/ranking/${board}/`

const decodeEntities = (s: string) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&')

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const stripTags = (html: string) => decodeEntities(html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, ''))

/** End index after the closing tag of a nested element starting at `start`. */
export function elementEnd(html: string, start: number, tag: string): number {
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi')
  re.lastIndex = start
  let depth = 0
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[1] ? -1 : 1
    if (depth === 0) return re.lastIndex
  }
  return html.length
}

function readAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i')
  const m = tag.match(re)
  const raw = m?.[1] ?? m?.[2] ?? m?.[3]
  return raw !== undefined ? decodeEntities(raw) : undefined
}

function innerByRegex(html: string, open: RegExp, tag: string): string | undefined {
  const m = open.exec(html)
  if (!m) return
  const end = elementEnd(html, m.index, tag)
  return html.slice(m.index + m[0].length, end).replace(new RegExp(`</${tag}>\\s*$`, 'i'), '')
}

function hasResultHeading(html: string): boolean {
  return /<h2\b[^>]*>\s*結果\s*<\/h2>/i.test(html)
}

function collectInputs(fragment: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const m of fragment.matchAll(/<input\b[^>]*>/gi)) {
    const name = readAttr(m[0], 'name')
    if (!name) continue
    const type = (readAttr(m[0], 'type') ?? '').toLowerCase()
    if (type === 'submit' || type === 'button' || type === 'reset') continue
    if ((type === 'radio' || type === 'checkbox') && !/\bchecked\b/i.test(m[0])) continue
    const val = readAttr(m[0], 'value')
    if (val !== undefined) attrs[name] = val
  }
  return attrs
}

/** Extracts hidden/default inputs, pid_hash, xdate, and vote side (好き派=1 / 嫌い派=0) from a result page. */
export function parseThreadMeta(html: string): Omit<StoredThreadMeta, 'updatedAt'> {
  const pidHash = html.match(/var\s+pid_hash\s*=\s*"(\d+)"/)?.[1]
  const xdate = html.match(/var\s+xdate\s*=\s*"([^"]*)"/)?.[1]
  let formAttr: Record<string, string> = {}
  let commentFormHtml = ''

  // Check every `.form-inline` element (any tag, since a navbar search form may come first).
  const inlineMatches = [...html.matchAll(/<([a-z][a-z0-9]*)\b[^>]*\bclass\s*=\s*["'][^"']*\bform-inline\b[^"']*["'][^>]*>/gi)]
  const mergedInline: Record<string, string> = {}
  for (let i = 0; i < inlineMatches.length; i++) {
    const start = inlineMatches[i].index!
    const tag = inlineMatches[i][1]
    const nextStart = inlineMatches[i + 1]?.index ?? html.length
    const end = Math.min(elementEnd(html, start, tag), nextStart)
    const block = html.slice(start, end)
    const inputs = collectInputs(block)
    Object.assign(mergedInline, inputs)
    if (inputs.id || /\/people\/comment\//i.test(block)) {
      formAttr = inputs
      commentFormHtml = block
    }
  }

  // Fallback: look for any <form> posting to /people/comment/ or containing the comment inputs.
  if (!formAttr.id) {
    for (const m of html.matchAll(/<form\b[^>]*>/gi)) {
      const start = m.index!
      const block = html.slice(start, elementEnd(html, start, 'form'))
      const action = readAttr(m[0], 'action') ?? ''
      const inputs = collectInputs(block)
      const actionId = action.match(/\/people\/comment\/([^/?#]+)/i)?.[1]
      if (actionId && !inputs.id) inputs.id = actionId
      if (actionId || (inputs.id && (/<textarea\b/i.test(block) || /\bname\s*=\s*["']body["']/i.test(block)))) {
        formAttr = inputs
        commentFormHtml = block
        break
      }
    }
  }

  if (!formAttr.id && Object.keys(mergedInline).length) {
    formAttr = mergedInline
  }

  let skType: '0' | '1' | undefined
  if (formAttr.type === '0' || formAttr.type === '1') {
    skType = formAttr.type
  } else {
    const selected = (commentFormHtml || html).match(/<option\b[^>]*\bselected\b[^>]*>([\s\S]*?)<\/option>/i)
    if (selected) {
      const optVal = readAttr(selected[0], 'value')
      const optText = stripTags(selected[1]).trim()
      if (optVal === '0' || optText.includes('嫌い派')) skType = '0'
      else if (optVal === '1' || optText.includes('好き派')) skType = '1'
    }
    if (!skType) {
      if (/(?:あなたは)?嫌い派(?:に投票|です)/.test(html)) skType = '0'
      else if (/(?:あなたは)?好き派(?:に投票|です)/.test(html)) skType = '1'
    }
  }

  return { formAttr, pidHash, xdate, skType }
}

function extractThumb(fragment: string): string | undefined {
  const imgTag = fragment.match(/<img\b[^>]*>/i)?.[0]
  const rawThumb = imgTag ? (readAttr(imgTag, 'data-src') ?? readAttr(imgTag, 'src')) : undefined
  if (!rawThumb) return
  try {
    const u = new URL(rawThumb, ORIGIN)
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href
  } catch { /* ignore invalid image URL */ }
}

function slugFromPeopleHref(href: string): string | undefined {
  const m = href.match(/\/people\/(?:vote|result)\/([^/?#]+)/i)
  if (m?.[1]) return m[1]
  return href.replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/^.*\//, '') || undefined
}

export function parseRankingPage(html: string): ThreadRow[] {
  const rows: ThreadRow[] = []
  const byKey = new Map<string, ThreadRow>()
  const addRow = (slug: string, thumbnail?: string) => {
    const threadkey = toThreadKey(slug)
    const existing = byKey.get(threadkey)
    if (existing) {
      if (!existing.thumbnail && thumbnail) existing.thumbnail = thumbnail
      return
    }
    const row: ThreadRow = { threadkey, title: decodeThreadName(slug), resCount: 0, ...(thumbnail ? { thumbnail } : {}) }
    byKey.set(threadkey, row)
    rows.push(row)
  }

  const boxRe = /<([a-z][a-z0-9]*)\b[^>]*\bclass\s*=\s*["'][^"']*\b(?:ranking-box|box-rank-review)\b[^"']*["'][^>]*>/gi
  const matches = [...html.matchAll(boxRe)]
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index!
    const tag = matches[i][1]
    const nextStart = matches[i + 1]?.index ?? html.length
    const end = Math.min(elementEnd(html, start, tag), nextStart)
    const box = html.slice(start, end)

    const peopleLinks = [...box.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']*\/people\/(?:vote|result)\/[^"']*)["'][^>]*>/gi)]
    if (!peopleLinks.length) {
      const aTag = box.match(/<a\b[^>]*>/i)?.[0]
      const href = aTag ? readAttr(aTag, 'href') : undefined
      const slug = href ? slugFromPeopleHref(href) : undefined
      if (slug) addRow(slug, extractThumb(box))
      continue
    }

    const distinctKeys = new Set(peopleLinks.map(l => toThreadKey(slugFromPeopleHref(decodeEntities(l[1])) ?? '')))
    if (distinctKeys.size <= 1) {
      const slug = slugFromPeopleHref(decodeEntities(peopleLinks[0][1]))
      if (slug) addRow(slug, extractThumb(box))
      continue
    }

    // Container box holding multiple people links (e.g. a list inside one .ranking-box).
    for (let j = 0; j < peopleLinks.length; j++) {
      const link = peopleLinks[j]
      const slug = slugFromPeopleHref(decodeEntities(link[1]))
      if (!slug) continue
      const linkStart = link.index!
      const prevEnd = j > 0 ? peopleLinks[j - 1].index! + peopleLinks[j - 1][0].length : 0
      const nextLinkStart = peopleLinks[j + 1]?.index ?? box.length
      const aEnd = Math.min(elementEnd(box, linkStart, 'a'), nextLinkStart)
      const thumb = extractThumb(box.slice(linkStart, aEnd)) ?? extractThumb(box.slice(prevEnd, nextLinkStart))
      addRow(slug, thumb)
    }
  }
  return rows
}

/** Parses comments from a result page, returning ascending posts with gaps filled as deleted. */
export function parseResultPage(html: string, threadkey: string): {
  title: string
  posts: Post[]
  latestNum: number
} {
  const titleMatch = html.match(/<title>\s*【人気投票】([\s\S]*?)のこと好き[\s\S]*?<\/title>/i)
  const title = titleMatch ? decodeEntities(titleMatch[1]).trim() : decodeThreadName(threadkey)

  let latestNum = 0
  const topContainer = html.match(/<div\b[^>]*class\s*=\s*["'][^"']*\bcomment-container\b[^"']*["'][^>]*\bid\s*=\s*["'](\d+)["']/i)
    ?? html.match(/<div\b[^>]*\bid\s*=\s*["'](\d+)["'][^>]*class\s*=\s*["'][^"']*\bcomment-container\b[^"']*["']/i)
  if (topContainer) latestNum = Math.max(latestNum, parseInt(topContainer[1], 10) || 0)
  const prc = html.match(/prev-page["'][^>]*>\s*<a\b[^>]*href=["'][^"']*prc=(\d+)/i)
  if (prc) latestNum = Math.max(latestNum, parseInt(prc[1], 10) || 0)

  const parsed: Post[] = []
  const divMatches = [...html.matchAll(/<div\b[^>]*\bid\s*=\s*["'](\d+)["'][^>]*>/gi)]
  for (let i = 0; i < divMatches.length; i++) {
    const m = divMatches[i]
    const num = parseInt(m[1], 10)
    if (!Number.isInteger(num) || num < 1) continue
    const start = m.index!
    const nextStart = divMatches[i + 1]?.index ?? html.length
    const end = Math.min(elementEnd(html, start, 'div'), nextStart)
    const block = html.slice(start, end)
    const bodyInner = innerByRegex(block, /<div\b[^>]*class\s*=\s*["'][^"']*\bcomment_body\b[^"']*["'][^>]*>/i, 'div')
      ?? innerByRegex(block, /<p\b[^>]*class\s*=\s*["'][^"']*\bcomment_body\b[^"']*["'][^>]*>/i, 'p')
    if (bodyInner === undefined) continue
    const rawBody = stripTags(bodyInner.replace(/<br\s*\/?>/gi, '\n')).replace(/\r\n?/g, '\n')
    if (!rawBody.trim()) continue

    const authorMatch = block.match(/<([a-z0-9]+)\b[^>]*itemprop\s*=\s*["']author["'][^>]*>/i)
    let authorName = ''
    if (authorMatch) {
      const aStart = authorMatch.index!
      const aEnd = elementEnd(block, aStart, authorMatch[1])
      authorName = stripTags(block.slice(aStart, aEnd)).trim()
    }
    let id: string | undefined
    if (authorName && !authorName.startsWith('匿名@')) {
      id = authorName.replace(/@.*?$/, '')
    }
    const accent = authorName.endsWith('@好き派') ? 'var(--color-siki-accent1)' : 'var(--color-siki-accent3)'
    const name = authorName ? `<span style="color:${accent};">${escapeHtml(authorName)}</span>` : ''

    const dateTag = block.match(/<[a-z0-9]+\b[^>]*itemprop\s*=\s*["']datePublished["'][^>]*>/i)?.[0]
    const rawDate = dateTag ? readAttr(dateTag, 'content') : undefined
    const dateText = rawDate ? rawDate.replace(/\+.*/, '').replace(/-/g, '/').replace(/T/, ' ') : undefined

    const upInner = innerByRegex(block, /<span\b[^>]*class\s*=\s*["'][^"']*\bbg-danger\b[^"']*["'][^>]*>/i, 'span')
    const downInner = innerByRegex(block, /<span\b[^>]*class\s*=\s*["'][^"']*\bbg-primary\b[^"']*["'][^>]*>/i, 'span')
    const up = parseInt(upInner ? stripTags(upInner) : '', 10) || 0
    const down = parseInt(downInner ? stripTags(downInner) : '', 10) || 0

    const banTag = block.match(/<[a-z0-9]+\b[^>]*class\s*=\s*["'][^"']*\bcBanBtn\b[^"']*["'][^>]*>/i)?.[0]
    const token = banTag ? readAttr(banTag, 'data-token')?.trim() : undefined

    const body = escapeHtml(rawBody).replace(/\n/g, '<br>')
    latestNum = Math.max(latestNum, num)
    parsed.push({
      num,
      name,
      ...(dateText ? { dateText } : {}),
      ...(id ? { id } : {}),
      body,
      votes: { up, down },
      ...(token ? { postId: token } : {}),
    })
  }

  // Sort ascending and fill missing numbers inside the page range as deleted (as built-in did).
  parsed.sort((a, b) => a.num - b.num)
  const deduped: Post[] = []
  for (const p of parsed) {
    if (!deduped.length || deduped[deduped.length - 1].num !== p.num) deduped.push(p)
  }
  const posts: Post[] = []
  if (deduped.length) {
    const startNum = deduped[0].num > 1 && deduped[0].num < 5 ? 1 : deduped[0].num
    let expected = startNum
    for (const p of deduped) {
      while (expected < p.num) {
        posts.push({ num: expected, name: '', body: 'deleted', deleted: true })
        expected++
      }
      posts.push(p)
      expected = p.num + 1
    }
  }

  return { title, posts, latestNum }
}

async function loadMeta(ctx: SiteContext, threadkey: string): Promise<StoredThreadMeta | undefined> {
  const all = await ctx.store.get<Record<string, StoredThreadMeta>>(META_STORE_KEY)
  return all?.[threadkey]
}

async function saveMeta(ctx: SiteContext, threadkey: string, meta: Omit<StoredThreadMeta, 'updatedAt'>): Promise<StoredThreadMeta> {
  const prev = (await ctx.store.get<Record<string, StoredThreadMeta>>(META_STORE_KEY)) ?? {}
  const existing = prev[threadkey]
  const merged: StoredThreadMeta = {
    formAttr: Object.keys(meta.formAttr).length ? meta.formAttr : (existing?.formAttr ?? {}),
    pidHash: meta.pidHash ?? existing?.pidHash,
    xdate: meta.xdate ?? existing?.xdate,
    skType: meta.skType ?? existing?.skType,
    updatedAt: Date.now(),
  }
  prev[threadkey] = merged
  const keys = Object.keys(prev)
  if (keys.length > META_MAX_ENTRIES) {
    keys.sort((a, b) => (prev[a]?.updatedAt ?? 0) - (prev[b]?.updatedAt ?? 0))
    for (const oldKey of keys.slice(0, keys.length - META_MAX_ENTRIES)) delete prev[oldKey]
  }
  await ctx.store.set(META_STORE_KEY, prev)
  return merged
}

async function refreshMeta(ref: ThreadRef, ctx: SiteContext): Promise<{ meta?: StoredThreadMeta, needsVote?: boolean }> {
  const res = await ctx.fetch(resultUrl(ref.threadkey))
  if (res.status === 404) throw ctx.errors.notFound()
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`)
  if (!hasResultHeading(res.text)) return { needsVote: true }
  const meta = await saveMeta(ctx, ref.threadkey, parseThreadMeta(res.text))
  return { meta }
}

function checkResultPageResponse(res: FetchResult, ref: ThreadRef, ctx: SiteContext): void {
  if (res.status === 404) throw ctx.errors.notFound()
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`)
  if (!hasResultHeading(res.text)) {
    throw ctx.errors.browser(resultUrl(ref.threadkey), {
      done: resultDonePrefix(ref.threadkey),
      message: '投票を行わないと閲覧できません',
    })
  }
}

const plugin: SitePlugin = {
  resolveUrl(url: URL): SiteRef | null {
    const host = url.hostname.toLowerCase()
    if (host !== HOST && host !== `www.${HOST}`) return null
    const p = url.pathname

    const threadMatch = p.match(/^\/people\/(?:result|vote)\/([^/]+)(?:\/(\d+))?\/?$/)
    if (threadMatch) {
      const threadkey = toThreadKey(threadMatch[1])
      const resNum = threadMatch[2] ? parseInt(threadMatch[2], 10) : undefined
      return {
        type: 'thread',
        host: HOST,
        board: DEFAULT_BOARD,
        threadkey,
        ...(resNum && resNum >= 1 ? { res: resNum } : {}),
      }
    }

    const rankMatch = p.match(/^\/ranking\/(like|dislike|trend|people)(?:\/\d+)?\/?$/)
    if (rankMatch) {
      return { type: 'board', host: HOST, board: rankMatch[1] }
    }

    if (p === '/' || p === '') {
      return { type: 'board', host: HOST, board: DEFAULT_BOARD }
    }

    return null
  },

  buildUrl(ref: SiteRef): string {
    if (ref.type === 'board') return boardUrl(ref.board)
    return resultUrl(ref.threadkey)
  },

  async getBoardInfo(ref: BoardRef): Promise<BoardInfo> {
    return {
      title: BOARDS[ref.board] ?? BOARDS[DEFAULT_BOARD],
      noname: NONAME,
    }
  },

  async getThreadList(ref: BoardRef, ctx: SiteContext): Promise<ThreadRow[]> {
    const board = BOARDS[ref.board] ? ref.board : DEFAULT_BOARD
    const pages = await Promise.all(
      Array.from({ length: BOARD_PAGES }, (_, i) => ctx.fetch(boardUrl(board, i + 1))),
    )
    if (pages[0].status === 404) throw ctx.errors.notFound()
    if (pages[0].status >= 400) throw new Error(`HTTP ${pages[0].status}`)

    const seen = new Set<string>()
    const rows: ThreadRow[] = []
    for (const res of pages) {
      if (res.status >= 400) continue
      for (const row of parseRankingPage(res.text)) {
        if (seen.has(row.threadkey)) continue
        seen.add(row.threadkey)
        rows.push(row)
      }
    }
    return rows
  },

  async getThread(ref: ThreadRef, opts: ThreadFetchOptions, ctx: SiteContext): Promise<ThreadPage> {
    const base = resultUrl(ref.threadkey)
    let url = base
    if (opts.range) {
      // `?nxc=N` returns comments numbered N − 20 through N − 1.
      const page = Math.floor((Math.max(1, opts.range.from) - 1) / PAGE_SIZE) + 1
      url = `${base}?nxc=${page * PAGE_SIZE + 1}`
    }
    const res = await ctx.fetch(url)
    checkResultPageResponse(res, ref, ctx)

    const { title, posts, latestNum } = parseResultPage(res.text, ref.threadkey)
    await saveMeta(ctx, ref.threadkey, parseThreadMeta(res.text))
    const total = Math.max(latestNum, opts.knownCount)
    return {
      title,
      posts,
      ...(total > 0 ? { total } : {}),
    }
  },

  post: {
    async reply(ref: ThreadRef, draft: PostDraft, ctx: PostContext): Promise<PostResult> {
      let meta = await loadMeta(ctx, ref.threadkey)
      if (!meta?.formAttr?.id) {
        const refreshed = await refreshMeta(ref, ctx)
        if (refreshed.needsVote) {
          return { status: 'browser', url: resultUrl(ref.threadkey), done: resultDonePrefix(ref.threadkey) }
        }
        meta = refreshed.meta
      }
      if (!meta?.formAttr?.id) {
        const res = await ctx.fetch(resultUrl(ref.threadkey))
        const actions = [...res.text.matchAll(/<form\b[^>]*>/gi)].map(m => ({
          action: readAttr(m[0], 'action'),
          className: readAttr(m[0], 'class'),
        }))
        ctx.log.warn('comment form id not found', { status: res.status, url: res.url, forms: actions, formAttrKeys: Object.keys(meta?.formAttr ?? {}) })
        return { status: 'error', message: '書き込みフォームが見つかりませんでした' }
      }
      const body: Record<string, string> = {
        ...meta.formAttr,
        type: meta.skType ?? '1',
        name: draft.name,
        body: draft.message,
      }
      const res = await ctx.send(`${ORIGIN}/people/comment/${meta.formAttr.id}`, {
        method: 'POST',
        headers: { referer: resultUrl(ref.threadkey) },
        body,
      })
      if (res.status >= 400) {
        return { status: 'error', message: `書き込みに失敗しました (HTTP ${res.status})` }
      }
      const alertInner = innerByRegex(res.text, /<div\b[^>]*class\s*=\s*["'][^"']*\balert-danger\b[^"']*["'][^>]*>/i, 'div')
      if (alertInner) {
        const msg = stripTags(alertInner).trim()
        if (msg) return { status: 'error', message: msg }
      }
      if (/^https:\/\/suki-kira\.com\/people\/result\/.*#comment/i.test(res.url)
        || (/^https:\/\/suki-kira\.com\/people\/result\//i.test(res.url) && hasResultHeading(res.text))) {
        return { status: 'posted' }
      }
      ctx.log.warn('reply result could not be confirmed', { status: res.status, url: res.url })
      return { status: 'error', message: '書き込みの結果を確かめられませんでした' }
    },

    async vote(ref: ThreadRef, kind: VoteKind, ctx: PostContext): Promise<VoteResult> {
      if (!ref.postId) throw new Error('このコメントの評価トークンが見つかりません')
      let meta = await loadMeta(ctx, ref.threadkey)
      if (!meta?.pidHash || !meta?.xdate) {
        const refreshed = await refreshMeta(ref, ctx)
        if (refreshed.needsVote) throw new Error('投票を行わないと評価できません')
        meta = refreshed.meta
      }
      if (!meta?.pidHash || !meta?.xdate) throw new Error('評価に必要な情報を取得できませんでした')
      const evl = kind === 'up' ? 'like' : 'dislike'
      const res = await ctx.send(`${API_ORIGIN}/comment/vote?xdate=${encodeURIComponent(meta.xdate)}&evl=${evl}`, {
        method: 'POST',
        headers: { referer: resultUrl(ref.threadkey) },
        body: { pid: meta.pidHash, token: ref.postId },
      })
      if (res.status >= 400 || !res.text.trim()) {
        throw new Error(`評価に失敗しました (HTTP ${res.status})`)
      }
      return {}
    },

    async runAction(action: string, ref: ThreadRef, ctx: PostContext): Promise<ActionResult> {
      if (action !== 'report') throw new Error(`未対応の操作です: ${action}`)
      if (!ref.postId) throw new Error('このコメントの通報トークンが見つかりません')
      let meta = await loadMeta(ctx, ref.threadkey)
      if (!meta?.pidHash || !meta?.xdate) {
        const refreshed = await refreshMeta(ref, ctx)
        if (refreshed.needsVote) throw new Error('投票を行わないと通報できません')
        meta = refreshed.meta
      }
      if (!meta?.pidHash || !meta?.xdate) throw new Error('通報に必要な情報を取得できませんでした')
      const res = await ctx.send(`${ORIGIN}/people/vote/ban_comment/?xdate=${encodeURIComponent(meta.xdate)}`, {
        method: 'POST',
        headers: { referer: resultUrl(ref.threadkey) },
        body: { pid: meta.pidHash, token: ref.postId },
      })
      if (res.status >= 400) {
        throw new Error(`通報に失敗しました (HTTP ${res.status})`)
      }
      return { message: '通報しました。' }
    },
  },
}

export default plugin
