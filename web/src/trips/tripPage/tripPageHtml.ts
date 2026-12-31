import {
  BUDGET_CATEGORIES,
  type PeopleNote,
  type Photo,
  type PlanItem,
  type Stay,
} from '../../lib/api'
import { localToday } from '../../lib/format'
import { BOOKING_LABEL, bookingOfItem, bookingOfStay } from '../booking'
import { tripBudgetForCategory, tripBudgetTotal } from '../budgetModel'
import { coversDay } from '../stayCoverage'
import { buildDayMetas, type DayMeta } from '../tripDays'
import type { PageDay, TripPageData } from './tripPageData'
import { PAGE_CSS, PAGE_SCRIPT } from './tripPageStyle'

// Writes the exported trip page. Two things shape it:
//  - it's one file with nothing outside it, so it opens without internet;
//  - some phones show saved pages with scripts off, so everything (jumping to a
//    day, light/dark, going through photos) works with HTML and CSS alone. The small
//    script only adds marking today, remembering light/dark and keeping your
//    place around the full-screen photos.

export interface FontFace {
  family: string
  range: string
  src: string // data: URI
}

export interface RenderInput {
  fonts: FontFace[]
  // The photos that made it in, per day id, in the day's order.
  photos: Map<string, Photo[]>
  // The images there are bytes for: photo ids, 'cover-<trip id>' and 'note-<id>'.
  images: Set<string>
  now: Date
  // Open on a list of the trips instead of straight on the first one.
  all?: boolean
}

// esc makes text safe inside HTML, in content and in quoted attributes.
export function esc(text: string): string {
  return text
    .replaceAll('\u0000', '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

// Images are written as marks and swapped for their bytes at the end, so the
// page's text never has to hold them. esc drops the mark character, so no text
// from the trip can pass for one.
const image = (id: string) => `\u0000${id}\u0000`

export function splitAtImages(html: string): { text: string; image?: string }[] {
  return html.split('\u0000').map((part, i) => (i % 2 ? { text: '', image: part } : { text: part }))
}

// webLink returns a link only when it's an ordinary web address.
function webLink(url: string | undefined): string {
  try {
    const u = new URL((url ?? '').trim())
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : ''
  } catch {
    return ''
  }
}

function dateOf(iso: string): Date {
  return new Date(`${iso}T12:00:00`)
}
const fmtDate = (iso: string, o: Intl.DateTimeFormatOptions) =>
  dateOf(iso).toLocaleDateString('en-GB', o)

// dateRange renders "10–14 June 2026", collapsing a shared month or year.
export function dateRange(start: string, end: string): string {
  const long: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'long', year: 'numeric' }
  if (start === end) return fmtDate(start, long)
  if (start.slice(0, 7) === end.slice(0, 7)) {
    return `${dateOf(start).getDate()}–${fmtDate(end, long)}`
  }
  const from = start.slice(0, 4) === end.slice(0, 4) ? { ...long, year: undefined } : long
  return `${fmtDate(start, from)} – ${fmtDate(end, long)}`
}

function moneyIn(currency: string): (n: number) => string {
  return (n) => {
    const digits = Math.abs(n - Math.round(n)) < 0.005 ? 0 : 2
    const opts = { minimumFractionDigits: digits, maximumFractionDigits: digits }
    try {
      return n.toLocaleString('en-US', { style: 'currency', currency: currency || 'EUR', ...opts })
    } catch {
      return `${currency} ${n.toLocaleString('en-US', opts)}`
    }
  }
}

function currencySign(currency: string): string {
  try {
    const parts = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currency || 'EUR',
      currencyDisplay: 'narrowSymbol',
    }).formatToParts(0)
    return esc(parts.find((p) => p.type === 'currency')?.value ?? '€')
  } catch {
    return '€'
  }
}

const dots = (parts: (string | false | undefined)[]) => parts.filter(Boolean).join(' · ')

