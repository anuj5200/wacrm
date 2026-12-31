// Calling hours and India-time helpers for the 15-minute intro call.
//
// India has a single zone with no daylight saving, so a fixed offset is
// exact and avoids parsing Intl output back into numbers.

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

export const CALL_MINUTES = 15
export const DEMO_MINUTES = 45
export const MAX_DAYS_AHEAD = 30
/** How soon a call may start after we offer it. */
const OFFER_NOTICE_MS = 15 * MINUTE_MS
/** Less when accepting one, so a time offered minutes ago still counts. */
const MIN_NOTICE_MS = 5 * MINUTE_MS

/** Opening minutes of the day, indexed by weekday (0 = Sunday). */
const HOURS: ({ open: number; close: number } | null)[] = [
  null,
  { open: 11 * 60, close: 20 * 60 },
  { open: 11 * 60, close: 20 * 60 },
  { open: 11 * 60, close: 20 * 60 },
  { open: 11 * 60, close: 20 * 60 },
  { open: 11 * 60, close: 20 * 60 },
  { open: 11 * 60, close: 18 * 60 },
]

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
]

/** A Date whose UTC fields read as the India wall clock. */
function istFields(at: Date): Date {
  return new Date(at.getTime() + IST_OFFSET_MS)
}

function minuteOfDay(at: Date): number {
  const f = istFields(at)
  return f.getUTCHours() * 60 + f.getUTCMinutes()
}

function startOfIstDay(at: Date): number {
  const f = istFields(at)
  return (
    Date.UTC(f.getUTCFullYear(), f.getUTCMonth(), f.getUTCDate()) - IST_OFFSET_MS
  )
}

const pad = (n: number) => String(n).padStart(2, '0')

/** `2026-12-31` in India. */
export function istDateKey(at: Date): string {
  const f = istFields(at)
  return `${f.getUTCFullYear()}-${pad(f.getUTCMonth() + 1)}-${pad(f.getUTCDate())}`
}

/** `Thu, 31 Dec` */
export function formatIstDate(at: Date): string {
  const f = istFields(at)
  return `${WEEKDAYS[f.getUTCDay()]}, ${f.getUTCDate()} ${MONTHS[f.getUTCMonth()]}`
}

/** `12:00 PM` */
export function formatIstTime(at: Date): string {
  const f = istFields(at)
  const h = f.getUTCHours()
  return `${h % 12 || 12}:${pad(f.getUTCMinutes())} ${h < 12 ? 'AM' : 'PM'}`
}

/** `2026-12-31T15:00` in India, the value of a datetime-local field. */
export function istInputValue(at: Date): string {
  const f = istFields(at)
  return `${istDateKey(at)}T${pad(f.getUTCHours())}:${pad(f.getUTCMinutes())}`
}

/** Parse `2026-12-31` + `12:00` as India time; null if not a real date/time. */
export function parseIst(date: string, time: string): Date | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  const t = /^(\d{1,2}):(\d{2})$/.exec(time)
  if (!d || !t) return null
  const [y, mo, day] = [Number(d[1]), Number(d[2]), Number(d[3])]
  const [h, mi] = [Number(t[1]), Number(t[2])]
  if (h > 23 || mi > 59) return null
  const at = new Date(Date.UTC(y, mo - 1, day, h, mi) - IST_OFFSET_MS)
  // Date.UTC rolls 31 Feb over into March; reject instead.
  return istDateKey(at) === date ? at : null
}

export function callEnd(start: Date): Date {
  return new Date(start.getTime() + CALL_MINUTES * MINUTE_MS)
}

export type SlotProblem = 'past' | 'closed' | 'too_far'

/** Why a call cannot start at `start`, or null when it can. */
export function slotProblem(start: Date, now: Date): SlotProblem | null {
  if (start.getTime() < now.getTime() + MIN_NOTICE_MS) return 'past'
  if (start.getTime() > now.getTime() + MAX_DAYS_AHEAD * DAY_MS) return 'too_far'
  const hours = HOURS[istFields(start).getUTCDay()]
  const minute = minuteOfDay(start)
  if (!hours || minute < hours.open || minute + CALL_MINUTES > hours.close) {
    return 'closed'
  }
  return null
}

