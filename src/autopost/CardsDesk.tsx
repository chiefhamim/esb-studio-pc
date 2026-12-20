// Editorial → Cards: the two daily Facebook cards, in the same three columns as the Desk. Left, the calendar of every day
// a card can be made for, the days to come and the days that went out; centre, the card itself, drawn by
// esbpowerline.com and shown exactly as it goes out; right, its state, when it posts by itself and what is on the Page
// now, with the one action pinned at the foot. The rules live in electron/auto-post.cjs.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { AutoPostKind, AutoPostPagePhoto, AutoPostSent, AutoPostStatus } from '../esb'
import { Calendar, Dialog, IconButton, Panel, Select, Switch, Tabs, Toggle, type CalendarRange } from '../ui/controls'
import { Icon } from '../ui/Icon'
import { ColumnHandle, ColumnRail, railClass } from '../ui/SideColumn'
import { useSideColumn } from '../ui/sideColumnState'
import { fmtDateTime, fmtHour, useClockFormat } from '../ui/time'
import {
  addDays, checkAutoPostNow, dayText, gridQueue, hasAutoPost, loadCardDays, madeCard, makeCard, nextCardDay, postCardNow, refreshAutoPost,
  resolveAutoPost, sentImage, setAutoPost, setAutoPostTiming, skipAutoPostDay, startAutoPostFrom, useAutoPost, yearBefore,
} from './autoPost'

const NAME: Record<AutoPostKind, string> = { grid: 'Grid Comparison', fuel: 'Fuel prices' }
const TZ = 'Asia/Dhaka'
const EVERY = [3, 6, 8, 12, 24].map((h) => ({ value: h, label: h === 24 ? 'Once a day' : `Every ${h} hours` }))
const QUEUE_SHOWN = 5
const SENT_SHOWN = 30
/** Where each archive starts; used only while the site's own list of days cannot be read. */
const ARCHIVE_FROM: Record<AutoPostKind, string> = { grid: '2014-01-01', fuel: '2026-09-21' }
const openOut = (url: string) => void window.open(url, '_blank', 'noopener')
const lower = (s: string | null) => (s ?? '').replace('Within', 'within')

function SentThumb({ id }: { id: string }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => { let on = true; void sentImage(id).then((u) => { if (on) setUrl(u) }); return () => { on = false } }, [id])
  return url ? <img className="ac-thumb" src={url} alt="" /> : <span className="ac-thumb none" aria-hidden><Icon name="image" size={14} /></span>
}

interface Sel { kind: AutoPostKind; day: string; id?: string }
interface Trouble { text: string; signedOut: boolean }
interface DeskProps { signedIn: boolean; onSignIn: () => void; onConnectFb: () => void }

export function CardsDesk(props: DeskProps) {
  const status = useAutoPost((s) => s.status)
  useEffect(() => {
    if (!hasAutoPost()) return
    void refreshAutoPost()
    const t = window.setInterval(() => void refreshAutoPost(), 3000)
    return () => window.clearInterval(t)
  }, [])
  if (!hasAutoPost()) return (
    <div className="ac-none" role="main" aria-label="Cards">
      <h2 className="empty-title">Cards need the desktop app</h2>
      <p>The daily cards are fetched from esbpowerline.com as the signed-in editor, which a browser tab cannot do.</p>
    </div>
  )
  if (!status) return <div className="loading"><div className="spinner" />Opening the cards</div>
  return <Desk status={status} {...props} />
}

