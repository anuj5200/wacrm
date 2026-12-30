// Working hours and India-time helpers.
//
// India has a single zone with no daylight saving, so a fixed offset is
// exact and avoids parsing Intl output back into numbers.

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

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
