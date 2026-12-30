import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { sendDueReminders } from '@/lib/booking/reminders'

export const maxDuration = 60

/**
 * Send due call reminders. The database calls this every 5 minutes with its
 * own secret in `x-cron-secret`. See docs/calendar-booking.md.
 */
export async function GET(request: Request) {
  const db = supabaseAdmin()
  const { data, error } = await db.from('booking_cron_secret').select('secret').maybeSingle()
  if (error || !data?.secret) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = Buffer.from(request.headers.get('x-cron-secret') ?? '')
  const expected = Buffer.from(data.secret as string)
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    return NextResponse.json(await sendDueReminders(db))
  } catch (err) {
    console.error('[booking] reminder run failed:', err)
    return NextResponse.json({ error: 'reminder run failed' }, { status: 500 })
  }
}