function mapLink(place: string): string {
  if (!place.trim()) return ''
  const url = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place.trim())}`
  return `<a class="pin" href="${esc(url)}" target="_blank" rel="noopener" aria-label="Open ${esc(place)} in maps"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.5C5 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg></a>`
}

const linkTo = (url: string | undefined, label: string) => {
  const href = webLink(url)
  return href && `<a href="${esc(href)}" target="_blank" rel="noopener">${label}</a>`
}

type Money = ((n: number) => string) | null

const price = (cost: number | undefined, money: Money) => (money && cost ? esc(money(cost)) : '')

function stayHtml(stay: Stay, money: Money): string {
  const booking = bookingOfStay(stay)
  const sub = dots([
    esc(stay.location?.trim() ?? ''),
    price(stay.cost, money),
    booking !== 'none' && BOOKING_LABEL[booking],
    linkTo(stay.link, 'Booking'),
  ])
  return `<div class="stay"><div><small>Stay</small><b>${esc(stay.name)}</b>${sub && `<span>${sub}</span>`}</div>${mapLink(stay.location || stay.name)}</div>`
}

function itemHtml(item: PlanItem, money: Money): string {
  const booking = bookingOfItem(item)
  const gone = item.status === 'skipped' || item.status === 'cancelled'
  const leg = item.kind === 'transport'
  const route = [item.origin, item.destination].map((p) => p?.trim()).filter(Boolean)
  const sub = dots([
    leg && esc(route.join(' → ')),
    leg && item.arrive_time && `arrives ${esc(item.arrive_time)}`,
    esc(item.location?.trim() ?? ''),
    item.duration && esc(item.duration),
    price(item.cost, money),
    booking !== 'none' && BOOKING_LABEL[booking],
    item.status === 'idea' && 'Idea',
    gone && 'Skipped',
    linkTo(item.link, 'Link'),
  ])
  const note = item.note?.trim()
  // For a journey, the place to find is where it leaves from.
  const place = (leg && item.origin) || item.location || item.destination || ''
  return `<li><time>${esc(item.start_time ?? '')}</time><div><b${gone ? ' class="gone"' : ''}>${esc(item.title)}</b>${sub && `<span>${sub}</span>`}${note ? `<span class="text">${esc(note)}</span>` : ''}</div>${mapLink(place)}</li>`
}

function planHtml(items: PlanItem[], money: Money): string {
  const planned = items
    .filter((i) => !i.unplanned)
    .sort((a, b) => {
      if (!a.start_time !== !b.start_time) return a.start_time ? -1 : 1
      return (a.start_time ?? '').localeCompare(b.start_time ?? '') || a.sort_order - b.sort_order
    })
  return planned.length
    ? `<ol class="plan">${planned.map((i) => itemHtml(i, money)).join('')}</ol>`
    : ''
}

function happenedHtml(items: PlanItem[]): string {
  const chips = items
    .filter((i) => i.unplanned || i.status === 'done' || i.status === 'skipped')
    .sort((a, b) => (a.actual_order ?? a.sort_order) - (b.actual_order ?? b.sort_order))
    .map((i) => {
      const [kind, mark] = i.unplanned
        ? ['new', '+ ']
        : i.status === 'done'
          ? ['done', '✓ ']
          : ['gone', '']
      return `<li class="${kind}">${mark}${esc(i.title)}${kind === 'gone' ? '<i class="sr"> (skipped)</i>' : ''}</li>`
    })
  return chips.length
    ? `<div class="happened"><small>What happened</small><ul>${chips.join('')}</ul></div>`
    : ''
}

// Tapping a photo goes to its #p link, which turns the day's row of photos into
// a full-screen one you swipe through, starting at that photo. Closing goes to
// the #s link of the photo you're on, so its row is back where you are.
function photosHtml(shown: Photo[], total: number, dayNumber: number, at: string): string {
  if (total === 0) return ''
  const tiles = shown.map((p, i) => {
    const caption = p.caption?.trim()
    const name = caption || `Photo ${i + 1} of day ${dayNumber}`
    const id = `${dayNumber}-${i}`
    return `<figure id="${at}p${id}"><a id="${at}s${id}" class="open" href="#${at}p${id}" aria-label="${esc(name)}, full screen"><img src="${image(p.id)}" alt="${esc(name)}" decoding="async"></a>${caption ? `<figcaption>${esc(caption)}</figcaption>` : ''}<a class="shut" href="#${at}s${id}" aria-label="Close"><i>${i + 1} / ${shown.length}</i></a></figure>`
  })
  const count =
    shown.length < total ? `<p class="count">${shown.length} of ${total} photos</p>` : ''
  return `${tiles.length ? `<div class="photos">${tiles.join('')}</div>` : ''}${count}`
}

// at goes before every id of a trip, so trips can share a page.
function dayHtml(
  d: PageDay,
  meta: DayMeta,
  input: RenderInput,
  today: string,
  money: Money,
  at: string,
) {
  const n = meta.index + 1
  const past = meta.date < today
  const stays = d.day.stays
    .filter((s) => coversDay(s, meta.date))
    .map((s) => stayHtml(s, money))
    .join('')
  const plan = planHtml(d.day.plan_items, money)
  const diary = d.voices
    .map(
      (v) =>
        `<div class="diary">${v.name ? `<small>${esc(v.name)}</small>` : ''}<p>${esc(v.text.trim())}</p></div>`,
    )
    .join('')
  const notes = d.day.notes?.trim() ? `<p class="text">${esc(d.day.notes.trim())}</p>` : ''
  const lived =
    photosHtml(input.photos.get(d.day.id) ?? [], d.photos.length, n, at) +
    diary +
    happenedHtml(d.day.plan_items)
  // A day that has been leads with what it was like; a day to come with the plan.
  const body = past
    ? lived +
      stays +
      notes +
      (plan && `<details><summary>See the original plan</summary>${plan}</details>`)
    : stays + notes + plan + lived
  return `<section id="${at}d${n}" class="day"><header style="--c:${meta.color}"><div class="date"><b>${dateOf(meta.date).getDate()}</b><span>${fmtDate(meta.date, { weekday: 'short' })}</span></div><div><h2>${esc(meta.title || `Day ${n}`)}</h2><span>Day ${n} · ${fmtDate(meta.date, { day: 'numeric', month: 'long' })}</span></div></header>${body || '<p class="empty">Nothing planned</p>'}</section>`
}

function moneyHtml({ rollup, days }: TripPageData, money: Money, at: string): string {
  if (!rollup || !money) return ''
  const planned = tripBudgetTotal(rollup, days.length)
  const spent = rollup.trip_total
  const upcoming = rollup.estimated_trip_total ?? 0
  if (!planned && !spent && !upcoming) return ''
  const rows = BUDGET_CATEGORIES.map((c) => {
    const s = rollup.by_category[c] ?? 0
    const p = tripBudgetForCategory(rollup, days.length, c)
    const u = rollup.estimated_by_category?.[c] ?? 0
    if (!s && !p && !u) return ''
    const bar =
      p > 0
        ? `<div class="bar"><i${s > p ? ' class="over"' : ''} style="width:${Math.min(100, (s / p) * 100).toFixed(1)}%"></i></div>`
        : ''
    return `<div class="cat"><div><b>${esc(c)}</b><span>${esc(money(s))}${p > 0 ? ` <i>of ${esc(money(p))}</i>` : ''}</span></div>${bar}${u > 0 ? `<small>${esc(money(u))} still to come</small>` : ''}</div>`
  }).join('')
  const sum = [
    `${money(spent)} spent`,
    upcoming > 0 && `${money(upcoming)} still to come`,
    planned > 0 && `out of ${money(planned)} planned`,
  ]
    .filter(Boolean)
    .join(', ')
  return `<section id="${at}money" class="extra"><h2>Budget</h2><p>${esc(sum)}.</p>${rows}</section>`
}

function peopleHtml(
  notes: PeopleNote[],
  metas: DayMeta[],
  images: Set<string>,
  at: string,
): string {
  if (!notes.length) return ''
  const groups = metas.map((m) => ({ m, notes: notes.filter((n) => n.day_id === m.day?.id) }))
  const cards = groups
    .filter((g) => g.notes.length)
    .map(({ m, notes: list }) => {
      const day = dots([fmtDate(m.date, { day: 'numeric', month: 'long' }), esc(m.title)])
      return `<h3>${day}</h3>${list
        .map((n) => {
          const who = [n.author_name.trim(), n.author_from.trim()].filter(Boolean).join(', ')
          const drawing = images.has(`note-${n.id}`)
            ? `<img src="${image(`note-${n.id}`)}" alt="Drawing${n.author_name.trim() ? ` by ${esc(n.author_name.trim())}` : ''}" decoding="async">`
            : ''
          return `<article>${drawing}${n.body.trim() ? `<p>${esc(n.body.trim())}</p>` : ''}${who ? `<span>${esc(who)}</span>` : ''}</article>`
        })
        .join('')}`
    })
    .join('')
  return (
    cards &&
    `<section id="${at}people" class="extra"><h2>People</h2><p>Notes from people met along the way.</p>${cards}</section>`
  )
}

// SCENE stands in for the cover of a trip without a cover photo.
const SCENE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 270" preserveAspectRatio="xMidYMid slice"><defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f6b26b"/><stop offset=".55" stop-color="#e58b52"/><stop offset="1" stop-color="#b65a3f"/></linearGradient></defs><rect width="390" height="270" fill="url(#sky)"/><circle cx="292" cy="80" r="28" fill="#ffe6bd"/><path d="M0 176L52 138 104 168 156 124 214 164 262 126 318 162 390 130V270H0Z" fill="#7a3d2c"/><path d="M0 216L68 182 138 212 214 172 292 210 390 178V270H0Z" fill="#3f1f18"/></svg>`

