import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'

/** Check the secret the database's own scheduler sends. Returns the refusal,
 *  or null when the call may go on. */
export async function refuseCron(
  db: SupabaseClient,
  request: Request,
): Promise<NextResponse | null> {
  const { data, error } = await db.from('booking_cron_secret').select('secret').maybeSingle()
  if (error || !data?.secret) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = Buffer.from(request.headers.get('x-cron-secret') ?? '')
  const expected = Buffer.from(data.secret as string)
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  return null
}