function Desk({ status, signedIn, onSignIn, onConnectFb }: DeskProps & { status: AutoPostStatus }) {
  const sent = useAutoPost((s) => s.sent)
  const clock = useClockFormat()
  const [kind, setKind] = useState<AutoPostKind>('grid')
  const [picked, setPicked] = useState<Sel | null>(null)
  const [allQueue, setAllQueue] = useState(false)
  const [allSent, setAllSent] = useState(false)
  const [note, setNote] = useState<{ good: boolean; text: string } | null>(null)
  const [posting, setPosting] = useState(false)
  const [asking, setAsking] = useState(false)
  const [skipping, setSkipping] = useState(false)

  const queue = useMemo(() => gridQueue(status, sent, status.now), [status, sent])
  const mine = useMemo(() => sent.filter((e) => e.kind === kind), [sent, kind])
  const when = (ms: number) => fmtDateTime(ms, { clock, tz: TZ })
  const soon = (ms: number | null) => (ms === null ? null : ms <= status.now + 60_000 ? 'Within a minute' : when(ms))

  // ---- which days have a card, as the site's own calendar says
  const days = useAutoPost((s) => s.days[kind])
  const daysError = useAutoPost((s) => s.daysError[kind])
  useEffect(() => { void loadCardDays(kind) }, [kind, signedIn, status.today])
  const range = useMemo<CalendarRange>(() => {
    if (days) return { has: (d) => days.set.has(d), first: days.first, last: days.last }
    const first = ARCHIVE_FROM[kind], last = kind === 'grid' ? addDays(status.today, -1) : status.today
    return { has: (d) => d >= first && d <= last, first, last }
  }, [days, kind, status.today])

  // nothing picked: the next card to go out, else the last one that did
  const sel: Sel = picked?.kind === kind ? picked
    : kind === 'fuel' ? { kind, day: days?.last ?? status.today }
    : queue.length ? { kind, day: queue[0].day }
    : mine.length ? { kind, day: mine[0].day, id: mine[0].id }
    : { kind, day: days?.last ?? addDays(status.today, -1) }
  const past = kind === 'fuel' && sel.day < status.today
  const entry: AutoPostSent | undefined = sel.id ? sent.find((e) => e.id === sel.id) : kind === 'grid' || past ? mine.find((e) => e.day === sel.day) : undefined
  const pick = (s: Sel) => { setPicked(s); setNote(null); setSkipping(false) }

  // ---- the picture: what went out comes from this computer; anything else is made by the site, one at a time, and
  // always for the day on screen now (a day left before its turn is never made)
  const want = entry ? null : `${sel.kind}|${sel.day}`
  const wantRef = useRef<string | null>(null)
  const running = useRef(false)
  const [making, setMaking] = useState<string | null>(null)
  const [troubles, setTroubles] = useState<Record<string, Trouble>>({})
  const failed = useRef(new Set<string>())
  const make = useCallback(async (force: boolean) => {
    if (running.current) return
    running.current = true
    let once = force
    try {
      for (let key = wantRef.current; key; key = wantRef.current) {
        const k = key
        const [cardKind, day] = k.split('|') as [AutoPostKind, string]
        if (!once && (madeCard(cardKind, day) || failed.current.has(k))) break
        setMaking(k)
        const r = await makeCard(cardKind, day).catch(() => ({ ok: false as const, busy: false, signedOut: false, detail: 'The card could not be made.' }))
        if (!r.ok && r.busy) { await new Promise((f) => window.setTimeout(f, 1500)); continue }
        if (r.ok) failed.current.delete(k); else failed.current.add(k)
        setTroubles((t) => { const n = { ...t }; if (r.ok) delete n[k]; else n[k] = { text: r.detail, signedOut: !!r.signedOut }; return n })
        once = false
      }
    } finally { running.current = false; setMaking(null) }
  }, [])
  // a new day, or a sign-in, is a fresh start for the one on screen
  useEffect(() => {
    wantRef.current = want
    if (want) { failed.current.delete(want); void make(false) }
    return () => { wantRef.current = null }
  }, [want, signedIn, make])

  const card = entry ? null : madeCard(sel.kind, sel.day)
  const trouble = want ? troubles[want] : undefined
  const busyHere = making !== null && making === want
  const [old, setOld] = useState<{ id: string; url: string | null } | null>(null)
  const entryId = entry?.id
  useEffect(() => {
    if (!entryId) return
    let on = true
    void sentImage(entryId).then((url) => { if (on) setOld({ id: entryId, url }) })
    return () => { on = false }
  }, [entryId])
  const shownUrl = entry ? (old?.id === entry.id ? old.url : null) : card?.url ?? null
  const noPicture = !!entry && old?.id === entry.id && !old.url

  // ---- what is on the Page itself, whoever posted it
  const page = status.page
  const [photos, setPhotos] = useState<{ list: AutoPostPagePhoto[]; error: string | null; busy: boolean }>({ list: [], error: null, busy: false })
  const loadPhotos = useCallback(async () => {
    const r = await window.esb?.autoPostPagePhotos?.().catch(() => null)
    setPhotos(r?.ok ? { list: r.photos, error: null, busy: false } : { list: [], error: r ? r.error : 'Facebook could not be read.', busy: false })
  }, [])
  const rereadPhotos = () => { setPhotos((p) => ({ ...p, busy: true })); void loadPhotos() }
  useEffect(() => { if (page) void loadPhotos() }, [page, loadPhotos])

  const post = async () => {
    setAsking(false)
    setPosting(true)
    setNote(null)
    try {
      const r = await postCardNow(sel.kind, sel.day)
      if (r.ok) {
        setPicked({ kind: sel.kind, day: sel.day, id: useAutoPost.getState().sent.find((e) => e.kind === sel.kind && e.day === sel.day)?.id })
        setNote({ good: true, text: `The ${NAME[sel.kind]} card for ${dayText(sel.day)} is on the Page.` })
        rereadPhotos()
      } else setNote({ good: false, text: r.error ?? 'The card was not posted.' })
    } finally { setPosting(false) }
  }
  const save = async () => {
    const bytes = card ? card.bytes : entry ? await window.esb?.autoPostImage?.(entry.id) : null
    if (bytes) await window.esb?.saveImage(card ? card.name : `ESB_${sel.kind === 'grid' ? 'YoY_Card' : 'Fuel_Prices'}_${sel.day}.jpg`, new Uint8Array(bytes))
  }

  const c = status[kind]
  const isNext = kind === 'grid' && sel.day === status.grid.next && !entry
  const expected = entry || kind === 'fuel' ? null : queue.find((q) => q.day === sel.day)?.at ?? null
  const [title, line] = entry ? ['Posted', when(entry.at)]
    : past ? ['Not posted', "Only today's card goes out by itself"]
    : kind === 'grid' && sel.day < status.grid.next ? ['Not in the queue', 'Post it now, or start the queue from this day']
    : !c.on ? [isNext ? 'First in line' : 'Not posted', 'Automatic posting is off']
    : kind === 'fuel' ? ["Today's card", 'Goes out when there is a new settlement']
    : expected ? ['In the queue', `Goes out ${lower(soon(expected))}`] : ['In the queue', 'Waiting for you']
  const warning = card?.warning ?? null
  const canPost = !!card && !warning && !!page && !posting && !busyHere && !c.unsureDay
  const postTip = !page ? 'Connect a Facebook Page first' : c.unsureDay ? 'First say whether the last card is on the Page' : warning ?? (card ? 'Post this card to the Page now. You are asked once more.' : 'The card is not made yet')
  const autoLine = (k: AutoPostKind) => {
    const a = status[k]
    if (a.working) return 'Making the card now'
    if (!a.on) return `Off. When switched on, ${k === 'grid' ? dayText(status.grid.next) : "today's card"} goes out first.`
    if (a.dueAt === null) return 'Waiting for you'
    return k === 'grid' ? `Next: ${dayText(status.grid.next)}, ${lower(soon(a.dueAt))}` : `Looks for a new settlement ${lower(soon(a.dueAt))}`
  }
  const before = nextCardDay(range, sel.day, -1), after = nextCardDay(range, sel.day, 1)
  const go = (day: string) => pick({ kind, day })
  const sentDays = useMemo(() => new Set(mine.map((e) => e.day)), [mine])
  const inMonth = (y: number, m: number) => {
    const n = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(), pre = `${y}-${String(m + 1).padStart(2, '0')}-`
    let held = 0
    for (let d = 1; d <= n; d++) if (range.has(pre + String(d).padStart(2, '0'))) held++
    return `${held} of ${n} days`
  }

  // ---- the columns: the Desk's own, resized and folded the same way
  const ref = useRef<HTMLDivElement>(null)
  const left = useSideColumn('cards/left', 'left', { def: 312, min: 264, max: 420 })
  const right = useSideColumn('cards/right', 'right', { def: 340, min: 280, max: 460 })
  const live = (k: 'l' | 'r') => (v: number) => ref.current?.style.setProperty(`--ac-${k}-px`, v + 'px')
  const root = () => ref.current?.closest<HTMLElement>('.editorial-workspace') ?? null
  const reveal = (id: string) => requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('esb:open-panel', { detail: id })))
  const pickKind = (k: AutoPostKind) => { setKind(k); setNote(null); setSkipping(false) }

  return (
    <div ref={ref} className="ac side-cols" role="main" aria-label="Cards" style={{ '--ac-l-px': left.px + 'px', '--ac-r-px': right.px + 'px' } as CSSProperties}>
      <aside className={'left ac-list' + railClass(left)} aria-label="Days">
        <Tabs<AutoPostKind> value={kind} onChange={pickKind} options={[{ value: 'grid', icon: 'grid', label: 'Grid Comparison', short: 'Grid' }, { value: 'fuel', icon: 'droplet', label: 'Fuel prices', short: 'Fuel' }]} />
        <div className="scroll ed-src-scroll">
          <Panel id="cards-day" title="Day" icon="calendar" accordion={false}>
            <Calendar key={kind} value={sel.day} onChange={go} only={range} mark={(d) => (sentDays.has(d) ? 'posted' : undefined)} foot={({ y, m }) => (
              <>
                <span>{days ? inMonth(y, m) : daysError ? 'Days not checked' : 'Reading the archive'}</span>
                <button type="button" className="chip" disabled={sel.day === range.last} onClick={() => go(range.last)}>Latest</button>
              </>
            )} />
            {daysError && !days ? <p className="ac-fine">{daysError} Days without a card are not greyed out.</p>
              : <p className="ac-fine">{kind === 'grid' ? 'A day can be picked when it and the same day a year earlier are in the archive.' : 'A day can be picked when its pump prices and world settlements are in the archive.'}</p>}
          </Panel>
          {kind === 'grid' && (
            <Panel id="cards-queue" title="To post" icon="clock" accordion={false} actions={<span className="es-count">{queue.length}</span>}>
              {!queue.length ? <p className="ac-fine">Every day up to yesterday is posted.</p> : (
                <div className="ac-rows">
                  {(allQueue ? queue : queue.slice(0, QUEUE_SHOWN)).map((q, i) => (
                    <button key={q.day} type="button" className={'ac-row' + (!entry && sel.day === q.day ? ' on' : '')} aria-pressed={!entry && sel.day === q.day} onClick={() => go(q.day)}>
                      <b>{dayText(q.day)}</b><i>{q.at !== null ? soon(q.at) : i ? 'Waiting' : c.on ? 'Waiting for you' : 'First in line'}</i>
                    </button>
                  ))}
                </div>
              )}
              {queue.length > QUEUE_SHOWN && <button type="button" className="btn ac-wide" onClick={() => setAllQueue((v) => !v)}>{allQueue ? 'Show fewer' : `Show ${queue.length - QUEUE_SHOWN} more`}</button>}
            </Panel>
          )}
          <Panel id="cards-sent" title="Posted" icon="check" accordion={false} actions={<span className="es-count">{mine.length}</span>}>
            {!mine.length ? <p className="ac-fine">Cards posted from this computer appear here with their picture.</p> : (
              <div className="ac-rows">
                {mine.slice(0, allSent ? 400 : SENT_SHOWN).map((e) => (
                  <button key={e.id} type="button" className={'ac-row sent' + (entry?.id === e.id ? ' on' : '')} aria-pressed={entry?.id === e.id} onClick={() => pick({ kind, day: e.day, id: e.id })}>
                    <SentThumb id={e.id} /><span><b>{dayText(e.day)}</b><i>{when(e.at)}</i></span>
                  </button>
                ))}
              </div>
            )}
            {mine.length > SENT_SHOWN && <button type="button" className="btn ac-wide" onClick={() => setAllSent((v) => !v)}>{allSent ? 'Show fewer' : 'Show more'}</button>}
          </Panel>
        </div>
        <ColumnRail col={left} label="Days" items={[
          { id: 'grid', icon: 'grid', label: 'Grid Comparison', on: kind === 'grid', onClick: () => pickKind('grid') },
          { id: 'fuel', icon: 'droplet', label: 'Fuel prices', on: kind === 'fuel', onClick: () => pickKind('fuel') },
          { id: 'day', icon: 'calendar', label: 'Day', onClick: () => reveal('cards-day') },
          { id: 'sent', icon: 'check', label: 'Posted', onClick: () => reveal('cards-sent') },
        ]} />
        <ColumnHandle col={left} label="Resize the days column" root={root} apply={live('l')} />
      </aside>

      <section className="ac-stage" aria-label="Card">
        <header className="ac-bar">
          <span className="ac-bar-side" />
          <div className="ac-nav">
            <IconButton icon="chevLeft" tip={before ? `Back to ${dayText(before)}` : 'No earlier card'} disabled={!before} onClick={() => before && go(before)} />
            <div className="ac-title"><h2>{dayText(sel.day)}</h2>{kind === 'grid' && <span>with {dayText(yearBefore(sel.day))}</span>}</div>
            <IconButton icon="chevRight" tip={after ? `On to ${dayText(after)}` : 'No later card'} disabled={!after} onClick={() => after && go(after)} />
          </div>
          <span className="ac-bar-side end">
            {card && <IconButton icon="refresh" tip="Fetch the card from the site again" disabled={making !== null} className={busyHere ? 'spin' : ''} onClick={() => { setNote(null); void make(true) }} />}
            <button type="button" className="btn ac-save" disabled={!shownUrl} data-tip="Save the picture on this computer" aria-label="Save picture" onClick={() => void save()}><Icon name="download" size={15} /><span>Save picture</span></button>
          </span>
        </header>
        <div className="ac-view">
          {shownUrl ? <img className="ac-card" src={shownUrl} alt={`${NAME[kind]} card for ${dayText(sel.day)}`} /> : (
            <div className="ac-card ac-empty">
              {trouble && !busyHere ? (
                <>
                  <Icon name={trouble.signedOut ? 'user' : 'alert'} size={18} /><p>{trouble.text}</p>
                  {trouble.signedOut ? <button type="button" className="btn primary" onClick={onSignIn}>Sign in</button> : <button type="button" className="btn" onClick={() => void make(true)}><Icon name="refresh" size={14} /><span>Try again</span></button>}
                </>
              ) : noPicture ? <><Icon name="image" size={18} /><p>The picture of this card is not on this computer.</p></>
                : <><span className="spinner" aria-hidden /><p>{entry ? 'Opening the picture' : 'Making the card on esbpowerline.com'}</p></>}
            </div>
          )}
        </div>
      </section>

      <aside className={'right ed-side ac-side' + railClass(right)} aria-label="Posting">
        <ColumnHandle col={right} label="Resize the posting column" root={root} apply={live('r')} foldHost=":scope > .es-scroll" />
        <ColumnRail col={right} label="Posting" items={[
          { id: 'auto', icon: 'activity', label: 'Automatic posting', onClick: () => reveal('cards-auto') },
          { id: 'hours', icon: 'clock', label: 'Posting hours', onClick: () => reveal('cards-hours') },
          { id: 'page', icon: 'photos', label: 'On the Page now', onClick: () => reveal('cards-page') },
        ]} actions={entry ? [] : [{ id: 'post', icon: 'send', label: 'Post now', primary: true, disabled: !canPost, onClick: () => void post() }]} />
        <div className="scroll es-scroll">
          <div className="es-status"><div className="es-status-t"><h3>{title}</h3><p>{line}</p></div></div>
          {status.damaged && <div className="callout warn" role="alert"><Icon name="alert" size={15} /><span>The record of posted cards was damaged, so both switches are off. Compare the next day with the Page before switching on again.</span></div>}
          <Panel id="cards-auto" title="Automatic posting" icon="activity" accordion={false}>
            {(['grid', 'fuel'] as const).map((k) => {
              const a = status[k]
              return (
                <div className="ac-auto" data-kind={k} key={k}>
                  <div className="ac-auto-head"><b>{NAME[k]}</b><Toggle checked={a.on} disabled={!a.on && !page} label={`Post ${NAME[k]} by itself`} onChange={(v) => void setAutoPost(k, v)} /></div>
                  <p className="ac-fine">{autoLine(k)}</p>
                  <Select<number> value={a.everyH} options={EVERY} title={`How often ${NAME[k]} may post`} onChange={(v) => void setAutoPostTiming(k === 'grid' ? { gridEveryH: v } : { fuelEveryH: v })} />
                  {a.unsureDay && (
                    <div className="callout warn ac-ask" role="alert"><Icon name="alert" size={15} />
                      <div>
                        <span>The {dayText(a.unsureDay)} card was sent, but Facebook's answer never came back. Is it on the Page?</span>
                        <div className="row"><button type="button" className="btn sm" onClick={() => void resolveAutoPost(k, true)}>Yes, it is there</button><button type="button" className="btn sm" onClick={() => void resolveAutoPost(k, false)}>No, it is not</button></div>
                      </div>
                    </div>
                  )}
                  {a.on && !a.unsureDay && a.note && <div className={'callout ' + (a.note.level === 'act' ? 'warn' : 'note')} role={a.note.level === 'act' ? 'alert' : undefined}><Icon name={a.note.level === 'act' ? 'alert' : 'clock'} size={15} /><span>{a.note.text}</span></div>}
                </div>
              )
            })}
            {(status.grid.on || status.fuel.on) && <button type="button" className="btn ac-wide" disabled={status.busy} onClick={() => void checkAutoPostNow()}><Icon name="refresh" size={14} /><span>Check now</span></button>}
            <p className="ac-fine">Pictures go out with no caption, while the Studio is open. Switch it on on one computer only: each keeps its own record.</p>
          </Panel>
          <Panel id="cards-hours" title="Posting hours" icon="clock" accordion={false}>
            <Switch checked={status.hours.on} label="Only between these hours" onChange={(on) => void setAutoPostTiming({ hours: { ...status.hours, on } })} />
            <div className="ac-hours">
              {(['from', 'to'] as const).map((side) => (
                <Select<number> key={side} value={status.hours[side]} title={side === 'from' ? 'From' : 'To'}
                  options={Array.from({ length: 24 }, (_, h) => ({ value: h, label: fmtHour(h, clock) })).filter((o) => o.value !== status.hours[side === 'from' ? 'to' : 'from'])}
                  onChange={(h) => void setAutoPostTiming({ hours: { ...status.hours, [side]: h } })} />
              ))}
            </div>
            <p className="ac-fine">{status.hours.on ? 'Dhaka time. A card due outside these hours waits until they open.' : 'Off: a card goes out whenever it is due, day or night.'}</p>
          </Panel>
          <Panel id="cards-page" title="On the Page now" icon="photos" accordion={false} actions={page ? <IconButton icon="refresh" tip="Read the Page again" size={14} disabled={photos.busy} className={photos.busy ? 'spin' : ''} onClick={rereadPhotos} /> : undefined}>
            {!page ? <><p className="ac-fine">No Facebook Page is connected on this computer.</p><button type="button" className="btn ac-wide" onClick={onConnectFb}><Icon name="link" size={14} /><span>Connect a Page</span></button></> : (
              <>
                <p className="ac-fine">The newest pictures on {page}, whoever posted them.</p>
                {photos.error && <div className="callout warn" role="alert"><Icon name="alert" size={15} /><span>{photos.error}</span></div>}
                {photos.list.length > 0 && (
                  <div className="ac-photos">
                    {photos.list.map((p) => (
                      <button key={p.id} type="button" disabled={!p.link} data-tip={p.at ? when(p.at) : 'Open on Facebook'} aria-label={p.at ? `Picture posted ${when(p.at)}` : 'Picture on the Page'} onClick={() => { if (p.link) openOut(p.link) }}><img src={p.image} alt="" loading="lazy" /></button>
                    ))}
                  </div>
                )}
              </>
            )}
          </Panel>
        </div>
        <footer className="es-foot">
          {(note || warning || (trouble && card)) && <div className={'callout ' + (note?.good ? 'good' : 'warn')} role={note?.good ? 'status' : 'alert'}><Icon name={note?.good ? 'check' : 'alert'} size={15} /><span>{note?.text ?? warning ?? trouble?.text}</span></div>}
          {entry ? (entry.postId && <button type="button" className="btn primary es-publish" onClick={() => openOut(`https://www.facebook.com/${entry.postId}`)}><Icon name="externalLink" size={15} /><span>Open on Facebook</span></button>)
            : <button type="button" className="btn primary es-publish" disabled={!canPost} data-tip={postTip} data-tip-pos="top" onClick={() => setAsking(true)}><Icon name="send" size={15} /><span>{posting ? 'Posting' : 'Post now'}</span></button>}
          {isNext && !c.unsureDay && (skipping ? (
            <div className="ac-two">
              <button type="button" className="btn danger" onClick={() => { setSkipping(false); setPicked(null); void skipAutoPostDay(sel.day) }}>Skip {dayText(sel.day)}</button>
              <button type="button" className="btn" onClick={() => setSkipping(false)}>Keep it</button>
            </div>
          ) : <button type="button" className="btn ac-wide" data-tip="Leave this day out and go on with the one after it" data-tip-pos="top" onClick={() => setSkipping(true)}>Skip this day</button>)}
          {kind === 'grid' && !entry && !isNext && !c.unsureDay && <button type="button" className="btn ac-wide" data-tip="The queue goes on from this day; earlier days that are not posted are left out" data-tip-pos="top" onClick={() => void startAutoPostFrom(sel.day)}>Start the queue from this day</button>}
        </footer>
      </aside>

      {asking && card && canPost && (
        <Dialog title={`Post to ${page}?`} width={460} onClose={() => setAsking(false)} footer={<>
          <div className="spacer" />
          <button type="button" className="btn" autoFocus onClick={() => setAsking(false)}>Cancel</button>
          <button type="button" className="btn primary" onClick={() => void post()}><Icon name="send" size={15} /><span>Post now</span></button>
        </>}>
          <div className="ac-ask">
            <img src={card.url} alt="" />
            <div>
              <strong>{NAME[sel.kind]}</strong>
              <span>{dayText(sel.day)}</span>
              <p>Goes to the Facebook Page right away as a picture, with no caption. Everyone who follows the Page can see it.</p>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  )
}
