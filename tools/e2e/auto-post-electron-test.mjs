// Auto-post in the desktop app (dist/ + Electron), against two FAKE local servers: one standing in for esbpowerline.com's
// CMS card pages, one for Facebook. The main process is pointed at both by env (unpackaged builds only); with the site
// faked, the app has no address for the real Facebook at all.
//
// Drives Editorial → Cards. Checks: nothing goes out before the switch, the preview posts nothing, the real cycle (hidden window → Download .png →
// one photo, no caption, right day), the 12-hour wait, an incomplete day, the site answering with another day, broken
// artwork, a lost answer, the fuel card's hold on a missing EMRD notice, and that the app still closes.
// Three parts, each with its own app, profile and servers, run side by side: `desk` (the view, the calendar, older days,
// the layout), `cycle` (the timer and everything that stops it), `now` (fuel, Post now, the pill, closing). PART=desk
// runs one of them.
// Needs a fresh `npm run build`. HTML_TO_IMAGE=<html-to-image.js> draws the fake card with the site's own library.
import { _electron as electron } from 'playwright-core'
import http from 'node:http'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

const root = path.resolve(import.meta.dirname, '../..')
const PART = process.env.PART
if (!PART) {
  const { spawn } = await import('node:child_process')
  const codes = await Promise.all(['desk', 'cycle', 'now'].map((part) => new Promise((done) => {
    const c = spawn(process.execPath, [import.meta.filename], { env: { ...process.env, PART: part } })
    let out = ''
    c.stdout.on('data', (d) => { out += d }); c.stderr.on('data', (d) => { out += d })
    c.on('exit', (code) => { console.log(`--- ${part}\n${out.trim()}`); done(code ?? 1) })
  })))
  process.exit(codes.some(Boolean) ? 1 : 0)
}
const win = process.platform === 'win32'
const exe = path.join(root, 'node_modules', 'electron', 'dist', win ? 'electron.exe' : 'electron')
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'autopost-profile-'))
const OUT = process.env.OUT || path.join(root, 'tools', 'out', 'auto-post')
fs.mkdirSync(OUT, { recursive: true })
const lib = process.env.HTML_TO_IMAGE ? fs.readFileSync(process.env.HTML_TO_IMAGE, 'utf8') : null
let failed = 0
const check = (label, ok, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${label} ${info}`); if (!ok) failed++ }
let clock = 0 // how far the main process's clock was moved; the fake site's day moves with it
const today = () => new Date(Date.now() + clock + 6 * 3600e3).toISOString().slice(0, 10)

const site = { incomplete: new Set(), fallback: null, art: 200, chip: 'EMRD · December rate', signedOut: 0, pages: [] }
const art = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350"><rect width="1080" height="1350" fill="#7e1229"/><circle cx="540" cy="500" r="300" fill="#c6a15b"/></svg>')
// the page behaves like the site's: the button draws the card off-screen and saves it through a blob link, the address
// is rewritten to the day really shown, and nothing works until the page has come alive
// the days held, in the page's own data like the site serves them: 2026 up to yesterday without 3 March, and 2025 without 5 March
const back = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') - n * 864e5).toISOString().slice(0, 10)
const span = (a, b) => [a, (Date.parse(b) - Date.parse(a)) / 864e5 + 1]
const coverage = (kind) => kind === 'fuel' ? [span('2026-09-21', today())] : [span('2025-01-01', '2025-03-04'), span('2025-03-06', '2026-03-02'), span('2026-03-04', back(today(), 1))]
const flight = (kind) => { const t = `5:["$","$L9",null,{"coverage":{"runs":${JSON.stringify(coverage(kind))},"first":"x","last":"y","total":1}}]`; return [t.slice(0, 40), t.slice(40)].map((x) => `<script>(self.__next_f=self.__next_f||[]).push(0);self.__next_f.push(${JSON.stringify([1, x])})</script>`).join('') }
// the fuel page picks its day in a calendar with no address of its own, marked up like the site's GridDatePicker
const calendar = `<button type="button" aria-label="Card day"><span id="cd"></span></button><div id="menu"></div><script>
const M=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'],nice=(d)=>{const [y,m,x]=d.split('-').map(Number);return x+' '+M[m-1]+' '+y}
const cd=document.getElementById('cd'),menu=document.getElementById('menu');cd.textContent=nice(day)
let v=null;const draw=()=>{if(!v){menu.innerHTML='';return}
  const pre=v.y+'-'+String(v.m+1).padStart(2,'0')+'-';menu.innerHTML='<button aria-label="Previous month"><svg></svg></button><button><span>'+M[v.m]+' '+v.y+'</span></button><button aria-label="Next month"><svg></svg></button>'
  menu.children[0].onclick=()=>{v.m--;if(v.m<0){v.m=11;v.y--};draw()};menu.children[2].onclick=()=>{v.m++;if(v.m>11){v.m=0;v.y++};draw()}
  for(let d=1;d<=new Date(v.y,v.m+1,0).getDate();d++){const iso=pre+String(d).padStart(2,'0'),b=document.createElement('button'),ok=iso>='2026-09-21'&&iso<=today;b.setAttribute('role','menuitemradio');b.disabled=!ok;b.title=ok?nice(iso):nice(iso)+' — not in the archive';b.textContent=d
    b.onclick=()=>{v=null;draw();cd.textContent=nice(iso);const p=document.getElementById('b');p.disabled=true;setTimeout(()=>{day=iso;p.disabled=false;document.getElementById('when').textContent=iso===today?'Today':'A past day'},700)};menu.append(b)}}
setTimeout(()=>{cd.parentElement.onclick=()=>{const [y,m]=day.split('-').map(Number);v=v?null:{y,m:m-1};draw()}},900)
</script>`
const page = (kind, day) => `<!doctype html><meta charset="utf-8"><body>${flight(kind)}<p>${kind === 'fuel' ? `<span id="when">Today</span> · pump: <span>${site.chip}</span> · world: <span>settlement of 18 Dec 2026</span>` : 'sheet'}</p>
<button id="b"><svg></svg> Download .png</button>${lib ? `<script>${lib.replaceAll('</script', '<\\/script')}</script>` : ''}<script>
const kind=${JSON.stringify(kind)}, today=${JSON.stringify(today())}; let day=${JSON.stringify(day)}; const off=${site.incomplete.has(day)}
setTimeout(() => {
  const b=document.getElementById('b')
  if(kind==='grid'){const u=new URL(location);u.searchParams.set('date',day);history.replaceState(null,'',u)}
  if(off){b.disabled=true;return}
  b.onclick=async()=>{
    b.disabled=true;if(kind==='grid')b.lastChild.data=' Drawing…'
    const n=document.createElement('div');n.style.cssText='position:fixed;left:-20000px;top:0;width:1080px;height:1350px'
    n.innerHTML='<div class="c" style="width:1080px;height:1350px;position:relative;background:#fff;font:700 80px sans-serif;color:#fff"><img src="/images/yoy-card/bg.svg" style="position:absolute;inset:0"><b style="position:absolute;left:90px;top:120px">'+kind+' '+day+'</b></div>'
    document.body.append(n)
    const img=n.querySelector('img');await img.decode().catch(()=>{})
    await new Promise((r)=>requestAnimationFrame(()=>requestAnimationFrame(r)))
    let blob
    if(window.htmlToImage) blob=await htmlToImage.toBlob(n.firstChild,{width:1080,height:1350,pixelRatio:2,cacheBust:true})
    else { const c=document.createElement('canvas');c.width=2160;c.height=2700;const x=c.getContext('2d');await fetch('/images/yoy-card/bg.svg?'+Date.now()).catch(()=>{});if(img.naturalWidth)x.drawImage(img,0,0,2160,2700);x.fillStyle='#fff';x.font='700 160px sans-serif';x.fillText(kind+' '+day,180,400);const d=x.getImageData(0,0,2160,200);for(let i=0;i<d.data.length;i++)d.data[i]=(i%4===3)?255:(Math.random()*255);x.putImageData(d,0,2500);blob=await new Promise((r)=>c.toBlob(r,'image/png')) }
    const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=(kind==='grid'?'ESB_YoY_Card_':'ESB_Fuel_Prices_')+day+'.png';a.click();n.remove();b.disabled=false;b.lastChild.data=' Download .png'
  }
}, 1500)
</script>${kind === 'fuel' ? calendar : ''}`
const fakeSite = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  if (u.pathname.startsWith('/images/')) { res.writeHead(site.art, { 'Content-Type': 'image/svg+xml' }).end(site.art === 200 ? art : ''); return }
  if (!u.pathname.startsWith('/cms/')) { res.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>login</p>'); return }
  if (!/sb-[a-z0-9]+-auth-token=/.test(req.headers.cookie || '')) { site.signedOut++; res.writeHead(302, { Location: '/login' }).end(); return }
  const kind = u.pathname === '/cms/fuel-card' ? 'fuel' : 'grid'
  const day = kind === 'fuel' ? today() : site.fallback ?? u.searchParams.get('date')
  if (kind === 'grid' && !u.searchParams.has('date')) site.lists = (site.lists ?? 0) + 1
  else site.pages.push(`${kind} ${u.searchParams.get('date') ?? ''}`.trim())
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(page(kind, day))
})
const fb = { mode: 'ok', posts: [], reads: 0 }
const fakeFacebook = http.createServer((req, res) => {
  if (req.method === 'GET') { fb.reads++; res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [1, 2, 3, 4].map((n) => ({ id: String(n), created_time: `2026-12-0${n + 4}T12:00:00+0000`, link: `https://www.facebook.com/photo/${n}`, images: [{ width: 320, source: `https://pictures.example/${n}.svg` }] })) })); return }
  const parts = []
  req.on('data', (c) => parts.push(c)); req.on('end', () => {
    const body = Buffer.concat(parts), text = body.toString('latin1')
    const at = body.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const p = { url: req.url, auth: req.headers.authorization, fields: [...text.matchAll(/name="(\w+)"/g)].map((m) => m[1]).sort(), file: /filename="([^"]+)"/.exec(text)?.[1], w: at < 0 ? 0 : body.readUInt32BE(at + 16), h: at < 0 ? 0 : body.readUInt32BE(at + 20), body: at < 0 ? null : body.subarray(at) }
    fb.posts.push(p)
    if (fb.mode === 'lost') { req.socket.destroy(); return }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: '9', post_id: '1000001_9' }))
  })
})
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)))
const [SITE, FB] = await Promise.all([listen(fakeSite), listen(fakeFacebook)])

