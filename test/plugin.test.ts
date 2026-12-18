import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import {
  createTestContext, readManifest, runAction, runReply, runResolveUrl, runThread, runThreadList, runVote,
} from '@romtenma/siki-site-plugin-sdk/testing'
import { checkBrowserError, sitePluginErrorCode } from '@romtenma/siki-site-plugin-sdk'
import plugin, { toThreadKey } from '../src/index'

const ROOT = path.resolve(__dirname, '..')
const DOMAINS = ['suki-kira.com']
const KEY = toThreadKey('山田太郎')

const RANKING_P1 = `
<div class="ranking-box">
  <a href="/people/vote/山田太郎"><img data-src="https://suki-kira.com/img/yamada.jpg"></a>
  <span class="num">1</span>
</div>
<div class="box-rank-review">
  <a href="/people/result/HIKAKIN%20(%E3%83%92%E3%82%AB%E3%82%AD%E3%83%B3)/"><img data-src="/img/hikakin.jpg"></a>
</div>`

const RANKING_P2 = `
<div class="ranking-box">
  <a href="/people/vote/山田太郎"><img data-src="https://suki-kira.com/img/yamada.jpg"></a>
</div>
<div class="ranking-box">
  <a href="/people/vote/佐藤花子"><img src="https://suki-kira.com/img/sato.jpg"></a>
</div>`

function resultHtml(opts: { nums: number[], prc?: number, side?: '好き派' | '嫌い派' }) {
  const side = opts.side ?? '好き派'
  const comments = [...opts.nums].reverse().map(n => `
    <div class="comment-container" id="${n}">
      <div class="comment_info">
        <span itemprop="author">${n % 2 === 0 ? '匿名@好き派' : 'abc123@嫌い派'}</span>
        <meta itemprop="datePublished" content="2026-12-14T10:20:30+09:00">
      </div>
      <div class="comment_body">コメント${n}\n>>${n - 1}</div>
      <span class="bg-danger">${n}</span>
      <span class="bg-primary">${n + 1}</span>
      <button class="cBanBtn" data-token="BaBzDBM/oot/${n}">通報</button>
    </div>`).join('\n')
  return `<!doctype html><html><head><title>【人気投票】山田太郎のこと好き？嫌い？</title></head><body>
    <form class="form-inline" action="/search/"><input type="search" name="q" value=""></form>
    <h2>結果</h2>
    ${opts.prc ? `<div class="prev-page"><a href="/people/result/${KEY}/?prc=${opts.prc}">前へ</a></div>` : ''}
    ${comments}
    <div class="form-inline">
      <input type="hidden" name="id" value="98765">
      <input type="hidden" name="token" value="formtok">
      <select name="type"><option value="1"${side === '好き派' ? ' selected' : ''}>好き派</option><option value="0"${side === '嫌い派' ? ' selected' : ''}>嫌い派</option></select>
    </div>
    <script>var pid_hash = "123456"; var xdate = "2026-12-14T12:00:00";</script>
  </body></html>`
}

const RANKING_P3 = `
<section class="ranking-box">
  <div class="inner-unclosed">
    <a href="/people/vote/鈴木一郎"><img data-src="/img/suzuki.jpg"></a>
</section>
<li class="ranking-box">
  <a href="/people/vote/高橋次郎"><img data-src="/img/takahashi.jpg"></a>
</li>
<div class="ranking-box">
  <ul>
    <li><a href="/people/vote/田中三郎"><img data-src="/img/tanaka.jpg"></a></li>
    <li><a href="/people/vote/伊藤四郎"><img data-src="/img/ito.jpg"></a></li>
  </ul>
</div>`

const VOTE_REQUIRED_HTML = `<!doctype html><html><head><title>山田太郎の投票</title></head><body><h2>投票</h2></body></html>`

test('manifest validates cleanly', () => {
  const { manifest, errors } = readManifest(ROOT)
  assert.deepEqual(errors, [])
  assert.equal(manifest?.id, 'suki-kira')
  assert.deepEqual(manifest?.thread, { partial: true, window: { size: 2000, step: 1000 } })
})