// Covers are backgrounds set by a class, so one that shows both in the list and
// on its trip is in the file once.
function coverStyles(trips: TripPageData[], images: Set<string>): string {
  const photos = trips
    .map((t, i) => [i, `cover-${t.trip.id}`] as const)
    .filter(([, id]) => images.has(id))
    .map(([i, id]) => `.cover-${i + 1}{background-image:url(${image(id)})}`)
  return `.cover{background-image:url("data:image/svg+xml,${encodeURIComponent(SCENE)}")}${photos.join('')}`
}

const THEME_BUTTON = `<label for="flip" class="theme" title="Light or dark"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z"/></svg></label>`

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

const whenHtml = ({ trip, days }: TripPageData) =>
  `${dateRange(trip.start_date, trip.end_date)} · ${count(days.length, 'day')}`

// tripHtml writes one trip; number is its place in the list of all trips, or 0
// when it has the page to itself.
function tripHtml(data: TripPageData, input: RenderInput, number: number): string {
  const { trip, days } = data
  const at = number ? `t${number}-` : ''
  const metas = buildDayMetas(
    days.map((d) => d.day.date),
    days.map((d) => d.day),
  )
  const today = localToday()
  const money = data.rollup ? moneyIn(trip.base_currency) : null
  const budget = moneyHtml(data, money, at)
  const people = peopleHtml(data.people, metas, input.images, at)
  const strip = metas
    .map(
      (m) =>
        `<a href="#${at}d${m.index + 1}" data-date="${esc(m.date)}"><b>${dateOf(m.date).getDate()}</b>${fmtDate(m.date, { weekday: 'short' })}</a>`,
    )
    .join('')
  const jump = (id: string, icon: string, label: string) =>
    `<a href="#${at}${id}"><b aria-hidden="true">${icon}</b>${label}</a>`
  // Back to the list goes to this trip's place in it.
  const back = number
    ? `<a class="back" href="#c${number}" aria-label="All trips"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></a>`
    : ''
  return `<div class="trip"${number ? ` id="t${number}"` : ''}>
<div class="cover cover-${number || 1}"></div>
<header class="top"><h1>${esc(trip.name)}</h1>${trip.destinations.length ? `<p>${esc(trip.destinations.join(', '))}</p>` : ''}<p class="when">${whenHtml(data)}</p></header>
<div class="bar-top">${back}<nav aria-label="Jump to">${people && jump('people', '✎', 'People')}${strip}${budget && jump('money', currencySign(trip.base_currency), 'Budget')}</nav>${THEME_BUTTON}</div>
<main>${days.map((d, i) => dayHtml(d, metas[i], input, today, money, at)).join('\n')}
${people}${budget}</main>
</div>`
}

