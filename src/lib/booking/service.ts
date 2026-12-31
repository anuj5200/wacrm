import type { SupabaseClient } from '@supabase/supabase-js'
import type { BookingConfig } from './config'
import { createEvent, deleteEvent, eventIdFor, getBusy } from './google-calendar'
import {
  ALTERNATIVE_SEARCH_MS,
  callEnd,
  freeStarts,
  offerStarts,
  overlaps,
  slotProblem,
  type Interval,
  type SlotProblem,
} from './hours'
import type { Lang } from './messages'

interface Booking {
  id: string
  starts_at: string
  ends_at: string
  google_event_id: string | null
  created_at: string
}

/** How long a new booking may take to show up as busy on the calendar. */
const FRESH_MS = 5 * 60_000

export type BookResult =
  | { kind: 'booked' }
  /** The same chat is being booked right now for another message. */
  | { kind: 'in_progress' }
  | { kind: 'unavailable'; problem: SlotProblem | 'taken'; alternatives: Date[] }

/** The customer's next confirmed call on this thread, if any. */
async function upcomingBooking(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  now: Date,
): Promise<Booking | null> {
  const { data, error } = await db
    .from('demo_bookings')
    .select('id, starts_at, ends_at, google_event_id, created_at')
    .eq('account_id', accountId)
    .eq('conversation_id', conversationId)
    .eq('status', 'confirmed')
    .gt('starts_at', now.toISOString())
    .order('starts_at', { ascending: true })
    .limit(1)
  if (error) throw new Error(`booking lookup failed: ${error.message}`)
  return (data?.[0] as Booking | undefined) ?? null
}

async function update(
  db: SupabaseClient,
  id: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const { error } = await db
    .from('demo_bookings')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', id)
  if (error) throw new Error(`booking update failed: ${error.message}`)
}

/** Remove a booking's event now, or leave it flagged for the next sweep. */
async function removeEvent(
  db: SupabaseClient,
  config: BookingConfig,
  id: string,
  eventId: string,
): Promise<void> {
  try {
    await deleteEvent(config, eventId)
    await update(db, id, { event_delete_pending: false })
  } catch (err) {
    console.error('[booking] event removal will be retried:', err)
  }
}

/**
 * Book the call, or move the customer's existing one. Throws when the
 * calendar or database cannot be used; the caller must not tell the
 * customer anything is booked in that case.
 */
