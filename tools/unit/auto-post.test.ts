// Auto-post rules, with a fake site and a fake Facebook: nothing here opens a window or makes a request.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gridQueue, intoHours as intoHoursUi, nextCardDay, yearBefore } from '../../src/autopost/autoPost'

const require = createRequire(import.meta.url)
const { createAutoPost, dhakaDay, intoHours } = require('../../electron/auto-post.cjs')
const { readFuelLine, fuelHold, readCoverage, cardDays, createSiteCard, checkPng, postPhoto, pagePhotos } = require('../../electron/site-card.cjs')

const H = 3600_000
const NOON = Date.parse('2026-12-20T06:00:00Z') // 20 Dec, 12:00 in Dhaka
const cookies = [{ name: 'sb-x-auth-token', value: 'v' }]
let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopost-')) })
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

type Shot = { kind: string; day: string }
function desk(over: Record<string, unknown> = {}) {
  const w = {
    t: NOON, sent: [] as string[], told: [] as string[], asked: [] as string[],
    ready: (s: Shot): unknown => ({ ok: true, day: s.day, name: `${s.kind}-${s.day}.png`, bytes: Buffer.from('x'), key: s.kind === 'fuel' ? '18 Dec 2026|EMRD · December rate' : null }),
    answer: (): unknown => ({ ok: true, postId: 'p1' }),
  }
  const make = () => createAutoPost({
    file: path.join(dir, 'auto-post.json'), now: () => w.t, page: () => ({ name: 'Test Page' }),
    capture: async (s: Shot) => { w.asked.push(`${s.kind} ${s.day}`); return w.ready(s) },
    post: async (p: { name: string }) => { w.sent.push(p.name); return w.answer() },
    notify: (s: string) => w.told.push(s), ...over,
  })
  return { w, make, ap: make() }
}

