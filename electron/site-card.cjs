// One finished card picture from esbpowerline.com's CMS, for Auto-post. A hidden window opens the same page the editor
// uses, signed in as the editor, presses the same "Download .png" button, and takes the file. Nothing is redrawn here,
// so the picture is exactly the one a person would have downloaded.
//
// The page can quietly show another day than the one asked for, so the day is read back from the file's own name, and
// a card whose fonts or artwork failed to load is refused rather than sent out half drawn.
'use strict'

const { checkCookies } = require('./site-upload.cjs')

const PAGES = {
  grid: { path: (day) => `/cms/yoy-sheet?mode=sheet&lang=en&date=${day}`, file: /^ESB_YoY_Card_(\d{4}-\d{2}-\d{2})\.png$/ },
  fuel: { path: () => '/cms/fuel-card', file: /^ESB_Fuel_Prices_(\d{4}-\d{2}-\d{2})\.png$/ },
}
const CARD_ART = /^\/(fonts|images)\//
const MIN_BYTES = 60 * 1024
const MAX_BYTES = 10 * 1024 * 1024 // Facebook's own limit for a photo

/** What the page shows now. Runs in the page; reads only. */
const LOOK = `(() => {
  const text = (el) => (el.textContent || '').replace(/\\s+/g, ' ').trim()
  const b = [...document.querySelectorAll('button')].find((x) => text(x) === 'Download .png')
  const line = [...document.querySelectorAll('p')].map(text).find((t) => /^(Today|A past day) · pump: /.test(t)) || null
  return {
    path: location.pathname,
    date: new URLSearchParams(location.search).get('date'),
    ready: document.readyState === 'complete',
    button: b ? (b.disabled ? 'off' : 'on') : 'none',
    busy: [...document.querySelectorAll('button, span')].some((x) => /^(Drawing|Building)…$/.test(text(x))),
    line,
    // the fuel page's own calendar button, which names the day on screen (that page has no day in its address)
    shows: (() => { const t = document.querySelector('button[aria-label="Card day"]'); return t ? text(t) : null })(),
    incomplete: [...document.querySelectorAll('p')].some((p) => text(p).startsWith('This day is incomplete')),
  }
})()`
const PRESS = `(() => {
  const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').replace(/\\s+/g, ' ').trim() === 'Download .png')
  if (!b || b.disabled) return false
  b.click()
  return true
})()`