// listHtml is the front of the page with all trips.
function listHtml(trips: TripPageData[]): string {
  let group = ''
  const rows = trips.map((t, i) => {
    const heading = t.group && t.group !== group ? `<h2>${esc(t.group)}</h2>` : ''
    group = t.group ?? ''
    const { name, destinations } = t.trip
    return `${heading}<a id="c${i + 1}" class="card" href="#t${i + 1}"><span class="cover cover-${i + 1}"></span><span><b>${esc(name)}</b>${destinations.length ? `<span>${esc(destinations.join(', '))}</span>` : ''}<span>${whenHtml(t)}</span></span></a>`
  })
  return `<div class="list"><header><div><h1>My trips</h1><p>${count(trips.length, 'trip')}</p></div>${THEME_BUTTON}</header>${rows.join('')}</div>`
}

export function renderTripPage(trips: TripPageData[], input: RenderInput): string {
  const fonts = input.fonts
    .map(
      (f) =>
        `@font-face{font-family:'${f.family}';font-weight:200 800;font-display:swap;src:url(${f.src}) format('woff2')${f.range && `;unicode-range:${f.range}`}}`,
    )
    .join('')
  const saved = input.now.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="format-detection" content="telephone=no">
<title>${input.all ? 'My trips' : esc(trips[0].trip.name)}</title>
<style>${fonts}${PAGE_CSS}${coverStyles(trips, input.images)}</style>
</head>
<body>
<input type="checkbox" id="flip" aria-label="Switch between light and dark">
<div class="page${input.all ? ' all' : ''}">
${input.all ? listHtml(trips) : ''}
${trips.map((t, i) => tripHtml(t, input, input.all ? i + 1 : 0)).join('\n')}
<footer>Saved from Khiimori on ${saved}. Changes made after that aren’t in this copy.</footer>
</div>
<script>${PAGE_SCRIPT}</script>
</body>
</html>`
}