export function isOpenNow(now: Date): boolean {
  const hours = HOURS[istFields(now).getUTCDay()]
  const minute = minuteOfDay(now)
  return !!hours && minute >= hours.open && minute < hours.close
}

/** The next moment the team starts work, strictly after `now`. */
export function nextOpening(now: Date): Date {
  const today = startOfIstDay(now)
  for (let i = 0; i <= 7; i++) {
    const day = new Date(today + i * DAY_MS)
    const hours = HOURS[istFields(day).getUTCDay()]
    if (!hours) continue
    const open = new Date(day.getTime() + hours.open * MINUTE_MS)
    if (open.getTime() > now.getTime()) return open
  }
  throw new Error('no opening hours configured')
}

export interface Interval {
  start: Date
  end: Date
}

export function overlaps(a: Interval, b: Interval): boolean {
  return a.start < b.end && b.start < a.end
}

/** How far past the requested time alternatives are searched. */
export const ALTERNATIVE_SEARCH_MS = 4 * DAY_MS

/** Up to `count` free starts on the half hour (or `stepMinutes`), from `from` onwards. */
export function freeStarts(
  from: Date,
  now: Date,
  busy: Interval[] = [],
  count = 2,
  stepMinutes = 30,
): Date[] {
  const step = stepMinutes * MINUTE_MS
  const out: Date[] = []
  let at = Math.ceil(from.getTime() / step) * step
  const limit = from.getTime() + ALTERNATIVE_SEARCH_MS
  for (; at < limit && out.length < count; at += step) {
    const start = new Date(at)
    if (at < now.getTime() + OFFER_NOTICE_MS || slotProblem(start, now)) continue
    const slot = { start, end: callEnd(start) }
    if (!busy.some((b) => overlaps(slot, b))) out.push(start)
  }
  return out
}

/** The two times to offer: the earliest free one, today if calls are still
 *  being taken, and one a few hours after it. */
export function offerStarts(now: Date, busy: Interval[] = []): Date[] {
  const [first] = freeStarts(now, now, busy, 1, 15)
  if (!first) return []
  return [first, ...freeStarts(new Date(first.getTime() + 3 * 60 * MINUTE_MS), now, busy, 1)]
}

/** Reads back `Fri, 1 Jan at 12:00 PM`; null when it is not a time still to come. */
export function parseUpcoming(shown: string, now: Date): Date | null {
  const [date, time] = shown.split(' at ')
  const t = /^(\d{1,2}):(\d{2}) ([AP])M$/.exec(time ?? '')
  if (!t) return null
  const minutes = ((Number(t[1]) % 12) + (t[3] === 'P' ? 12 : 0)) * 60 + Number(t[2])
  for (let i = 0; i <= MAX_DAYS_AHEAD; i++) {
    const at = new Date(startOfIstDay(now) + i * DAY_MS + minutes * MINUTE_MS)
    if (formatIstDate(at) === date) return at > now ? at : null
  }
  return null
}

export const addDays = (at: Date, days: number) => new Date(at.getTime() + days * DAY_MS)

/** Between midnight and 5 AM people often still call the coming day "tomorrow". */
export const isAfterMidnight = (now: Date) => minuteOfDay(now) < 5 * 60

/** Clock and day list for the prompt, so the model never has to work out
 *  which date "Friday" or "kal" is. */
export function describeClock(now: Date): string {
  const today = startOfIstDay(now)
  const days = Array.from({ length: 8 }, (_, i) => {
    const day = new Date(today + i * DAY_MS)
    const label = i === 0 ? ' (today)' : i === 1 ? ' (tomorrow)' : ''
    const closed = HOURS[istFields(day).getUTCDay()] ? '' : ' - closed'
    return `${formatIstDate(day)} = ${istDateKey(day)}${label}${closed}`
  })
  return (
    `Current date and time in India: ${formatIstDate(now)} ${istFields(now).getUTCFullYear()}, ${formatIstTime(now)}. ` +
    `Days: ${days.join('; ')}.`
  )
}
