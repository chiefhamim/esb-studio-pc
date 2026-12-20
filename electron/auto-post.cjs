// Auto-post: the desk's two daily cards (Grid Comparison, Fuel prices) go to the Facebook Page by themselves while the
// app is open. This file decides WHAT is due and WHEN, keeps the record of what went out, and never draws or fetches
// anything itself: `capture` (electron/site-card.cjs) brings the finished picture from the site's own CMS page and
// `post` sends it to the Page. No caption is ever added.
//
// The rules:
//   - Off until the editor turns it on, each card separately.
//   - At most one card of a kind per interval (12 hours unless the editor changes it), however many days became ready
//     meanwhile, and only inside the posting hours when those are on (Dhaka time).
//   - Grid: days go out strictly in order. A day that is not complete waits; nothing is ever skipped by itself.
//   - Fuel: today's card only, and only when a new world settlement or a new EMRD month is on it.
//   - A picture is never sent twice. The intent is written to disk BEFORE the request; if the answer is lost (timeout, the app closed
//     mid-request, a 5xx), the card stays "unsure" and nothing more of that kind goes out until the editor says
//     whether it is on the Page.
//   - A grid day that is in the record is never posted again, by the timer or by hand.
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const HOUR = 60 * 60 * 1000
const EVERY_HOURS = [3, 6, 8, 12, 24]
const RETRY_MS = HOUR
/** The last Grid Comparison posted by hand was 8 Dec 2026. */
const FIRST_GRID_DAY = '2026-12-09'
/** A day this old that still cannot be built is worth telling the editor about. */
const STUCK_DAYS = 3
const KEEP_LOG = 5000 // about seven years of days: the record is what stops a second post of the same day
/** How long a card shown to the editor may be posted with "Post now"; after that it is drawn again. */
const SHOWN_MS = 30 * 60 * 1000
const KINDS = ['grid', 'fuel']

const ISO = /^\d{4}-\d{2}-\d{2}$/
const isIso = (s) => typeof s === 'string' && ISO.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 24 * HOUR).toISOString().slice(0, 10)
/** Bangladesh keeps UTC+6 all year. */
const dhakaDay = (ms) => new Date(ms + 6 * HOUR).toISOString().slice(0, 10)

const blank = () => ({
  v: 1,
  grid: { on: false, everyH: 12, next: FIRST_GRID_DAY, lastAt: 0, sending: null },
  fuel: { on: false, everyH: 12, lastKey: null, lastAt: 0, sending: null },
  hours: { on: false, from: 8, to: 23 },
  log: [],
})

const isHour = (h) => Number.isInteger(h) && h >= 0 && h <= 23
const validHours = (h) => !!h && typeof h.on === 'boolean' && isHour(h.from) && isHour(h.to) && h.from !== h.to

/** The first moment at or after `ms` inside the posting hours (Dhaka). `from` 20, `to` 2 runs past midnight. */
function intoHours(ms, hours) {
  if (!hours.on) return ms
  const local = ms + 6 * HOUR
  const midnight = Math.floor(local / (24 * HOUR)) * 24 * HOUR
  const h = (local - midnight) / HOUR
  const inside = hours.from < hours.to ? h >= hours.from && h < hours.to : h >= hours.from || h < hours.to
  if (inside) return ms
  const open = midnight + hours.from * HOUR
  return (open >= local ? open : open + 24 * HOUR) - 6 * HOUR
}

/** A saved record is used only when every part of it makes sense; a damaged one must not restart from the first day. */
function validState(s) {
  if (!s || typeof s !== 'object' || s.v !== 1 || !Array.isArray(s.log)) return null
  for (const k of KINDS) {
    const c = s[k]
    if (!c || typeof c.on !== 'boolean' || !Number.isFinite(c.lastAt) || !EVERY_HOURS.includes(c.everyH)) return null
    if (c.sending !== null && (typeof c.sending !== 'object' || !isIso(c.sending.day))) return null
  }
  if (!isIso(s.grid.next) || !validHours(s.hours)) return null
  if (s.fuel.lastKey !== null && typeof s.fuel.lastKey !== 'string') return null
  return s
}

