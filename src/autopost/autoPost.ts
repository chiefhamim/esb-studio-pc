// Auto-post, window side: once a minute it asks the main process whether a card is due and, only then, renews the
// editor's sign-in and hands it over. The rules, the record of what went out and the posting live in
// electron/auto-post.cjs; nothing here can post by itself. The desk is Editorial → Cards (CardsDesk.tsx).
import { create } from 'zustand'
import type { AutoPostCard, AutoPostHours, AutoPostKind, AutoPostSent, AutoPostStatus } from '../esb'
import { ensureFreshSession, getStoredStaffSession, initStaffSession, siteSessionCookies } from '../editorial/siteApi'

const TICK_MS = 60_000

/** `openCards` asks Editorial to show its Cards view; Editorial clears it when it has. */
export const useAutoPost = create<{ status: AutoPostStatus | null; sent: AutoPostSent[]; openCards: boolean; days: Partial<Record<AutoPostKind, CardDays>>; daysError: Partial<Record<AutoPostKind, string | null>> }>(() => ({ status: null, sent: [], openCards: false, days: {}, daysError: {} }))

/** Auto-post exists only in the desktop app; a browser preview has no way to open the site as the editor. */
export const hasAutoPost = () => typeof window !== 'undefined' && !!window.esb?.autoPostRun

let lastSent = ''
async function put(status: AutoPostStatus | undefined) {
  if (!status) return
  useAutoPost.setState({ status })
  const mark = `${status.grid.last?.at ?? 0}|${status.fuel.last?.at ?? 0}`
  if (mark === lastSent) return
  const sent = await window.esb?.autoPostHistory?.()
  if (sent) { lastSent = mark; useAutoPost.setState({ sent }) }
}

async function cookies() {
  await initStaffSession()
  const fresh = await ensureFreshSession(getStoredStaffSession())
  return fresh ? siteSessionCookies(fresh) : []
}

export async function refreshAutoPost() { await put(await window.esb?.autoPostStatus?.()) }

let ticking = false
export async function tickAutoPost() {
  const esb = window.esb
  if (ticking || !esb?.autoPostRun || !navigator.onLine) return
  ticking = true
  try {
    if (await esb.autoPostDue?.()) {
      const c = await cookies()
      const running = esb.autoPostRun(c)
      void refreshAutoPost()
      await put(await running)
    } else await refreshAutoPost()
  } catch { /* the main process logs its own errors; the next minute looks again */ } finally { ticking = false }
}

let timer = 0
export function startAutoPost() {
  if (timer || !hasAutoPost()) return
  timer = window.setInterval(() => void tickAutoPost(), TICK_MS)
  void refreshAutoPost()
}

export async function setAutoPost(kind: AutoPostKind, on: boolean) { await put(await window.esb?.autoPostSet?.(kind, on)) }
export async function skipAutoPostDay(day: string) { await put(await window.esb?.autoPostSkip?.(day)) }
export async function startAutoPostFrom(day: string) { await put(await window.esb?.autoPostStartFrom?.(day)) }
export async function resolveAutoPost(kind: AutoPostKind, posted: boolean) { await put(await window.esb?.autoPostResolve?.(kind, posted)) }
export async function setAutoPostTiming(t: { gridEveryH?: number; fuelEveryH?: number; hours?: AutoPostHours }) { await put(await window.esb?.autoPostTiming?.(t)) }
export async function checkAutoPostNow() { await put(await window.esb?.autoPostCheck?.()); await tickAutoPost() }
export async function postCardNow(kind: AutoPostKind, day: string) {
  const r = await window.esb?.autoPostNow?.(kind, day)
  await put(r?.status)
  return r ?? { ok: false, error: 'Only the desktop app can post a card.' }
}