const session = { email: 'editor@example.com', name: 'Test Editor', role: 'EDITOR', token: 'test-access-token', refreshToken: 'r', expiresAt: Math.floor(Date.now() / 1000) + 36000, userId: 'u', authenticatedAt: new Date().toISOString(), authType: 'supabase' }
const app = await electron.launch({ executablePath: exe, args: [...(win ? [] : ['--no-sandbox']), root, '--user-data-dir=' + profile], env: { ...process.env, ESB_NO_SYNC: '1', ESB_GRID_TEST_ORIGIN: SITE, ESB_AUTOPOST_FAKE_BASE: FB } })
const w = await app.firstWindow()
w.setDefaultTimeout(25000)
const errors = []
w.on('pageerror', (e) => errors.push(e.message))
await w.route('https://pictures.example/**', (r) => r.fulfill({ contentType: 'image/svg+xml', body: art }))
await w.waitForSelector('.home-shell')
const cookies = [{ name: 'sb-sxgokpmrbgdndstygapc-auth-token', value: 'base64-eyJhIjoxfQ' }]
// one card is made at a time: wait for the one on screen, or the timer's turn passes
const run = async () => { for (let i = 0; i < 200 && (await w.evaluate(async () => (await window.esb.autoPostStatus()).busy)); i++) await w.waitForTimeout(200); return w.evaluate((c) => window.esb.autoPostRun(c), cookies) }
const record = path.join(profile, 'auto-post.json')
const shot = async (name) => { await w.mouse.move(700, 5); await w.waitForTimeout(350); await w.screenshot({ path: path.join(OUT, `${PART}-${name}.png`) }) }
const size = (width, height) => app.evaluate(({ BrowserWindow }, s) => { const b = BrowserWindow.getAllWindows()[0]; b.unmaximize(); b.setContentSize(...s) }, [width, height])
// the app's own "Post now" question; a Windows message box must never open
const nativeBoxes = () => app.evaluate(() => globalThis.__boxes)
const askDialog = '.dialog:has(.ac-ask)'
const tgl = (k) => `.ac-auto[data-kind=${k}] .tgl`
const ready = (day) => w.waitForFunction((d) => document.querySelector('.ac-title h2')?.textContent === d && !document.querySelector('.ac-empty') && document.querySelector('.ac-view img.ac-card')?.naturalWidth > 0, day, { timeout: 40000 })
try {
  await w.evaluate(async (s) => { await window.esb.secretSet('staff-session', JSON.stringify(s)); await window.esb.secretSet('facebook', JSON.stringify({ pageId: '1000001', token: 'fake-token', pageName: 'Test Page' })) }, session)
  await w.reload(); await w.waitForSelector('.home-shell')

  const openCards = async () => { await w.click('.home-shell [aria-label="Editorial"], .home-shell button:has-text("Editorial")'); await w.waitForSelector('.ed-desk-seg'); await w.click('.ed-desk-seg button:has-text("Cards")'); await w.waitForSelector('.ac-side') }
  await size(1440, 860)
  await app.evaluate(({ dialog }) => { globalThis.__boxes = 0; dialog.showMessageBox = async () => { globalThis.__boxes++; return { response: 0 } } })
  await openCards()
  const jump = (h) => { clock += h * 3600e3; return app.evaluate((_e, ms) => { const real = (globalThis.__now ??= Date.now); globalThis.__off = (globalThis.__off ?? 0) + ms; Date.now = () => real() + globalThis.__off }, h * 3600e3) }
  const status = () => w.evaluate(() => window.esb.autoPostStatus())
  const post = '.ac-side .es-foot button:has-text("Post now")'
  const state = () => w.evaluate(() => [...document.querySelectorAll('.es-status h3, .es-status p')].map((e) => e.textContent).join(' | '))
  const calDay = (name) => w.locator(`.ac-list .cal-day[aria-label="${name}"]`)
  const month = async (m, y) => { for (const [i, v] of [[1, y], [0, m]]) { await w.locator('.ac-list .cal-head .select').nth(i).click(); await w.locator('.menu [role=option], .menu button').filter({ hasText: new RegExp(`^${v}$`) }).first().click() } }

  if (PART === 'desk') {
    check('both cards start switched off', (await w.locator('.ac-auto .tgl[aria-checked=false]').count()) === 2)
    await ready('9 Dec 2026')
    check('the next card is shown at once, full size', (await w.evaluate(() => { const i = document.querySelector('.ac-view img'); return `${i.naturalWidth}x${i.naturalHeight}` })) === '2160x2700')
    await w.waitForFunction(() => document.querySelectorAll('.ac-photos img').length === 4)
    check("the Page's newest pictures are shown", fb.reads >= 1)
    await shot('cards-off')

    // the calendar: every day with a card, and only those
    await w.waitForFunction(() => /^\d+ of 31 days$/.test(document.querySelector('.ac-list .cal-foot span')?.textContent ?? ''))
    const yesterday = new Date(Date.parse(today() + 'T00:00:00Z') - 864e5)
    check('the month says how many of its days have a card', (await w.textContent('.ac-list .cal-foot span')) === `${yesterday.getUTCDate()} of 31 days`, await w.textContent('.ac-list .cal-foot span'))
    check('today has no card yet', await calDay(`${new Date(Date.parse(today() + 'T00:00:00Z')).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}`).isDisabled())
    await month('March', '2026')
    check('a day that is missing, this year or last, cannot be picked', (await calDay('3 March 2026').isDisabled()) && (await calDay('5 March 2026').isDisabled()) && !(await calDay('4 March 2026').isDisabled()), await w.textContent('.ac-list .cal-foot span'))
    await calDay('4 March 2026').click(); await ready('4 Mar 2026')
    check('an old day is shown from the site, with the day it is set against', site.pages.at(-1) === 'grid 2026-03-04' && (await w.textContent('.ac-title span')) === 'with 4 Mar 2025')
    await w.click('.ac-nav button >> nth=0'); await ready('2 Mar 2026')
    check('the arrows step over days without a card', site.pages.at(-1) === 'grid 2026-03-02')
    await shot('cards-old-day')
    const target = path.join(profile, 'saved.png')
    await app.evaluate(({ dialog }, t) => { dialog.showSaveDialog = async (_w, o) => { globalThis.__save = o.defaultPath; return { canceled: false, filePath: t } } }, target)
    await w.click('.ac-save')
    await w.waitForFunction(() => true); for (let i = 0; i < 40 && !fs.existsSync(target); i++) await w.waitForTimeout(100)
    const saved = fs.existsSync(target) ? fs.readFileSync(target) : Buffer.alloc(24)
    check('any day can be saved, as the full-size file with the site\'s own name', saved.readUInt32BE(16) === 2160 && saved.readUInt32BE(20) === 2700 && /ESB_YoY_Card_2026-03-02\.png$/.test(await app.evaluate(() => globalThis.__save)))
    await w.click('.ac-list .cal-foot .chip')
    check('Latest goes to the newest day', (await w.textContent('.ac-title h2')).startsWith(`${yesterday.getUTCDate()} `))
    await w.click('.ac-row:has-text("11 Dec 2026")'); await ready('11 Dec 2026')
    check('any day to come can be looked at', site.pages.at(-1) === 'grid 2026-12-11')
    await w.click('.ac-row:has-text("9 Dec 2026")'); await ready('9 Dec 2026')
    check('one look at the list of days is enough', site.lists === 1, String(site.lists))

    // fuel: today, then an older day through the page's own calendar
    await w.click('.ac-list .side-tabs button:has-text("Fuel")')
    await w.waitForFunction(() => document.querySelector('.ac-view img')?.alt.startsWith('Fuel') && document.querySelector('.ac-view img').naturalWidth === 2160, null, { timeout: 40000 })
    await shot('cards-fuel')
    await month('October', '2026')
    await calDay('14 October 2026').click(); await ready('14 Oct 2026')
    check('an older fuel card is made too, for exactly that day', (await state()) === "Not posted | Only today's card goes out by itself", await state())
    check('its file is for that day', (await w.evaluate(async (c) => (await window.esb.autoPostPreview('fuel', c, '2026-10-14')).name, cookies)) === 'ESB_Fuel_Prices_2026-10-14.png')
    await shot('cards-fuel-old')
    check('nothing at all was posted', fb.posts.length === 0)

    // layout: nothing outside its column, no sideways scroll, the whole card on screen, at every size, folded and open
    await w.click('.ac-list .side-tabs button:has-text("Grid")'); await ready('9 Dec 2026')
    const layout = () => w.evaluate(() => {
      const out = [], r = (e) => e.getBoundingClientRect()
      if (document.documentElement.scrollWidth > innerWidth) out.push('page scrolls sideways')
      for (const col of document.querySelectorAll('.ac-list, .ac-stage, .ac-side')) { const c = r(col)
        for (const b of col.querySelectorAll('.scroll, .es-foot')) if (b.scrollWidth > b.clientWidth) out.push(b.className + ' overflows')
        for (const e of col.querySelectorAll('button, p, h2, h3, img, .select, .callout')) { const b = r(e); if (b.width && !e.matches('.col-fold, .col-handle') && (b.left < c.left - 1 || b.right > c.right + 1)) out.push(`${e.className || e.tagName} outside`) } }
      const bar = [...document.querySelectorAll('.ac-bar button, .ac-title')].map(r).sort((a, b) => a.left - b.left)
      if (bar.some((b, n) => n && b.left < bar[n - 1].right - 1)) out.push('the toolbar overlaps itself')
      const v = r(document.querySelector('.ac-view')), i = r(document.querySelector('.ac-card'))
      if (i.top < v.top - 1 || i.bottom > v.bottom + 1 || i.left < v.left - 1 || i.right > v.right + 1) out.push('card cut')
      if (Math.abs(i.width / i.height - 0.8) > 0.01) out.push(`card ratio ${i.width / i.height}`)
      const f = document.querySelector('.ac-side .es-foot'); if (r(f).height && r(f).bottom > innerHeight) out.push('actions off screen')
      return [...new Set(out)]
    })
    for (const [cw, ch] of [[900, 640], [1280, 720], [1440, 860], [1900, 1000]]) {
      await size(cw, ch); await w.waitForTimeout(350)
      const bad = await layout()
      check(`layout at ${cw}x${ch}`, bad.length === 0, bad.join(' | '))
      await shot(`cards-${cw}`)
    }
    await size(1440, 860)
    await w.evaluate(() => { document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark' })
    await shot('cards-other-theme')
    for (const side of ['.ac-list', '.ac-side']) await w.click(`${side} .col-fold`)
    await w.waitForTimeout(900)
    const folded = await layout()
    check('both columns fold to the icon rail', folded.length === 0 && (await w.evaluate(() => [...document.querySelectorAll('.ac > aside')].map((e) => Math.round(e.getBoundingClientRect().width)).join())) === '60,60', folded.join(' | '))
    await shot('cards-folded')
    check('no page errors', errors.length === 0, errors.join(' | '))
  }

  if (PART === 'cycle') {
    await ready('9 Dec 2026')
    await run()
    check('nothing is posted while off', fb.posts.length === 0)
    await w.click(tgl('grid'))
    await w.waitForSelector(tgl('grid') + '[aria-checked=true]')
    await w.click('.ac-side button:has-text("Check now")')
    await w.waitForFunction(() => document.querySelector('.ac-row.sent')?.textContent.includes('9 Dec 2026'), null, { timeout: 40000 })
    const p = fb.posts[0]
    check('exactly one photo went out, for 9 December', fb.posts.length === 1 && p.file === 'ESB_YoY_Card_2026-12-09.png', p?.file)
    check('full-size 4:5 picture', p.w === 2160 && p.h === 2700, `${p.w}x${p.h} ${p.body.length} bytes`)
    check('no caption, token only in the header', p.fields.join() === 'published,source' && p.url === '/1000001/photos' && p.auth === 'Bearer fake-token', p.fields.join())
    fs.writeFileSync(path.join(OUT, 'posted.png'), p.body)
    await w.click('.ac-row.sent'); await ready('9 Dec 2026')
    const keptPic = fs.readdirSync(path.join(profile, 'auto-post-cards'))
    check('the posted picture is kept and shown in the history', keptPic.length === 1 && (await state()).startsWith('Posted | ') && (await w.evaluate(() => document.querySelector('.ac-view img').naturalWidth)) === 1080, await state())
    check('its day carries a mark in the calendar', (await w.locator('.ac-list .cal-day.posted').count()) === 1 && (await calDay('9 December 2026').getAttribute('class')).includes('posted'))
    check('a posted card cannot be posted again from here', (await w.locator(post).count()) === 0 && (await w.locator('.es-foot button:has-text("Open on Facebook")').count()) === 1)
    check('only pictures from the record can be read', (await w.evaluate(() => window.esb.autoPostImage('../auto-post'))) === null)
    await shot('cards-posted')
    await run(); await run()
    check('a second card waits for the 12 hours', fb.posts.length === 1)
    check('the hidden window is gone', (await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)) === 1)

    // the clock moves in the main process only
    await w.click('.ac-auto[data-kind=grid] .select'); await w.click('.menu :text("Every 6 hours"), [role=option]:has-text("Every 6 hours")')
    await w.waitForFunction(async () => (await window.esb.autoPostStatus()).grid.everyH === 6)
    const t = await status()
    check('the interval can be changed', Math.abs(t.grid.dueAt - t.grid.last.at - 6 * 3600e3) < 1000)
    await w.evaluate(() => window.esb.autoPostTiming({ gridEveryH: 12 }))
    site.incomplete.add('2026-12-10')
    await jump(12.1)
    let s = await run()
    check('an incomplete day waits', fb.posts.length === 1 && s.grid.next === '2026-12-10' && s.grid.note?.code === 'not-ready', s.grid.note?.text)
    site.incomplete.clear(); site.fallback = '2026-12-18'
    await jump(1.1); s = await run()
    check('another day than the one asked for is not posted', fb.posts.length === 1 && s.grid.next === '2026-12-10', s.grid.note?.text)
    site.fallback = null; site.art = 404
    await jump(1.1); s = await run()
    check('a card with broken artwork is not posted', fb.posts.length === 1 && /artwork/.test(s.grid.note?.text ?? ''), s.grid.note?.text)
    site.art = 200; fb.mode = 'lost'
    await jump(1.1); s = await run()
    check('a lost answer stops and asks', fb.posts.length === 2 && s.grid.unsureDay === '2026-12-10' && s.grid.dueAt === null)
    await jump(30); await run()
    check('and is never sent again by itself', fb.posts.length === 2)
    await w.waitForSelector('.ac-ask'); await shot('cards-unsure')
    fb.mode = 'ok'
    await w.click('.ac-ask button:has-text("Yes, it is there")')
    await w.waitForFunction(() => !document.querySelector('.ac-ask'))
    s = await run()
    check('answering "yes" moves on to the next day', fb.posts.at(-1).file === 'ESB_YoY_Card_2026-12-11.png' && fb.posts.length === 3, fb.posts.at(-1).file)
    check('no page errors', errors.length === 0, errors.join(' | '))
  }

  if (PART === 'now') {
    await ready('9 Dec 2026')
    await w.click(post)
    await w.waitForSelector(askDialog); await w.waitForTimeout(350)
    const q = await w.evaluate(() => { const d = document.querySelector('.dialog:has(.ac-ask)'), i = d.querySelector('.ac-ask img'); return { title: d.querySelector('h2').textContent, about: [...d.querySelectorAll('.ac-ask strong, .ac-ask span')].map((e) => e.textContent).join(' '), picture: i.src === document.querySelector('.ac-view img.ac-card').src && i.naturalWidth === 2160, focus: document.activeElement.textContent, fits: d.querySelector('.dialog-body').scrollHeight <= d.querySelector('.dialog-body').clientHeight } })
    check("Post now asks in the app's own dialog, with the picture, and Cancel is in focus", q.title === 'Post to Test Page?' && q.about === 'Grid Comparison 9 Dec 2026' && q.picture && q.focus === 'Cancel' && q.fits, JSON.stringify(q))
    await shot('ask')
    const theme = await w.evaluate(() => document.documentElement.dataset.theme)
    await w.evaluate((t) => { document.documentElement.dataset.theme = t === 'dark' ? 'light' : 'dark' }, theme); await shot('ask-other-theme')
    await w.evaluate((t) => { document.documentElement.dataset.theme = t }, theme)
    await w.keyboard.press('Escape'); await w.waitForSelector(askDialog, { state: 'detached' })
    await w.click(post); await w.click(`${askDialog} footer button:has-text("Cancel")`); await w.waitForSelector(askDialog, { state: 'detached' })
    await w.waitForTimeout(500)
    check('Esc and Cancel post nothing, and no Windows box opens', fb.posts.length === 0 && (await nativeBoxes()) === 0)

    site.chip = 'EMRD · November rate · awaiting December notice'
    await w.evaluate(() => window.esb.autoPostSet('fuel', true))
    let s = await run()
    check('the fuel card waits for the EMRD notice', fb.posts.length === 0 && /December EMRD notice/.test(s.fuel.note?.text ?? ''), s.fuel.note?.text)
    site.chip = 'EMRD · December rate'
    await w.evaluate(() => window.esb.autoPostCheck()); s = await run()
    check("then today's fuel card goes out", fb.posts.length === 1 && fb.posts.at(-1).file === `ESB_Fuel_Prices_${today()}.png`, fb.posts.at(-1)?.file)

    // Post now for real: one card, the one on screen
    await w.click('.ac-row:has-text("13 Dec 2026")'); await ready('13 Dec 2026')
    await w.click(post); await w.click(`${askDialog} footer button:has-text("Post now")`)
    await w.waitForSelector('.es-foot .callout.good')
    check('Post now sends the card on screen', fb.posts.length === 2 && fb.posts.at(-1).file === 'ESB_YoY_Card_2026-12-13.png' && !fb.posts.at(-1).fields.includes('message'), fb.posts.at(-1).file)
    s = await status()
    check('and the queue still starts with the first day', s.grid.next === '2026-12-09')
    await shot('cards-posted-now')
    // an older fuel day by hand must not make the newest settlement look new again
    await w.evaluate((c) => window.esb.autoPostPreview('fuel', c, '2026-11-20'), cookies)
    const old = await w.evaluate(() => window.esb.autoPostNow('fuel', '2026-11-20'))
    await jump(12.1); s = await run()
    check('an older fuel card can be posted, and the timer still knows the newest one is out', old.ok && fb.posts.length === 3 && fb.posts.at(-1).file === 'ESB_Fuel_Prices_2026-11-20.png' && s.fuel.note?.code === 'same', s.fuel.note?.text)
    await app.evaluate(() => { globalThis.__off = 0 }); clock = 0

    await w.evaluate(() => window.esb.autoPostSet('grid', true))
    await w.evaluate(() => window.esb.siteSignOut())
    await w.reload(); await w.waitForSelector('.home-autopost')
    const pill = await w.locator('.home-autopost').boundingBox(), vw = await w.evaluate(() => innerWidth)
    await shot('home-pill')
    await w.click('.home-autopost'); await w.waitForSelector('.ac-side')
    check('the status pill on Home is on screen and opens the cards', pill.x >= 0 && pill.x + pill.width <= vw, JSON.stringify(pill))
    check('the token is nowhere in the record', !fs.readFileSync(record, 'utf8').includes('fake-token'))
    check('no page errors', errors.length === 0, errors.join(' | '))

    // closing the app while the hidden window is open must end it
    void w.evaluate((c) => { void window.esb.autoPostPreview('grid', c) }, cookies).catch(() => {})
    await new Promise((r) => setTimeout(r, 900))
    const gone = new Promise((r) => app.process().once('exit', () => r(true)))
    await app.evaluate(({ BrowserWindow }) => { setTimeout(() => BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().startsWith('file:'))?.close(), 10) }).catch(() => {})
    check('closing the window ends the app even mid-card', await Promise.race([gone, new Promise((r) => setTimeout(() => r(false), 10000))]))
  }
} catch (e) { console.log('FAIL stopped:', e.message); failed++; await w.screenshot({ path: path.join(OUT, `${PART}-stopped.png`) }).catch(() => {}) }
finally {
  await app.close().catch(() => {})
  fakeSite.close(); fakeFacebook.close()
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
}
console.log(failed ? `${failed} failed` : 'all passed')
process.exit(failed ? 1 : 0)
