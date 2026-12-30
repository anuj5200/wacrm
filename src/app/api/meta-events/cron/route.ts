import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { refuseCron } from '@/lib/cron-secret'
import { sendLeadReports } from '@/lib/meta-events/lead-reports'

export const maxDuration = 60

/**
 * Tell Meta about leads the team has qualified. The database calls this every
 * 5 minutes with its own secret. See docs/meta-lead-reports.md.
 */
export async function GET(request: Request) {
  const db = supabaseAdmin()
  const refusal = await refuseCron(db, request)
  if (refusal) return refusal

  try {
    return NextResponse.json(await sendLeadReports(db))
  } catch (err) {
    console.error('[meta-events] run failed:', err)
    return NextResponse.json({ error: 'lead report run failed' }, { status: 500 })
  }
}