describe('auto-post: grid comparison', () => {
  it('does nothing until it is switched on', async () => {
    const { w, ap } = desk()
    expect(ap.due()).toBe(false)
    await ap.run(cookies)
    expect(w.asked).toEqual([])
    expect(ap.status().grid.next).toBe('2026-12-09')
  })

  it('starts with 9 December and posts one day every 12 hours, in order', async () => {
    const { w, ap } = desk()
    ap.setOn('grid', true)
    for (let h = 0; h <= 36; h++) { if (ap.due()) await ap.run(cookies); w.t += H }
    expect(w.sent).toEqual(['grid-2026-12-09.png', 'grid-2026-12-10.png', 'grid-2026-12-11.png', 'grid-2026-12-12.png'])
  })

  it('waits on an incomplete day instead of jumping over it, and tells the editor once', async () => {
    const { w, ap } = desk()
    w.ready = () => ({ ok: false, why: 'not-ready', detail: 'The 9 Dec 2026 comparison is not complete on the site yet.' })
    ap.setOn('grid', true)
    for (let h = 0; h < 10; h++) { if (ap.due()) await ap.run(cookies); w.t += H }
    expect(w.sent).toEqual([])
    expect(new Set(w.asked)).toEqual(new Set(['grid 2026-12-09']))
    expect(w.told).toHaveLength(1)
    expect(ap.status().grid.note.level).toBe('act')
    ap.skip('2026-12-09')
    expect(ap.status().grid.next).toBe('2026-12-10')
    ap.skip('2026-12-09') // a second click on the old button must not skip the next day too
    expect(ap.status().grid.next).toBe('2026-12-10')
  })

  it('never asks for a day that has not ended in Dhaka', async () => {
    const { w, ap } = desk()
    ap.setOn('grid', true)
    for (let h = 0; h < 24 * 20; h++) {
      if (ap.due()) await ap.run(cookies)
      const last = w.asked.at(-1)?.slice(5)
      if (last) expect(last < dhakaDay(w.t)).toBe(true)
      w.t += H
    }
    expect(w.sent).toHaveLength(new Set(w.sent).size)
    expect(w.sent.at(-1)).toBe('grid-2027-01-08.png')
  })

  it('refuses a card for another day', async () => {
    const { w, ap } = desk()
    w.ready = () => ({ ok: true, day: '2026-12-18', name: 'x.png', bytes: Buffer.from('x') })
    ap.setOn('grid', true)
    await ap.run(cookies)
    expect(w.sent).toEqual([])
  })

  it('tries again after a clear refusal from Facebook, without moving on', async () => {
    const { w, ap } = desk()
    w.answer = () => ({ ok: false, sent: 'no', error: 'limit' })
    ap.setOn('grid', true)
    await ap.run(cookies)
    expect(ap.due()).toBe(false)
    expect(ap.status().grid.next).toBe('2026-12-09')
    w.t += H
    w.answer = () => ({ ok: true, postId: 'p' })
    expect(ap.due()).toBe(true)
    await ap.run(cookies)
    expect(ap.status().grid.next).toBe('2026-12-10')
  })

  it('never sends again by itself when the answer was lost', async () => {
    const { w, ap, make } = desk()
    w.answer = () => { throw new Error('timeout') }
    ap.setOn('grid', true)
    await ap.run(cookies)
    expect(ap.status().grid.unsureDay).toBe('2026-12-09')
    w.t += 48 * H
    expect(ap.due()).toBe(false)
    const again = make() // and after a restart
    expect(again.due()).toBe(false)
    again.resolve('grid', true)
    expect(again.status().grid.next).toBe('2026-12-10')
    expect(w.sent).toHaveLength(1)
  })

  it('treats an app closed in the middle of a post as a lost answer', async () => {
    const { w, ap, make } = desk()
    let seen: string | null = null
    w.answer = () => { seen = make().status().grid.unsureDay; return { ok: true, postId: 'p' } }
    ap.setOn('grid', true)
    await ap.run(cookies)
    expect(seen).toBe('2026-12-09')
  })

  it('remembers what went out after a restart', async () => {
    const { w, ap, make } = desk()
    ap.setOn('grid', true)
    await ap.run(cookies)
    const b = make()
    expect(b.due()).toBe(false)
    expect(b.status().grid).toMatchObject({ on: true, next: '2026-12-10', last: { day: '2026-12-09', at: NOON } })
    expect(w.sent).toHaveLength(1)
  })

  it('switches itself off when the record is damaged', async () => {
    const { ap, make } = desk()
    ap.setOn('grid', true)
    await ap.run(cookies)
    fs.writeFileSync(path.join(dir, 'auto-post.json'), '{"v":1,"grid":')
    const b = make()
    expect(b.status()).toMatchObject({ damaged: true, grid: { on: false } })
    expect(b.due()).toBe(false)
  })

  it('sends nothing when the record cannot be written', async () => {
    const { w, ap } = desk()
    ap.setOn('grid', true)
    fs.mkdirSync(path.join(dir, `auto-post.json.${process.pid}.tmp`))
    await ap.run(cookies)
    expect(w.sent).toEqual([])
  })

  it('does not post when switched off while the card was being made', async () => {
    const { w, ap } = desk()
    const ready = w.ready
    w.ready = (s) => { ap.setOn('grid', false); return ready(s) }
    ap.setOn('grid', true)
    await ap.run(cookies)
    expect(w.sent).toEqual([])
  })

  it('a preview posts nothing and changes nothing', async () => {
    const { w, ap } = desk()
    const r = await ap.preview('grid', cookies)
    expect(r).toMatchObject({ ok: true, day: '2026-12-09' })
    expect(w.sent).toEqual([])
    expect(ap.status().grid).toMatchObject({ on: false, next: '2026-12-09', last: null })
  })

  it('asks for a sign-in instead of failing silently', async () => {
    const { w, ap } = desk()
    ap.setOn('grid', true)
    await ap.run([])
    expect(w.asked).toEqual([])
    expect(ap.status().grid.note.code).toBe('signed-out')
  })
})