export async function bookCall(
  db: SupabaseClient,
  config: BookingConfig,
  args: {
    accountId: string
    conversationId: string
    contactId: string
    contactPhone: string | null
    customerName: string
    salonName: string
    lang: Lang
    start: Date
    now: Date
  },
): Promise<BookResult> {
  const { accountId, conversationId, contactId, start, now } = args
  const end = callEnd(start)
  const existing = await upcomingBooking(db, accountId, conversationId, now)

  // Only a fresh booking is taken on trust: the team may have moved or
  // deleted an older one in Google Calendar, so that is booked again.
  if (
    existing &&
    new Date(existing.starts_at).getTime() === start.getTime() &&
    now.getTime() - new Date(existing.created_at).getTime() < FRESH_MS
  ) {
    return { kind: 'booked' }
  }

  await sweepEventRemovals(db, config, accountId)

  const readBusy = async (from: Date): Promise<Interval[]> => {
    const busy = await getBusy(config, from, new Date(from.getTime() + ALTERNATIVE_SEARCH_MS))
    if (!existing) return busy
    // Their own current call must not stop them moving it by ten minutes.
    const ownStart = new Date(existing.starts_at).getTime()
    const ownEnd = new Date(existing.ends_at).getTime()
    return busy.filter(
      (b) => b.start.getTime() !== ownStart || b.end.getTime() !== ownEnd,
    )
  }

  const problem = slotProblem(start, now)
  if (problem) {
    const alternatives =
      problem === 'too_far'
        ? []
        : problem === 'past'
          ? offerStarts(now, await readBusy(now))
          : freeStarts(start, now, await readBusy(start))
    return { kind: 'unavailable', problem, alternatives }
  }

  const busy = await readBusy(start)
  const taken = (): BookResult => ({
    kind: 'unavailable',
    problem: 'taken',
    alternatives: freeStarts(end, now, [...busy, { start, end }]),
  })
  if (busy.some((b) => overlaps(b, { start, end }))) return taken()

  const { data: id, error } = await db.rpc('claim_demo_slot', {
    p_account_id: accountId,
    p_conversation_id: conversationId,
    p_contact_id: contactId,
    p_customer_name: args.customerName,
    p_salon_name: args.salonName,
    p_language: args.lang,
    p_starts_at: start.toISOString(),
    p_ends_at: end.toISOString(),
    p_replaces: existing?.id ?? null,
  })
  if (error) throw new Error(`claim_demo_slot failed: ${error.message}`)
  if (!id) {
    const { data: own } = await db
      .from('demo_bookings')
      .select('id')
      .eq('conversation_id', conversationId)
      .eq('starts_at', start.toISOString())
      .in('status', ['pending', 'confirmed'])
      .gte('created_at', new Date(now.getTime() - FRESH_MS).toISOString())
      .limit(1)
    return own && own.length > 0 ? { kind: 'in_progress' } : taken()
  }

  const bookingId = id as string
  const eventId = eventIdFor(bookingId)
  try {
    await createEvent(config, {
      id: eventId,
      summary: `Abitzu call: ${args.salonName} (${args.customerName})`,
      description: [
        '15-minute intro call, booked on WhatsApp.',
        `Name: ${args.customerName}`,
        `Salon: ${args.salonName}`,
        `Phone: ${args.contactPhone ? `+${args.contactPhone.replace(/^\+/, '')}` : 'not shared by WhatsApp, see the CRM chat'}`,
      ].join('\n'),
      start,
      end,
    })
    await update(db, bookingId, {
      status: 'confirmed',
      google_event_id: eventId,
    })
  } catch (err) {
    // A timed-out create may still have landed, so the next sweep removes it.
    await update(db, bookingId, {
      status: 'failed',
      google_event_id: eventId,
      event_delete_pending: true,
    }).catch((e) => console.error('[booking] could not mark booking failed:', e))
    throw err
  }

  if (existing) {
    // The new call stands even if the old one cannot be cleared now.
    await update(db, existing.id, {
      status: 'cancelled',
      event_delete_pending: !!existing.google_event_id,
    }).catch((e) => console.error('[booking] could not cancel the old call:', e))
    if (existing.google_event_id) {
      await removeEvent(db, config, existing.id, existing.google_event_id)
    }
  }
  return { kind: 'booked' }
}

/** Call times to offer a customer. Best-effort: a time is checked again when
 *  it is booked, so a calendar that is slow or down must not hold up a reply. */
export async function timesToOffer(config: BookingConfig | null, now: Date): Promise<Date[]> {
  let busy: Interval[] = []
  if (config) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      busy = await Promise.race([
        getBusy(config, now, new Date(now.getTime() + 2 * ALTERNATIVE_SEARCH_MS)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), 4000)
        }),
      ])
    } catch (err) {
      console.error('[booking] could not read free times:', err)
    } finally {
      clearTimeout(timer)
    }
  }
  return offerStarts(now, busy)
}

/** Retry calendar removals that failed earlier. Never blocks a booking. */
async function sweepEventRemovals(
  db: SupabaseClient,
  config: BookingConfig,
  accountId: string,
): Promise<void> {
  const { data, error } = await db
    .from('demo_bookings')
    .select('id, google_event_id')
    .eq('account_id', accountId)
    .eq('event_delete_pending', true)
    .limit(3)
  if (error) console.error('[booking] cleanup lookup failed:', error)
  for (const row of data ?? []) {
    await removeEvent(db, config, row.id as string, row.google_event_id as string)
  }
}