test('resolveUrl and buildUrl match built-in threadkey and board conventions', async () => {
  const ctx = createTestContext({ domains: DOMAINS })

  const r1 = await runResolveUrl(plugin, `https://suki-kira.com/people/result/${KEY}/`, ctx, DOMAINS)
  assert.equal(r1.error, undefined)
  assert.deepEqual(r1.ref, { type: 'thread', host: 'suki-kira.com', board: 'trend', threadkey: KEY })
  assert.equal(plugin.buildUrl(r1.ref!), `https://suki-kira.com/people/result/${KEY}/`)

  const r2 = await runResolveUrl(plugin, 'https://suki-kira.com/people/vote/山田太郎/55', ctx, DOMAINS)
  assert.equal(r2.error, undefined)
  assert.deepEqual(r2.ref, { type: 'thread', host: 'suki-kira.com', board: 'trend', threadkey: KEY, res: 55 })

  const b1 = await runResolveUrl(plugin, 'https://suki-kira.com/', ctx, DOMAINS)
  assert.deepEqual(b1.ref, { type: 'board', host: 'suki-kira.com', board: 'trend' })
  assert.equal(plugin.buildUrl(b1.ref!), 'https://suki-kira.com/ranking/trend/')

  const b2 = await runResolveUrl(plugin, 'https://suki-kira.com/ranking/like/2/', ctx, DOMAINS)
  assert.deepEqual(b2.ref, { type: 'board', host: 'suki-kira.com', board: 'like' })

  const other = await runResolveUrl(plugin, 'https://suki-kira.com/about/', ctx, DOMAINS)
  assert.equal(other.ref, null)
})

test('getThreadList reads three ranking pages, deduplicates and preserves thumbnails', async () => {
  const ctx = createTestContext({
    domains: DOMAINS,
    routes: {
      'https://suki-kira.com/ranking/trend/': RANKING_P1,
      'https://suki-kira.com/ranking/trend/2/': RANKING_P2,
      'https://suki-kira.com/ranking/trend/3/': RANKING_P3,
    },
  })
  const res = await runThreadList(plugin, { type: 'board', host: 'suki-kira.com', board: 'trend' }, ctx)
  assert.deepEqual(res.warnings, [])
  assert.equal(res.rows.length, 7)
  assert.deepEqual(res.rows[0], {
    threadkey: KEY,
    title: '山田太郎',
    resCount: 0,
    thumbnail: 'https://suki-kira.com/img/yamada.jpg',
  })
  assert.equal(res.rows[1].title, 'HIKAKIN (ヒカキン)')
  assert.equal(res.rows[1].thumbnail, 'https://suki-kira.com/img/hikakin.jpg')
  assert.equal(res.rows[2].title, '佐藤花子')
  assert.deepEqual(res.rows.slice(3).map(r => r.title), ['鈴木一郎', '高橋次郎', '田中三郎', '伊藤四郎'])
  assert.equal(res.rows[6].thumbnail, 'https://suki-kira.com/img/ito.jpg')
})

test('getThread throws a browser error when voting is required', async () => {
  const ctx = createTestContext({
    domains: DOMAINS,
    routes: { [`https://suki-kira.com/people/result/${KEY}/`]: VOTE_REQUIRED_HTML },
  })
  const ref = { type: 'thread' as const, host: 'suki-kira.com', board: 'trend', threadkey: KEY }
  await assert.rejects(
    runThread(plugin, ref, ctx),
    err => {
      assert.equal(sitePluginErrorCode(err), 'browser')
      const checked = checkBrowserError(err, DOMAINS)
      assert.equal(checked.url, `https://suki-kira.com/people/result/${KEY}/`)
      assert.equal(checked.done, `https://suki-kira.com/people/result/${KEY}`)
      assert.equal(checked.message, '投票を行わないと閲覧できません')
      return true
    },
  )
})