/** One step towards a day in the fuel page's own calendar: open it, turn to the month, press the day. Runs in the page. */
const PICK = (label) => `(() => {
  const text = (el) => (el.textContent || '').replace(/\\s+/g, ' ').trim()
  const want = ${JSON.stringify(label)}
  const M = ${JSON.stringify(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'])}
  const at = (s) => { const p = s.split(' ').slice(-2); return M.indexOf(p[0]) < 0 ? null : Number(p[1]) * 12 + M.indexOf(p[0]) }
  const by = (l) => document.querySelector('button[aria-label="' + l + '"]')
  const back = by('Previous month'), next = by('Next month')
  if (!back || !next) { const t = by('Card day'); if (!t) return 'none'; t.click(); return 'step' }
  const shown = at(text(back.nextElementSibling || back))
  if (shown === null) return 'none'
  if (shown !== at(want)) { const b = shown > at(want) ? back : next; if (b.disabled) return 'absent'; b.click(); return 'step' }
  const day = [...document.querySelectorAll('button[role=menuitemradio]')].find((b) => (b.title || b.dataset.tip || '').split(' — ')[0] === want)
  if (!day || day.disabled) return 'absent'
  day.click()
  return 'step'
})()`

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const dayLabel = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${d} ${MONTHS[m - 1]} ${y}` }

/** "Today · pump: <chip> · world: settlement of <date>" → its parts, or null when the line is not the one we know. */
function readFuelLine(line) {
  const m = /^(Today|A past day) · pump: (.+) · world: (.+)$/.exec(line || '')
  if (!m) return null
  const world = /^settlement of (.+)$/.exec(m[3])
  return { today: m[1] === 'Today', pump: m[2], world: world ? world[1] : null }
}

/** Why this fuel card should wait, or null when it is complete. `past` is a day the editor picked, not today's. */
function fuelHold(seen, past = false) {
  const f = readFuelLine(seen.line)
  if (!f) return { detail: 'The fuel card page on the site could not be read.', act: true }
  if (past) {
    if (!f.world || seen.incomplete) return { detail: 'This card is incomplete on the site.', act: true }
  } else if (!f.today) return { detail: "The site cannot make today's fuel card yet." }
  if (!f.world || seen.incomplete) return { detail: "Today's fuel card is incomplete on the site.", act: true }
  const awaiting = /awaiting (.+) notice/.exec(f.pump)
  if (awaiting) return { detail: `The fuel card still shows old pump prices: the ${awaiting[1]} EMRD notice is not on the site yet.`, act: true }
  return null
}

/** PNG, portrait 4:5, and big enough to be a drawn card rather than a blank one. Returns an error string, or null. */
function checkPng(b) {
  if (!b || b.length < 24 || b.readUInt32BE(0) !== 0x89504e47 || b.toString('latin1', 12, 16) !== 'IHDR') return 'The downloaded card is not a picture.'
  const w = b.readUInt32BE(16), h = b.readUInt32BE(20)
  if (w < 1080 || Math.abs(h / w - 1.25) > 0.01) return `The card came out ${w} x ${h}, not 4:5.`
  if (b.length < MIN_BYTES) return 'The card came out blank.'
  if (b.length > MAX_BYTES) return 'The card is over 10 MB, more than Facebook takes.'
  return null
}

/**
 * The days the site's own calendar offers, read from the data its card page is served with: the `coverage` of the
 * archive, as runs of [first day, how many]. Null when the page no longer carries it.
 */
function readCoverage(html) {
  let data = ''
  for (const m of html.matchAll(/self\.__next_f\.push\((\[1,"(?:[^"\\]|\\.)*"\])\)/g)) { try { data += JSON.parse(m[1])[1] } catch { return null } }
  const runs = /"coverage":\{"runs":(\[(?:\["\d{4}-\d{2}-\d{2}",\d+\],?)*\])/.exec(data)
  if (!runs) return null
  const days = []
  for (const [start, n] of JSON.parse(runs[1])) {
    const from = Date.parse(start + 'T00:00:00Z')
    if (Number.isNaN(from) || n < 1 || days.length + n > 40000) return null
    for (let i = 0; i < n; i++) days.push(new Date(from + i * 86400000).toISOString().slice(0, 10))
  }
  return days
}

/** The same day a year earlier, as the site's card counts it. */
const yearBefore = (iso) => `${Number(iso.slice(0, 4)) - 1}${iso.slice(4) === '-02-29' ? '-02-28' : iso.slice(4)}`
/** The days a card can be made for: a grid card needs its day and the same day a year earlier. */
function cardDays(kind, days) {
  if (kind !== 'grid') return days
  const held = new Set(days)
  return days.filter((d) => held.has(yearBefore(d)))
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function createSiteCard({ BrowserWindow, fs, path, os, partition, origin, writeSession, userAgent, fetchImpl = fetch, timeoutMs = 90000, settleMs = 15000 }) {
  let open = null

  /** Which days have a card, as the site's own calendar offers them. One read of the page; nothing is drawn. */
  async function days({ kind, cookies }) {
    if (!PAGES[kind]) return { ok: false, detail: 'Unknown card.' }
    if (!checkCookies(cookies)) return { ok: false, signedOut: true, detail: 'Sign in to esbpowerline.com first.' }
    let html
    try {
      const res = await fetchImpl(origin + (kind === 'grid' ? '/cms/yoy-sheet' : '/cms/fuel-card'), {
        redirect: 'manual', signal: AbortSignal.timeout(60000),
        headers: { Cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; '), Accept: 'text/html', ...(userAgent ? { 'User-Agent': userAgent } : {}) },
      })
      if (res.status >= 300 && res.status < 400) return { ok: false, signedOut: true, detail: 'Sign in to esbpowerline.com first.' }
      if (!res.ok) return { ok: false, detail: 'The list of days could not be read from the site.' }
      html = await res.text()
    } catch { return { ok: false, detail: 'esbpowerline.com could not be reached.' } }
    const held = readCoverage(html)
    return held ? { ok: true, days: cardDays(kind, held) } : { ok: false, detail: 'The list of days could not be read from the site.' }
  }

  /** `past` (fuel): a day the editor picked, reached through the page's own calendar. */
  async function capture({ kind, day, cookies, preview = false, past = false }) {
    const spec = PAGES[kind]
    const ses = await writeSession(cookies)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esb-card-'))
    const win = new BrowserWindow({
      show: false, width: 1360, height: 900, skipTaskbar: true, focusable: false,
      // drawn off-screen with no throttling: a hidden page's animation frames stop otherwise, and the card is drawn on one
      webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, offscreen: true },
    })
    open = win
    const wc = win.webContents
    wc.setAudioMuted(true)
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-navigate', (e, url) => { if (!url.startsWith(origin + '/')) e.preventDefault() })
    ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false))
    ses.setPermissionCheckHandler(() => false)

    let file = null, saving = false, downloadError = null, pressed = false
    const onDownload = (_e, item, from) => {
      if (from !== wc) return
      if (saving || file) { item.cancel(); return }
      saving = true
      const name = path.basename(item.getFilename())
      const to = path.join(dir, 'card.png')
      item.setSavePath(to)
      item.once('done', (_ev, s) => { saving = false; if (s === 'completed') file = { name, to }; else downloadError = 'The card download did not finish.' })
    }
    ses.on('will-download', onDownload)

    const broken = new Set()
    const art = (d) => { try { const u = new URL(d.url); return d.webContentsId === wc.id && u.origin === origin && CARD_ART.test(u.pathname) ? u.pathname : null } catch { return null } }
    const filter = { urls: [origin + '/*'] }
    ses.webRequest.onCompleted(filter, (d) => { const p = art(d); if (p && pressed && d.statusCode >= 400) broken.add(p) })
    ses.webRequest.onErrorOccurred(filter, (d) => { const p = art(d); if (p && pressed && d.error !== 'net::ERR_ABORTED') broken.add(p) })

    const look = () => wc.executeJavaScript(LOOK)
    const fail = (detail, why = 'failed', extra = {}) => ({ ok: false, why, detail, ...extra })
    try {
      const end = Date.now() + timeoutMs
      const loaded = await Promise.race([
        wc.loadURL(origin + spec.path(day)).then(() => null, (e) => e),
        wait(timeoutMs).then(() => new Error('timeout')),
      ])
      // a redirect inside the site ends the first load with ERR_ABORTED; the page it led to is judged below
      if (loaded && loaded.code !== 'ERR_ABORTED') return fail('esbpowerline.com could not be reached.')

      const started = Date.now()
      let seen = null, pressedAt = 0, presses = 0, noSince = 0, steps = 0
      while (Date.now() < end) {
        if (win.isDestroyed()) return fail('The Studio closed while the card was being made.')
        if (file) break
        if (downloadError) return fail(downloadError)
        // the site's drawing library can wait for ever on a picture that failed to load
        if (broken.size && !saving && Date.now() - pressedAt > 5000) return fail('Part of the card artwork did not load.')
        seen = await look().catch(() => null) // the page is between two documents
        if (seen && seen.ready && !seen.path.startsWith('/cms')) return fail('', 'signed-out')
        // The button can be live for a moment before the page knows the day is incomplete, so a "no" counts only once the
        // page has had time to settle and has then said it for a few seconds without working on anything.
        const no = !!seen && kind === 'grid' && !seen.busy && !saving && (seen.date !== day || seen.button !== 'on')
        noSince = no ? noSince || Date.now() : 0
        if (no && Date.now() - started > settleMs && Date.now() - noSince > 3000) {
          if (seen.button === 'none') return fail('The card page on the site could not be read.')
          return fail(`The ${dayLabel(day)} comparison is not complete on the site yet.`, 'not-ready')
        }
        if (seen && past && seen.ready && seen.shows !== dayLabel(day)) {
          // the page is not live at first, and a press then does nothing, so the steps simply go on until the day shows
          const went = await wc.executeJavaScript(PICK(dayLabel(day))).catch(() => 'step')
          if (went === 'absent') return fail(`The site has no fuel card for ${dayLabel(day)}.`, 'not-ready')
          if (++steps > 120 || (went === 'none' && Date.now() - started > settleMs)) return fail('The calendar on the fuel card page could not be used.')
          await wait(150)
          continue
        }
        if (seen && kind === 'fuel' && seen.line && !preview) {
          const hold = fuelHold(seen)
          if (hold) return fail(hold.detail, 'not-ready', { act: hold.act })
        }
        const can = seen && seen.button === 'on' && (kind === 'grid' ? seen.date === day : !!seen.line)
        // a click before the page is live does nothing, so it is repeated; a second file is refused above
        if (can && !saving && presses < 4 && Date.now() - pressedAt > 8000) {
          pressed = true
          if (await wc.executeJavaScript(PRESS).catch(() => false)) { pressedAt = Date.now(); presses++ }
        }
        await wait(400)
      }
      if (!file) return fail('The site did not hand over the card in time.')
      const named = spec.file.exec(file.name)
      if (!named) return fail('The site handed over a different file than the card.')
      if (named[1] !== day && !(preview && kind === 'fuel' && !past)) return fail(`The site returned the card for ${dayLabel(named[1])}, not ${dayLabel(day)}.`)
      if (broken.size) return fail('Part of the card artwork did not load.')
      const bytes = fs.readFileSync(file.to)
      const bad = checkPng(bytes)
      if (bad) return fail(bad)
      const fuel = kind === 'fuel' ? readFuelLine(seen && seen.line) : null
      if (kind === 'fuel' && (!fuel || !fuel.world)) return fail('The settlement date could not be read from the site.')
      const hold = kind === 'fuel' ? fuelHold(seen, past) : null
      return { ok: true, day: named[1], name: file.name, bytes, key: fuel ? `${fuel.world}|${fuel.pump}` : null, warning: hold ? hold.detail : null }
    } finally {
      ses.removeListener('will-download', onDownload)
      ses.webRequest.onCompleted(filter, null)
      ses.webRequest.onErrorOccurred(filter, null)
      open = null
      if (!win.isDestroyed()) win.destroy()
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* the OS clears its temp folder */ }
    }
  }

  /** The editor window closed: the hidden window must not keep the app alive. */
  const close = () => { if (open && !open.isDestroyed()) open.destroy() }
  return { capture, days, close }
}

/**
 * Put one picture on the Page, with no caption. `sent: 'no'` means Facebook refused it and it is certainly not on the
 * Page; `sent: 'unsure'` means the answer never came, so it may be there.
 */
async function postPhoto({ graph, pageId, token, name, bytes, fetchImpl = fetch, timeoutMs = 120000 }) {
  const form = new FormData()
  form.append('source', new Blob([bytes], { type: 'image/png' }), name)
  form.append('published', 'true')
  let res
  try {
    res = await fetchImpl(`${graph}/${encodeURIComponent(pageId)}/photos`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
  } catch (e) {
    const code = e && e.cause && e.cause.code
    // these fail before any byte is sent
    if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return { ok: false, sent: 'no', error: 'Facebook could not be reached.' }
    return { ok: false, sent: 'unsure', error: 'Facebook did not answer.' }
  }
  const body = await res.json().catch(() => null)
  const id = body && (body.post_id || body.id)
  if (res.ok && id) return { ok: true, postId: String(id) }
  if (res.ok || res.status >= 500) return { ok: false, sent: 'unsure', error: `Facebook answered HTTP ${res.status} without a post.` }
  const code = body && body.error && body.error.code
  if (code === 190 || res.status === 401) return { ok: false, sent: 'no', error: 'The Facebook connection has expired. Connect the Page again in Account & connection.' }
  if (code === 200 || code === 10 || res.status === 403) return { ok: false, sent: 'no', error: 'The Facebook connection is not allowed to post. Connect the Page again with posting permission.' }
  if (code === 4 || code === 17 || code === 32 || res.status === 429) return { ok: false, sent: 'no', error: 'Facebook is limiting requests right now.' }
  return { ok: false, sent: 'no', error: `Facebook refused the picture (HTTP ${res.status}).` }
}

/**
 * The newest pictures on the Page itself, whoever posted them, so the editor can see what is already there. Read only.
 * Only https picture addresses and facebook.com links are passed on.
 */
async function pagePhotos({ graph, pageId, token, limit = 12, fetchImpl = fetch, timeoutMs = 20000 }) {
  const https = (u, host) => { try { const x = new URL(u); return x.protocol === 'https:' && (!host || host.test(x.hostname)) ? x.href : null } catch { return null } }
  let res
  try {
    res = await fetchImpl(`${graph}/${encodeURIComponent(pageId)}/photos?type=uploaded&fields=created_time,link,images&limit=${limit}`, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
  } catch { return { ok: false, error: 'Facebook could not be reached.' } }
  const body = await res.json().catch(() => null)
  if (!res.ok || !body || !Array.isArray(body.data)) return { ok: false, error: res.status === 401 || body?.error?.code === 190 ? 'The Facebook connection has expired. Connect the Page again.' : `Facebook did not show the Page's pictures (HTTP ${res.status}).` }
  const photos = body.data.slice(0, limit).map((p) => {
    const sizes = (Array.isArray(p.images) ? p.images : []).filter((i) => i && Number.isFinite(i.width)).sort((a, b) => a.width - b.width)
    const pick = sizes.find((i) => i.width >= 300) ?? sizes.at(-1)
    return { id: String(p.id ?? ''), at: Date.parse(p.created_time) || 0, image: pick ? https(pick.source) : null, link: https(p.link, /(^|\.)facebook\.com$/) }
  }).filter((p) => p.image)
  return { ok: true, photos }
}

module.exports = { createSiteCard, postPhoto, pagePhotos, readFuelLine, fuelHold, readCoverage, cardDays, checkPng, dayLabel }