describe('auto-post: fuel prices', () => {
  it("posts today's card once per settlement", async () => {
    const { w, ap } = desk()
    ap.setOn('fuel', true)
    for (let h = 0; h < 48; h++) { if (ap.due()) await ap.run(cookies); w.t += H }
    expect(w.sent).toEqual(['fuel-2026-12-20.png'])
    w.ready = (s) => ({ ok: true, day: s.day, name: `fuel-${s.day}.png`, bytes: Buffer.from('x'), key: '21 Dec 2026|EMRD · December rate' })
    if (ap.due()) await ap.run(cookies)
    expect(w.sent).toEqual(['fuel-2026-12-20.png', 'fuel-2026-12-22.png'])
  })

  it('reads the page line and holds a card that is not finished', () => {
    const ok = 'Today · pump: EMRD · December rate · world: settlement of 18 Dec 2026'
    expect(readFuelLine(ok)).toEqual({ today: true, pump: 'EMRD · December rate', world: '18 Dec 2026' })
    expect(fuelHold({ line: ok, incomplete: false })).toBeNull()
    expect(fuelHold({ line: 'Today · pump: EMRD · November rate · awaiting December notice · world: settlement of 18 Dec 2026', incomplete: false }).detail).toMatch(/December EMRD notice/)
    expect(fuelHold({ line: 'Today · pump: EMRD · December rate · world: no settlement held', incomplete: true })).toBeTruthy()
    expect(fuelHold({ line: ok.replace('Today', 'A past day'), incomplete: false })).toBeTruthy()
    expect(fuelHold({ line: 'something else', incomplete: false })).toBeTruthy()
    // a day the editor picked is judged on its own: it may be in the past, but it must be whole
    expect(fuelHold({ line: ok.replace('Today', 'A past day'), incomplete: false }, true)).toBeNull()
    expect(fuelHold({ line: ok.replace('Today', 'A past day'), incomplete: true }, true)).toBeTruthy()
  })

  it('an older day can be seen and posted once, and the newest settlement stays known', async () => {
    const { w, ap } = desk()
    w.ready = (s) => ({ ok: true, day: s.day, name: `fuel-${s.day}.png`, bytes: Buffer.from('x'), key: `settled before ${s.day}` })
    ap.setOn('fuel', true)
    await ap.run(cookies)
    expect((await ap.preview('fuel', cookies, '2026-12-21')).ok).toBe(false)
    expect((await ap.preview('fuel', cookies, '2026-10-14')).day).toBe('2026-10-14')
    expect((await ap.postNow('fuel', '2026-10-14', async () => true)).ok).toBe(true)
    await ap.preview('fuel', cookies, '2026-10-14')
    expect(await ap.postNow('fuel', '2026-10-14', async () => true)).toMatchObject({ ok: false, error: 'This card is already posted.' })
    w.t += 12 * H
    w.ready = (s) => ({ ok: true, day: s.day, name: `fuel-${s.day}.png`, bytes: Buffer.from('x'), key: 'settled before 2026-12-20' })
    await ap.run(cookies)
    expect(w.sent).toEqual(['fuel-2026-12-20.png', 'fuel-2026-10-14.png'])
  })
})

