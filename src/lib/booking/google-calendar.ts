import type { BookingConfig } from './config'
import { accessToken } from './google-oauth'
import type { Interval } from './hours'

const API = 'https://www.googleapis.com/calendar/v3'
const TIMEOUT_MS = 10_000

async function call(
  config: BookingConfig,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${await accessToken(config)}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
}

const eventsPath = (config: BookingConfig) =>
  `/calendars/${encodeURIComponent(config.calendarId)}/events`

/** Busy intervals on the calendar. Throws when Google cannot read it. */
export async function getBusy(
  config: BookingConfig,
  from: Date,
  to: Date,
): Promise<Interval[]> {
  const res = await call(config, 'POST', '/freeBusy', {
    timeMin: from.toISOString(),
    timeMax: to.toISOString(),
    items: [{ id: config.calendarId }],
  })
  if (!res.ok) throw new Error(`Google free/busy failed (${res.status})`)
  const data = (await res.json()) as {
    calendars?: Record<
      string,
      { busy?: { start: string; end: string }[]; errors?: { reason?: string }[] }
    >
  }
  const calendar = data.calendars?.[config.calendarId]
  // A calendar Google will not show comes back as 200 with an error inside. Reading
  // that as "nothing busy" would double-book.
  if (!calendar || calendar.errors?.length) {
    throw new Error(
      `Google cannot read the calendar (${calendar?.errors?.[0]?.reason ?? 'missing'})`,
    )
  }
  return (calendar.busy ?? []).map((b) => ({
    start: new Date(b.start),
    end: new Date(b.end),
  }))
}

/** Google event ids allow 0-9 and a-v, so a UUID without dashes is valid.
 *  Deriving it from the booking makes a repeated create harmless. */
export function eventIdFor(bookingId: string): string {
  return bookingId.replace(/-/g, '').toLowerCase()
}

const eventBody = (event: { summary: string; description: string } & Interval) => ({
  summary: event.summary,
  description: event.description,
  start: { dateTime: event.start.toISOString(), timeZone: 'Asia/Kolkata' },
  end: { dateTime: event.end.toISOString(), timeZone: 'Asia/Kolkata' },
})

export async function createEvent(
  config: BookingConfig,
  event: { id: string; summary: string; description: string } & Interval,
): Promise<void> {
  const res = await call(config, 'POST', eventsPath(config), {
    id: event.id,
    ...eventBody(event),
  })
  if (!res.ok && res.status !== 409) {
    throw new Error(`Google event create failed (${res.status})`)
  }
}

/** Create the event, or replace it if it exists, even after being deleted. */
export async function putEvent(
  config: BookingConfig,
  event: { id: string; summary: string; description: string } & Interval,
): Promise<void> {
  const body = { ...eventBody(event), status: 'confirmed' }
  let res = await call(config, 'POST', eventsPath(config), { id: event.id, ...body })
  if (res.status === 409) {
    res = await call(config, 'PUT', `${eventsPath(config)}/${event.id}`, body)
  }
  if (!res.ok) throw new Error(`Google event save failed (${res.status})`)
}

export async function deleteEvent(config: BookingConfig, id: string): Promise<void> {
  const res = await call(config, 'DELETE', `${eventsPath(config)}/${id}`)
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    throw new Error(`Google event delete failed (${res.status})`)
  }
}

/** When the event starts now, or null when someone removed it. */
export async function getEventStart(config: BookingConfig, id: string): Promise<Date | null> {
  const res = await call(config, 'GET', `${eventsPath(config)}/${id}`)
  if (res.status === 404 || res.status === 410) return null
  if (!res.ok) throw new Error(`Google event read failed (${res.status})`)
  const data = (await res.json()) as { status?: string; start?: { dateTime?: string } }
  if (data.status === 'cancelled') return null
  if (!data.start?.dateTime) throw new Error('Google event has no start time')
  return new Date(data.start.dateTime)
}