test('getThread reads initial page, range pages with nxc, fills gaps, and parses votes/tokens', async () => {
  const ctx = createTestContext({
    domains: DOMAINS,
    routes: {
      [`https://suki-kira.com/people/result/${KEY}/`]: resultHtml({ nums: [4998, 5000] }),
      [`https://suki-kira.com/people/result/${KEY}/?nxc=3021`]: resultHtml({ nums: [3001, 3003], prc: 5010 }),
    },
  })
  const ref = { type: 'thread' as const, host: 'suki-kira.com', board: 'trend', threadkey: KEY }

  const init = await runThread(plugin, ref, ctx)
  assert.deepEqual(init.warnings, [])
  assert.equal(init.page.title, '山田太郎')
  assert.equal(init.page.total, 5000)
  assert.deepEqual(init.page.posts.map(p => [p.num, !!p.deleted]), [[4998, false], [4999, true], [5000, false]])
  assert.equal(init.page.posts[0].postId, 'BaBzDBM/oot/4998')
  assert.deepEqual(init.page.posts[0].votes, { up: 4998, down: 4999 })
  assert.match(init.page.posts[0].name, /--color-siki-accent1/)
  assert.equal(init.page.posts[0].dateText, '2026/12/14 10:20:30')
  assert.equal(init.page.posts[0].body, 'コメント4998<br>&gt;&gt;4997')

  const ranged = await runThread(plugin, ref, ctx, { knownCount: 5000, first: 3001, range: { from: 3001, to: 3020 } })
  assert.equal(ranged.page.total, 5010)
  assert.deepEqual(ranged.page.posts.map(p => p.num), [3001, 3002, 3003])
  assert.equal(ranged.page.posts[0].id, 'abc123')
  assert.match(ranged.page.posts[0].name, /--color-siki-accent3/)
  assert.equal(ranged.page.posts[1].deleted, true)
})

test('reply, vote and report send the expected requests using stored page metadata', async () => {
  const ctx = createTestContext({
    domains: DOMAINS,
    routes: {
      [`https://suki-kira.com/people/result/${KEY}/`]: resultHtml({ nums: [10], side: '嫌い派' }),
      'POST https://suki-kira.com/people/comment/98765': {
        status: 200,
        url: `https://suki-kira.com/people/result/${KEY}/#comment`,
        text: '<h2>結果</h2>',
      },
      'POST https://api.suki-kira.com/comment/vote?xdate=2026-12-14T12%3A00%3A00&evl=like': '1',
      'POST https://suki-kira.com/people/vote/ban_comment/?xdate=2026-12-14T12%3A00%3A00': 'ok',
    },
  })
  const ref = { type: 'thread' as const, host: 'suki-kira.com', board: 'trend', threadkey: KEY }
  await runThread(plugin, ref, ctx)

  const posted = await runReply(plugin, ref, ctx, { name: '名無し', message: 'テスト本文' }, DOMAINS)
  assert.deepEqual(posted.warnings, [])
  assert.deepEqual(posted.result, { status: 'posted' })
  assert.equal(ctx.sends[0].url, 'https://suki-kira.com/people/comment/98765')
  assert.deepEqual(ctx.sends[0].init.body, {
    id: '98765', token: 'formtok', type: '0', name: '名無し', body: 'テスト本文',
  })

  const voted = await runVote(plugin, { ...ref, res: 10, postId: 'BaBzDBM/oot/10' }, 'up', ctx, 5)
  assert.deepEqual(voted, { count: 6, warnings: [] })
  assert.deepEqual(ctx.sends[1].init.body, { pid: '123456', token: 'BaBzDBM/oot/10' })

  const reported = await runAction(plugin, 'report', { ...ref, res: 10, postId: 'BaBzDBM/oot/10' }, ctx)
  assert.deepEqual(reported, { message: '通報しました。', reload: false, warnings: [] })
  assert.deepEqual(ctx.sends[2].init.body, { pid: '123456', token: 'BaBzDBM/oot/10' })
})