describe('auto-post: the editor decides when', () => {
  const yes = async () => true
  it('follows the interval that was chosen, and remembers it', async () => {
    const { w, ap, make } = desk()
    ap.setTiming({ gridEveryH: 6 })
    ap.setOn('grid', true)
    for (let h = 0; h <= 12; h++) { if (ap.due()) await ap.run(cookies); w.t += H }
    expect(w.sent).toHaveLength(3)
    expect(make().status().grid.everyH).toBe(6)
  })

  it('refuses an interval or hours that make no sense', () => {
    const { ap } = desk()
    expect(() => ap.setTiming({ gridEveryH: 0 })).toThrow()
    expect(() => ap.setTiming({ fuelEveryH: 1 })).toThrow()
    expect(() => ap.setTiming({ hours: { on: true, from: 9, to: 9 } })).toThrow()
    expect(() => ap.setTiming({ hours: { on: true, from: 9, to: 24 } })).toThrow()
    expect(ap.status()).toMatchObject({ grid: { everyH: 12 }, hours: { on: false } })
  })

  it('posts only inside the posting hours, in Dhaka time, also past midnight', async () => {
    for (const hours of [{ on: true, from: 9, to: 17 }, { on: true, from: 20, to: 2 }]) {
      fs.rmSync(path.join(dir, 'auto-post.json'), { force: true })
      fs.rmSync(path.join(dir, 'auto-post.json.bak'), { force: true })
      const { w, ap } = desk()
      const at: number[] = []
      w.answer = () => { at.push(new Date(w.t + 6 * H).getUTCHours()); return { ok: true, postId: 'p' } }
      ap.setTiming({ hours })
      ap.setOn('grid', true)
      for (let h = 0; h < 72; h++) { if (ap.due()) await ap.run(cookies); w.t += H }
      expect(at.length).toBeGreaterThanOrEqual(3)
      for (const h of at) expect(hours.from < hours.to ? h >= 9 && h < 17 : h >= 20 || h < 2).toBe(true)
    }
  })

  it('works out the same hours in the window as in the main process', () => {
    for (const hours of [{ on: false, from: 8, to: 23 }, { on: true, from: 9, to: 17 }, { on: true, from: 20, to: 2 }, { on: true, from: 0, to: 23 }])
      for (let m = 0; m < 48 * 60; m += 7) expect(intoHoursUi(NOON + m * 60_000, hours)).toBe(intoHours(NOON + m * 60_000, hours))
  })

  it('posts now exactly the card that was shown, after a yes', async () => {
    const kept: string[] = []
    const { w, ap } = desk({ keepImage: (id: string) => kept.push(id) })
    expect(await ap.postNow('grid', '2026-12-09', yes)).toMatchObject({ ok: false }) // never seen
    await ap.preview('grid', cookies)
    expect(await ap.postNow('grid', '2026-12-10', yes)).toMatchObject({ ok: false }) // another day
    expect(await ap.postNow('grid', '2026-12-09', async () => false)).toMatchObject({ ok: false, cancelled: true })
    expect(w.sent).toEqual([])
    expect(await ap.postNow('grid', '2026-12-09', yes)).toMatchObject({ ok: true, status: { grid: { next: '2026-12-10', on: false } } })
    expect(w.sent).toEqual(['grid-2026-12-09.png'])
    expect(kept).toEqual([ap.history()[0].id])
    await ap.preview('grid', cookies, '2026-12-09')
    expect(await ap.postNow('grid', '2026-12-09', yes)).toMatchObject({ ok: false, error: 'This card is already posted.' })
    expect(w.sent).toHaveLength(1)
  })

  it('does not post an old picture, a held card, or past an open question', async () => {
    const { w, ap } = desk()
    await ap.preview('grid', cookies)
    w.t += H
    expect((await ap.postNow('grid', '2026-12-09', yes)).ok).toBe(false)
    const plain = w.ready
    w.ready = (s) => ({ ...(plain(s) as object), warning: 'waiting for the notice' })
    await ap.preview('fuel', cookies)
    expect(await ap.postNow('fuel', '2026-12-20', yes)).toMatchObject({ ok: false, error: 'waiting for the notice' })
    w.ready = plain
    await ap.preview('grid', cookies)
    expect((await ap.postNow('grid', '2026-12-09', async () => { w.t += H; return true })).ok).toBe(false) // answered an hour later
    expect(w.sent).toEqual([])
    w.answer = () => { throw new Error('timeout') }
    await ap.preview('grid', cookies)
    expect((await ap.postNow('grid', '2026-12-09', yes)).ok).toBe(false)
    expect(ap.status().grid.unsureDay).toBe('2026-12-09')
    await ap.preview('grid', cookies)
    expect((await ap.postNow('grid', '2026-12-09', yes)).ok).toBe(false)
    expect(w.sent).toHaveLength(1)
  })

  it('passes over a day that was posted by hand, and never posts one twice', async () => {
    const { w, ap } = desk()
    await ap.preview('grid', cookies, '2026-12-10')
    await ap.postNow('grid', '2026-12-10', yes)
    expect(ap.status().grid.next).toBe('2026-12-09')
    ap.setOn('grid', true)
    for (let h = 0; h <= 30; h++) { if (ap.due()) await ap.run(cookies); w.t += H }
    expect(w.sent).toEqual(['grid-2026-12-10.png', 'grid-2026-12-09.png', 'grid-2026-12-11.png'])
    ap.startFrom('2026-12-09')
    expect(ap.status().grid.next).toBe('2026-12-12')
    ap.startFrom('2027-01-01') // has not ended
    expect(ap.status().grid.next).toBe('2026-12-12')
    ap.startFrom('2026-12-15')
    expect(ap.status().grid.next).toBe('2026-12-15')
  })

  it('shows no day that has not ended', async () => {
    const { w, ap } = desk()
    expect((await ap.preview('grid', cookies, '2026-12-20')).ok).toBe(false)
    expect((await ap.preview('grid', cookies, '../x')).ok).toBe(false)
    expect(w.asked).toEqual([])
  })

  it('lists the days to come as they will really go out', async () => {
    const { w, ap } = desk()
    ap.setTiming({ hours: { on: true, from: 9, to: 17 } })
    ap.setOn('grid', true)
    const plan = gridQueue(ap.status(), [], w.t)
    expect(plan.map((q) => q.day)).toEqual(Array.from({ length: 11 }, (_, i) => `2026-12-${String(9 + i).padStart(2, '0')}`))
    const went: number[] = []
    w.answer = () => { went.push(w.t); return { ok: true, postId: 'p' } }
    for (let m = 0; m < 72 * 60; m++) { if (ap.due()) await ap.run(cookies); w.t += 60_000 }
    expect(went).toEqual(plan.slice(0, went.length).map((q) => q.at))
    expect(went.length).toBeGreaterThanOrEqual(3)
  })
})

