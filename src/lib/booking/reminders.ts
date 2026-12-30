import type { SupabaseClient } from '@supabase/supabase-js'
import { engineSendTemplate } from '@/lib/automations/meta-send'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'
import { resolveTemplateRow } from '@/lib/whatsapp/template-body'
import { loadBookingConfig } from './config'
import { getEventStart } from './google-calendar'
import { callEnd, formatIstDate, formatIstTime } from './hours'
import { isStopLine } from './messages'

export const REMINDER_TEMPLATE = 'call_reminder'

const LEAD_MS = 60 * 60_000
/** Booked closer to the call than this: the confirmation was only just sent. */
const MIN_NOTICE_MS = 75 * 60_000
const MAX_ATTEMPTS = 3
const STUCK_MS = 10 * 60_000

interface DueBooking {
  id: string
  account_id: string
  conversation_id: string | null
  contact_id: string | null
  customer_name: string
  starts_at: string
  created_at: string
  google_event_id: string | null
  reminder_attempts: number
}

type Outcome = { status: 'sent' | 'skipped' } | { status: 'moved'; start: Date }

/**
 * Remind every customer whose call starts within the hour. Each booking is
 * claimed first, so overlapping runs cannot remind twice.
 */
export async function sendDueReminders(
  db: SupabaseClient,
  now = new Date(),
): Promise<{ sent: number; failed: number }> {
  // A run that died mid-send: the message may have gone, so do not resend.
  await db
    .from('demo_bookings')
    .update({ reminder_status: 'failed', reminder_error: 'interrupted while sending' })
    .eq('reminder_status', 'sending')
    .lt('updated_at', new Date(now.getTime() - STUCK_MS).toISOString())

  const { data, error } = await db
    .from('demo_bookings')
    .select(
      'id, account_id, conversation_id, contact_id, customer_name, starts_at, created_at, google_event_id, reminder_attempts',
    )
    .eq('status', 'confirmed')
    .eq('reminder_status', 'pending')
    .gt('starts_at', now.toISOString())
    .lte('starts_at', new Date(now.getTime() + LEAD_MS).toISOString())
    .order('starts_at', { ascending: true })
    .limit(20)
  if (error) throw new Error(`reminder lookup failed: ${error.message}`)

  const counts = { sent: 0, failed: 0 }
  for (const row of (data ?? []) as DueBooking[]) {
    const patch = async (values: Record<string, unknown>) => {
      const { error: patchErr } = await db
        .from('demo_bookings')
        .update({ ...values, updated_at: new Date().toISOString() })
        .eq('id', row.id)
      if (patchErr) console.error('[booking] reminder update failed:', patchErr)
    }

    const { data: claimed } = await db
      .from('demo_bookings')
      .update({
        reminder_status: 'sending',
        reminder_attempts: row.reminder_attempts + 1,
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id)
      .eq('status', 'confirmed')
      .eq('reminder_status', 'pending')
      .select('id')
    if (!claimed?.length) continue

    try {
      const outcome = await remind(db, row, now)
      if (outcome.status === 'moved') {
        // The team moved it in Google Calendar: remind at the new time.
        await patch({
          starts_at: outcome.start.toISOString(),
          ends_at: callEnd(outcome.start).toISOString(),
          reminder_status: 'pending',
          reminder_attempts: row.reminder_attempts,
        })
        continue
      }
      await patch({ reminder_status: outcome.status, reminder_error: null })
      if (outcome.status === 'sent') counts.sent++
    } catch (err) {
      console.error(`[booking] reminder for ${row.id} failed:`, err)
      await patch({
        reminder_status: row.reminder_attempts + 1 >= MAX_ATTEMPTS ? 'failed' : 'pending',
        reminder_error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      })
      counts.failed++
    }
  }
  return counts
}

async function remind(db: SupabaseClient, row: DueBooking, now: Date): Promise<Outcome> {
  const saved = new Date(row.starts_at)
  if (!row.conversation_id || !row.contact_id) return { status: 'skipped' }
  if (saved.getTime() - new Date(row.created_at).getTime() < MIN_NOTICE_MS) {
    return { status: 'skipped' }
  }

  const [connection, contact, conversation, replies] = await Promise.all([
    db
      .from('google_calendar_connections')
      .select('reminders_live, test_phones')
      .eq('account_id', row.account_id)
      .maybeSingle(),
    db.from('contacts').select('phone, is_junk').eq('id', row.contact_id).maybeSingle(),
    db.from('conversations').select('user_id').eq('id', row.conversation_id).maybeSingle(),
    db
      .from('messages')
      .select('content_text')
      .eq('conversation_id', row.conversation_id)
      .eq('sender_type', 'bot')
      .gt('created_at', row.created_at),
  ])
  const failed = [connection, contact, conversation, replies].find((r) => r.error)
  if (failed) throw new Error(`reminder details lookup failed: ${failed.error?.message}`)

  if (contact.data?.is_junk) return { status: 'skipped' }

  const phone = normalizePhone((contact.data?.phone as string | null) ?? '')
  const allowed =
    connection.data?.reminders_live ||
    (!!phone && ((connection.data?.test_phones as string[]) ?? []).includes(phone))
  if (!allowed) return { status: 'skipped' }

  // They asked for no more messages after booking.
  if (replies.data?.some((m) => isStopLine((m.content_text as string | null) ?? ''))) {
    return { status: 'skipped' }
  }

  const start = await currentStart(db, row, saved, phone)
  if (!start) return { status: 'skipped' }
  if (start.getTime() !== saved.getTime()) {
    return start > now ? { status: 'moved', start } : { status: 'skipped' }
  }

  const { row: template } = await resolveTemplateRow(db, row.account_id, REMINDER_TEMPLATE)
  if (template?.status?.toUpperCase() !== 'APPROVED') {
    throw new Error(`the ${REMINDER_TEMPLATE} template is not approved`)
  }
  await engineSendTemplate({
    accountId: row.account_id,
    userId: (conversation.data?.user_id as string | null) ?? '',
    conversationId: row.conversation_id,
    contactId: row.contact_id,
    templateName: REMINDER_TEMPLATE,
    language: template.language ?? undefined,
    params: [row.customer_name, `${formatIstDate(start)} at ${formatIstTime(start)}`],
  })
  return { status: 'sent' }
}

/** When the call is now, or null if it was deleted from the calendar. */
async function currentStart(
  db: SupabaseClient,
  row: DueBooking,
  saved: Date,
  phone: string,
): Promise<Date | null> {
  const config = await loadBookingConfig(db, row.account_id, phone)
  if (!config || !row.google_event_id) return saved
  try {
    return await getEventStart(config, row.google_event_id)
  } catch (err) {
    // Google being down must not cost the customer their reminder.
    console.error('[booking] calendar check failed, using the saved time:', err)
    return saved
  }
}