function createAutoPost({ file, capture, post, page, keepImage = () => {}, now = () => Date.now(), notify = () => {}, log = () => {} }) {
  const bak = file + '.bak'
  const read = (f) => { try { return validState(JSON.parse(fs.readFileSync(f, 'utf8'))) } catch { return null } }

  let damaged = false
  const load = () => {
    const main = read(file)
    if (main) return main
    const older = read(bak)
    if (!older && !fs.existsSync(file) && !fs.existsSync(bak)) return blank()
    // The newest record is unreadable. The copy behind it can be one post old, so nothing goes out on its word alone.
    damaged = true
    const s = older ?? blank()
    s.grid.on = false
    s.fuel.on = false
    return s
  }
  const state = load()

  /** Throws when the disk refuses: a post whose record cannot be kept is not made. */
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1), 'utf8')
    if (!damaged && fs.existsSync(file)) fs.copyFileSync(file, bak)
    fs.renameSync(tmp, file)
    damaged = false
  }

  // in memory only: when to look again, and what the last look found
  const look = { grid: { retryAt: 0, note: null }, fuel: { retryAt: 0, note: null } }
  const told = new Set()
  let busy = null

  const tell = (kind, key, text) => {
    const id = `${kind}|${key}`
    if (told.has(id)) return
    told.add(id)
    notify(text)
  }
  const setNote = (kind, level, code, text) => { look[kind].note = { level, code, text, at: now() } }

  const postedDay = (kind, day) => state.log.some((e) => e.kind === kind && e.day === day)
  /** The next grid day that is not already in the record. */
  const afterDay = (day) => { let d = addDays(day, 1); while (postedDay('grid', d)) d = addDays(d, 1); return d }

  const unsure = (kind) => state[kind].sending !== null && busy !== kind

  /** When this card may next go out, ignoring whether it will be ready; null when it cannot. */
  const dueAt = (kind) => {
    const c = state[kind]
    if (!c.on || unsure(kind)) return null
    let at = Math.max(c.lastAt ? c.lastAt + c.everyH * HOUR : 0, look[kind].retryAt)
    // an energy day ends at midnight in Dhaka; its report cannot exist before that
    if (kind === 'grid') at = Math.max(at, Date.parse(addDays(c.next, 1) + 'T00:00:00Z') - 6 * HOUR)
    return intoHours(Math.max(at, state.hours.on ? now() : 0), state.hours)
  }
  const isDue = (kind) => { const at = dueAt(kind); return at !== null && at <= now() }
  const due = () => !busy && KINDS.some(isDue)

  const problem = (kind, res) => {
    const day = kind === 'grid' ? state.grid.next : dhakaDay(now())
    if (res.why === 'signed-out') {
      setNote(kind, 'act', 'signed-out', 'Sign in to esbpowerline.com so the card can be fetched.')
      tell(kind, 'signed-out', 'Auto-post is waiting: sign in to esbpowerline.com in the Studio.')
    } else if (res.why === 'not-ready') {
      const stuck = kind === 'grid' && day <= addDays(dhakaDay(now()), -STUCK_DAYS)
      const act = stuck || res.act === true
      setNote(kind, act ? 'act' : 'wait', 'not-ready', res.detail)
      if (act) tell(kind, `stuck|${stuck ? day : res.detail}`, res.detail)
    } else {
      setNote(kind, 'act', res.why || 'failed', res.detail)
      tell(kind, `${res.why}|${day}`, `Auto-post could not send a card: ${res.detail}`)
    }
  }

  async function runKind(kind, cookies) {
    const c = state[kind]
    const today = dhakaDay(now())
    const day = kind === 'grid' ? c.next : today
    look[kind].retryAt = now() + RETRY_MS

    if (!page()) return problem(kind, { why: 'no-page', detail: 'No Facebook Page is connected.' })
    if (!cookies || !cookies.length) return problem(kind, { why: 'signed-out' })

    const shot = await capture({ kind, day, cookies })
    if (!shot.ok) return problem(kind, shot)
    if (shot.day !== day) return problem(kind, { why: 'failed', detail: `The site returned the card for ${shot.day}, not ${day}.` })
    if (kind === 'fuel') {
      if (!shot.key) return problem(kind, { why: 'failed', detail: 'The settlement date could not be read from the site.' })
      if (shot.key === c.lastKey) { setNote(kind, 'wait', 'same', 'No new settlement since the last card.'); return }
    }
    // the editor may have switched it off, or moved the day, while the card was being drawn
    if (!c.on || (kind === 'grid' && (c.next !== day || postedDay('grid', day)))) return
    const res = await send(kind, shot)
    if (!res.ok && res.sent !== 'unsure') problem(kind, { why: res.why, detail: res.error })
  }

  /** Record the intent, send the picture, record the answer. The one way anything reaches the Page. */
  async function send(kind, shot) {
    const c = state[kind]
    const day = shot.day
    c.sending = { day, key: shot.key ?? null, at: now() }
    try { save() } catch (e) {
      c.sending = null
      log('autopost-save', e)
      return { ok: false, sent: 'no', why: 'failed', error: 'The record of posted cards could not be saved, so nothing was sent.' }
    }
    // the picture kept for the history; the post does not depend on it
    try { keepImage(imageId(kind, c.sending), shot.bytes) } catch (e) { log('autopost-image', e) }

    let res
    try { res = await post({ name: shot.name, bytes: shot.bytes }) } catch (e) { log('autopost-post', e); res = { ok: false, sent: 'unsure', error: 'Facebook did not answer.' } }

    if (res.ok) {
      settle(kind, true, res.postId ?? null)
      return { ok: true }
    }
    if (res.sent === 'no') {
      c.sending = null
      save()
      return { ok: false, sent: 'no', why: 'facebook', error: res.error }
    }
    tell(kind, `unsure|${day}`, 'Auto-post needs you: check whether the last card reached the Page.')
    return { ok: false, sent: 'unsure', error: "Facebook's answer never came back. Look at the Page, then say whether the card is there." }
  }

  /** The card in hand is finished with: on the Page (move on, start the 12 hours) or not (it goes again at the next look). */
  function settle(kind, posted, postId) {
    const c = state[kind]
    const s = c.sending
    if (!s) return
    if (posted) {
      const newerFuel = state.log.some((e) => e.kind === 'fuel' && e.day > s.day)
      c.lastAt = s.at
      state.log = [...state.log, { kind, day: s.day, at: s.at, postId }].slice(-KEEP_LOG)
      // an older day posted by hand must not make the newest settlement look new again
      if (kind === 'fuel') { if (!newerFuel) c.lastKey = s.key }
      else if (postedDay('grid', c.next)) c.next = afterDay(c.next)
    }
    c.sending = null
    look[kind].retryAt = 0
    look[kind].note = null
    save()
  }

  async function run(cookies) {
    if (busy) return status()
    for (const kind of KINDS) {
      if (!isDue(kind)) continue
      busy = kind
      try { await runKind(kind, cookies) } catch (e) {
        log('autopost', e)
        problem(kind, { why: 'failed', detail: 'Something went wrong while making the card.' })
      } finally { busy = null }
    }
    return status()
  }

  // the last card drawn for the editor, so "Post now" sends the very picture that was looked at
  let shown = null

  /** Draw a card exactly as it would go out, and send nothing. Grid: any day that has ended; fuel: today's or any day before it. */
  async function preview(kind, cookies, wanted) {
    if (!KINDS.includes(kind)) return { ok: false, detail: 'Unknown card.' }
    const today = dhakaDay(now())
    const day = wanted ?? (kind === 'fuel' ? today : state.grid.next)
    if (!isIso(day) || day > today || (kind === 'grid' && day === today)) return { ok: false, detail: 'That day has not ended yet.' }
    if (busy) return { ok: false, busy: true, detail: 'Another card is being made right now.' }
    if (!cookies || !cookies.length) return { ok: false, signedOut: true, detail: 'Sign in to esbpowerline.com first.' }
    busy = 'preview'
    try {
      const shot = await capture({ kind, day, cookies, preview: true, past: kind === 'fuel' && day < today })
      if (!shot.ok) return { ok: false, signedOut: shot.why === 'signed-out', detail: shot.detail || 'Sign in to esbpowerline.com first.' }
      shown = { kind, shot, at: now() }
      return { ok: true, name: shot.name, day: shot.day, bytes: shot.bytes, warning: shot.warning ?? null }
    } catch (e) {
      log('autopost-preview', e)
      return { ok: false, detail: 'The card could not be made.' }
    } finally { busy = null }
  }

  /** Post the card on screen now, outside the timer. `approve` asks the editor in a window the page cannot answer. */
  async function postNow(kind, day, approve) {
    const no = (error) => ({ ok: false, error, status: status() })
    if (!KINDS.includes(kind) || !isIso(day)) return no('Unknown card.')
    if (busy) return no('Another card is being made right now. Try again in a minute.')
    if (unsure(kind)) return no('First say whether the last card is on the Page.')
    if (!page()) return no('No Facebook Page is connected.')
    if (!shown || shown.kind !== kind || shown.shot.day !== day || now() - shown.at > SHOWN_MS) return no('Make the card again first, so you post the picture you have seen.')
    const { shot } = shown
    if (shot.warning) return no(shot.warning)
    if (postedDay(kind, day) && (kind === 'grid' || day < dhakaDay(now()) || shot.key === state.fuel.lastKey)) return no('This card is already posted.')
    busy = kind
    try {
      if (!(await approve({ kind, day, page: page().name }))) return { ok: false, cancelled: true, status: status() }
      // the question can stay open for hours; a card from before midnight is not today's any more
      if (now() - shown.at > SHOWN_MS) { busy = null; return no('That took a while. Make the card again, then post it.') }
      const res = await send(kind, shot)
      if (res.ok) shown = null
      busy = null
      return res.ok ? { ok: true, status: status() } : no(res.error)
    } catch (e) {
      log('autopost-now', e)
      busy = null
      return no('Something went wrong while posting. Look at the Page before trying again.')
    } finally { busy = null }
  }

  const imageId = (kind, e) => `${kind}-${e.day}-${e.at}`
  /** Every card that went out from here, newest first. */
  const history = () => state.log.map((e) => ({ id: imageId(e.kind, e), kind: e.kind, day: e.day, at: e.at, postId: e.postId ?? null })).reverse()

  /** Change when cards go out. Anything missing or out of range is refused, never guessed. */
  function setTiming(t) {
    const next = { grid: t?.gridEveryH ?? state.grid.everyH, fuel: t?.fuelEveryH ?? state.fuel.everyH, hours: t?.hours ?? state.hours }
    if (!EVERY_HOURS.includes(next.grid) || !EVERY_HOURS.includes(next.fuel) || !validHours(next.hours)) throw new Error('bad request')
    state.grid.everyH = next.grid
    state.fuel.everyH = next.fuel
    state.hours = { on: next.hours.on, from: next.hours.from, to: next.hours.to }
    save()
    return status()
  }

  /** Go on from this grid day: earlier days that were not posted are left out, days already posted are passed over. */
  function startFrom(day) {
    if (isIso(day) && day < dhakaDay(now()) && !busy && !state.grid.sending && !postedDay('grid', day)) {
      state.grid.next = day
      look.grid.retryAt = 0
      look.grid.note = null
      save()
    }
    return status()
  }

  function setOn(kind, on) {
    if (!KINDS.includes(kind) || typeof on !== 'boolean') throw new Error('bad request')
    state[kind].on = on
    look[kind].retryAt = 0
    look[kind].note = null
    for (const id of [...told]) if (id.startsWith(kind + '|')) told.delete(id)
    save()
    return status()
  }

  /** Leave one grid day out for good. `day` is what the editor saw, so a click that arrives late cannot skip another. */
  function skip(day) {
    if (busy !== 'grid' && !state.grid.sending && day === state.grid.next && state.grid.next < dhakaDay(now())) {
      state.grid.next = afterDay(day)
      look.grid.retryAt = 0
      look.grid.note = null
      save()
    }
    return status()
  }

  function resolve(kind, posted) {
    if (!KINDS.includes(kind) || typeof posted !== 'boolean') throw new Error('bad request')
    if (unsure(kind)) settle(kind, posted, null)
    return status()
  }

  function checkNow() {
    for (const k of KINDS) look[k].retryAt = 0
    return status()
  }

  function status() {
    const t = now()
    const last = (kind) => { const e = [...state.log].reverse().find((x) => x.kind === kind); return e ? { day: e.day, at: e.at } : null }
    const view = (kind) => {
      const c = state[kind]
      return {
        on: c.on,
        everyH: c.everyH,
        last: last(kind),
        dueAt: dueAt(kind),
        unsureDay: unsure(kind) ? c.sending.day : null,
        note: look[kind].note,
        working: busy === kind,
      }
    }
    return {
      page: page()?.name ?? null,
      damaged,
      busy: !!busy,
      now: t,
      today: dhakaDay(t),
      hours: { ...state.hours },
      grid: { ...view('grid'), next: state.grid.next },
      fuel: view('fuel'),
    }
  }

  return { due, run, preview, postNow, history, setTiming, startFrom, setOn, skip, resolve, checkNow, status }
}

module.exports = { createAutoPost, intoHours, dhakaDay, addDays, isIso, EVERY_HOURS, RETRY_MS, FIRST_GRID_DAY }