describe('the picture and the request', () => {
  it("reads the Page's own pictures and passes on only https addresses", async () => {
    let auth: unknown, url = ''
    const r = await pagePhotos({ graph: 'http://fake', pageId: '1', token: 'secret', fetchImpl: async (u: string, i: RequestInit) => {
      url = u; auth = (i.headers as Record<string, string>).Authorization
      return Response.json({ data: [
        { id: '5', created_time: '2026-12-08T12:00:00+0000', link: 'https://www.facebook.com/photo/5', images: [{ width: 1080, source: 'https://cdn/big' }, { width: 320, source: 'https://cdn/small' }, { width: 130, source: 'https://cdn/tiny' }] },
        { id: '6', created_time: 'x', link: 'https://facebook.com.evil.example/a', images: [{ width: 320, source: 'https://cdn/b' }] },
        { id: '7', images: [{ width: 320, source: 'javascript:alert(1)' }] },
      ] })
    } })
    expect(r.photos).toEqual([{ id: '5', at: Date.parse('2026-12-08T12:00:00Z'), image: 'https://cdn/small', link: 'https://www.facebook.com/photo/5' }, { id: '6', at: 0, image: 'https://cdn/b', link: null }])
    expect(auth).toBe('Bearer secret')
    expect(url).not.toContain('secret')
    expect(await pagePhotos({ graph: 'http://fake', pageId: '1', token: 't', fetchImpl: async () => Response.json({ error: { code: 190 } }, { status: 400 }) })).toMatchObject({ ok: false, error: expect.stringMatching(/expired/) })
  })

  const png = (w: number, h: number, size: number) => { const b = Buffer.alloc(size); b.writeUInt32BE(0x89504e47, 0); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b }
  it('accepts only a full-size 4:5 PNG', () => {
    expect(checkPng(png(2160, 2700, 400_000))).toBeNull()
    expect(checkPng(png(2160, 2160, 400_000))).toMatch(/4:5/)
    expect(checkPng(png(2160, 2700, 9_000))).toMatch(/blank/)
    expect(checkPng(Buffer.from('<html>not a picture</html>'))).toMatch(/not a picture/)
  })
  const call = (fetchImpl: unknown) => postPhoto({ graph: 'http://fake', pageId: '12345', token: 'secret', name: 'a.png', bytes: Buffer.from('x'), fetchImpl })
  it('sends the picture with no caption and keeps the token out of the address', async () => {
    let url = '', init: RequestInit = {}
    const r = await call(async (u: string, i: RequestInit) => { url = u; init = i; return new Response('{"id":"1","post_id":"12345_1"}') })
    expect(r).toEqual({ ok: true, postId: '12345_1' })
    expect(url).toBe('http://fake/12345/photos')
    expect([...(init.body as FormData).keys()].sort()).toEqual(['published', 'source'])
  })
  it('knows a refusal from a lost answer', async () => {
    expect(await call(async () => new Response('{"error":{"code":190}}', { status: 400 }))).toMatchObject({ sent: 'no' })
    expect(await call(async () => new Response('oops', { status: 502 }))).toMatchObject({ sent: 'unsure' })
    expect(await call(async () => new Response('cut off', { status: 200 }))).toMatchObject({ sent: 'unsure' })
    expect(await call(async () => { throw new DOMException('t', 'TimeoutError') })).toMatchObject({ sent: 'unsure' })
    expect(await call(async () => { throw Object.assign(new TypeError('f'), { cause: { code: 'ENOTFOUND' } }) })).toMatchObject({ sent: 'no' })
  })
})