/** The days a card can be made for. */
export interface CardDays { set: Set<string>; first: string; last: string; total: number; at: number }
const DAYS_FRESH_MS = 30 * 60_000
const reading: Partial<Record<AutoPostKind, Promise<void>>> = {}
/** Read which days have a card, at most every half hour unless `force`. */
export function loadCardDays(kind: AutoPostKind, force = false): Promise<void> {
  const held = useAutoPost.getState().days[kind]
  if (!force && held && Date.now() - held.at < DAYS_FRESH_MS) return Promise.resolve()
  return (reading[kind] ??= (async () => {
    const put = (days: CardDays | undefined, error: string | null) => useAutoPost.setState((s) => ({ days: days ? { ...s.days, [kind]: days } : s.days, daysError: { ...s.daysError, [kind]: error } }))
    try {
      const r = await window.esb?.autoPostDays?.(kind, await cookies())
      if (r?.ok && r.days.length) put({ set: new Set(r.days), first: r.days[0], last: r.days[r.days.length - 1], total: r.days.length, at: Date.now() }, null)
      else put(undefined, r && !r.ok ? r.detail : 'The site has no card days.')
    } catch { put(undefined, 'The list of days could not be read from the site.') } finally { delete reading[kind] }
  })())
}
/** The nearest day before (-1) or after (1) `day` that has a card; null when there is none. */
export function nextCardDay(days: { has: (d: string) => boolean; first: string; last: string }, day: string, dir: 1 | -1): string | null {
  const from = dir > 0 ? (day < days.first ? addDays(days.first, -1) : day) : day > days.last ? addDays(days.last, 1) : day
  for (let d = addDays(from, dir); d >= days.first && d <= days.last; d = addDays(d, dir)) if (days.has(d)) return d
  return null
}

export interface MadeCard { day: string; name: string; url: string; bytes: Uint8Array; warning: string | null; at: number }
// the cards made this session, so going back to one is instant; the oldest is let go past a dozen (each is ~2 MB)
const made = new Map<string, MadeCard>()
export const madeCard = (kind: AutoPostKind, day: string) => made.get(`${kind}|${day}`) ?? null
export async function makeCard(kind: AutoPostKind, day: string) {
  const c = await cookies()
  const r = (await window.esb?.autoPostPreview?.(kind, c, day)) ?? { ok: false as const, detail: 'Only the desktop app can make a card.' }
  if (!r.ok) return r
  const key = `${kind}|${day}`
  const bytes = new Uint8Array(r.bytes)
  const old = made.get(key)
  if (old) { URL.revokeObjectURL(old.url); made.delete(key) }
  made.set(key, { day: r.day, name: r.name, bytes, warning: r.warning, at: Date.now(), url: URL.createObjectURL(new Blob([bytes], { type: 'image/png' })) })
  if (made.size > 12) { const [first, card] = made.entries().next().value!; URL.revokeObjectURL(card.url); made.delete(first) }
  return { ok: true as const }
}

const kept = new Map<string, string | null>()
/** The picture that went out, as kept on this computer; null when there is none. */
export async function sentImage(id: string): Promise<string | null> {
  if (kept.has(id)) return kept.get(id)!
  const bytes = await window.esb?.autoPostImage?.(id)
  const url = bytes ? URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' })) : null
  kept.set(id, url)
  return url
}

export const cardNeedsEditor = (c: AutoPostCard) => c.unsureDay !== null || (c.on && c.note?.level === 'act')
export const autoPostNeedsEditor = (s: AutoPostStatus) => s.damaged || cardNeedsEditor(s.grid) || cardNeedsEditor(s.fuel)

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "2026-12-09" → "9 Dec 2026". */
export function dayText(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  return `${d} ${MONTHS[m - 1]} ${y}`
}
export const addDays = (iso: string, n: number) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10)

/** The day a Grid Comparison is set against; 29 February has 28 February, as on the site. */
export const yearBefore = (iso: string) => `${Number(iso.slice(0, 4)) - 1}${iso.slice(4) === '-02-29' ? '-02-28' : iso.slice(4)}`

const HOUR = 3_600_000
/** The same rule as electron/auto-post.cjs `intoHours`; the unit test holds the two together. */
export function intoHours(ms: number, h: AutoPostHours): number {
  if (!h.on) return ms
  const local = ms + 6 * HOUR
  const midnight = Math.floor(local / (24 * HOUR)) * 24 * HOUR
  const at = (local - midnight) / HOUR
  if (h.from < h.to ? at >= h.from && at < h.to : at >= h.from || at < h.to) return ms
  const open = midnight + h.from * HOUR
  return (open >= local ? open : open + 24 * HOUR) - 6 * HOUR
}

export interface QueuedDay { day: string; at: number | null }
/** The grid days still to go out, oldest first, with the time each is expected if every day is complete. */
export function gridQueue(s: AutoPostStatus, sent: AutoPostSent[], now: number): QueuedDay[] {
  const posted = new Set(sent.filter((e) => e.kind === 'grid').map((e) => e.day))
  const out: QueuedDay[] = []
  let at = s.grid.dueAt === null ? null : Math.max(s.grid.dueAt, now)
  for (let d = s.grid.next; d < s.today; d = addDays(d, 1)) {
    if (posted.has(d)) continue
    out.push({ day: d, at })
    if (at !== null) at = intoHours(at + s.grid.everyH * HOUR, s.hours)
  }
  return out
}
