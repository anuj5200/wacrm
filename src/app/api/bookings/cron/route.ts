import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { sendDueReminders } from '@/lib/booking/reminders'
import { refuseCron } from '@/lib/cron-secret'

export const maxDuration = 60

/**
 * Send due call reminders. The database calls this every 5 minutes with its
 * own secret in `x-cron-secret`. See docs/calendar-booking.md.
 */
export async function GET(request: Request) {
  const db = supabaseAdmin()
  const refusal = await refuseCron(db, request)
  if (refusal) return refusal

  try {
    return NextResponse.json(await sendDueReminders(db))
  } catch (err) {
    console.error('[booking] reminder run failed:', err)
    return NextResponse.json({ error: 'reminder run failed' }, { status: 500 })
  }
}