describe('auto-post: which days have a card', () => {
  const push = (t: string) => `<script>self.__next_f.push(${JSON.stringify([1, t])})</script>`
  const html = push('7:["$","x",null,{"cover') + push('age":{"runs":[["2024-02-28",3],["2025-02-28",2],["2026-03-01",1]],"first":"2024-02-28"}}]')
  const session = [{ name: 'sb-abcdefghij-auth-token', value: 'base64-eyJhIjoxfQ' }]
  const site = (res: () => unknown) => createSiteCard({ origin: 'https://site.example', fetchImpl: async () => res() })

  it("reads the site's own list, even when it is split between two parts of the page", () => {
    expect(readCoverage(html)).toEqual(['2024-02-28', '2024-02-29', '2024-03-01', '2025-02-28', '2025-03-01', '2026-03-01'])
    expect(readCoverage('<p>nothing here</p>')).toBeNull()
  })
  it('a grid card needs the same day a year earlier; 29 February is set against the 28th', () => {
    expect(cardDays('grid', readCoverage(html))).toEqual(['2025-02-28', '2025-03-01', '2026-03-01'])
    expect(cardDays('grid', ['2023-02-28', '2024-02-29'])).toEqual(['2024-02-29'])
    expect(yearBefore('2024-02-29')).toBe('2023-02-28')
    expect(cardDays('fuel', ['2026-09-21'])).toEqual(['2026-09-21'])
  })
  it('says why when it cannot: signed out, refused, changed', async () => {
    expect(await site(() => new Response(html)).days({ kind: 'grid', cookies: session })).toMatchObject({ ok: true })
    expect(await site(() => new Response(null, { status: 307 })).days({ kind: 'grid', cookies: session })).toMatchObject({ ok: false, signedOut: true })
    expect(await site(() => new Response(html)).days({ kind: 'grid', cookies: [] })).toMatchObject({ ok: false, signedOut: true })
    expect(await site(() => new Response('<p>new page</p>')).days({ kind: 'grid', cookies: session })).toMatchObject({ ok: false })
    expect(await site(() => { throw new Error('offline') }).days({ kind: 'fuel', cookies: session })).toMatchObject({ ok: false })
  })
  it('steps from one day with a card to the next', () => {
    const set = new Set(['2026-03-01', '2026-03-04'])
    const range = { has: (d: string) => set.has(d), first: '2026-03-01', last: '2026-03-04' }
    expect(nextCardDay(range, '2026-03-01', 1)).toBe('2026-03-04')
    expect(nextCardDay(range, '2026-03-01', -1)).toBeNull()
    expect(nextCardDay(range, '2026-12-20', -1)).toBe('2026-03-04')
  })
})
