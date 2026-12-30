import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse, type AccountContext } from '@/lib/auth/account'
import { isUuid } from '@/lib/api/v1/pagination'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { loadCalendar } from '@/lib/booking/config'
import { deleteEvent, eventIdFor, getBusy, putEvent } from '@/lib/booking/google-calendar'
import { DEMO_MINUTES, overlaps, parseIst } from '@/lib/booking/hours'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

const fail = (message: string, status: number) =>
  NextResponse.json({ error: message }, { status })

const demoEnd = (start: Date) => new Date(start.getTime() + DEMO_MINUTES * 60_000)

type Params = { params: Promise<{ id: string }> }

/** The deal as this person may see it, with its calendar. */
async function load({ supabase, accountId }: AccountContext, id: string) {
  if (!isUuid(id)) return { deal: null, calendar: null }
  const { data: deal, error } = await supabase
    .from('deals')
    .select('id, title, status, pipeline_id, demo_starts_at, contact:contacts(name, phone), stage:pipeline_stages(position)')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle()
  if (error) throw error
  const calendar = await loadCalendar(supabaseAdmin(), accountId)
  return {
    deal: deal as unknown as {
      id: string
      title: string
      status: string
      pipeline_id: string
      demo_starts_at: string | null
      contact: { name: string | null; phone: string | null } | null
      stage: { position: number } | null
    } | null,
    calendar,
  }
}

function serverError(err: unknown) {
  console.error('[demo booking] failed:', err)
  return fail(t('calendar.demoFailed'), 502)
}

/** Set or change the lead's 45-minute demo: `{ at: "2026-12-31T15:00" }`,
 *  India time. */
export async function PUT(request: Request, { params }: Params) {
  let ctx: AccountContext
  try {
    ctx = await requireRole('agent')
  } catch (err) {
    return toErrorResponse(err)
  }
  const limit = checkRateLimit(`demo:${ctx.userId}`, RATE_LIMITS.adminAction)
  if (!limit.success) return rateLimitResponse(limit)

  const body = await request.json().catch(() => null)
  const [date, time] = String(body?.at ?? '').split('T')
  const start = parseIst(date, time ?? '')
  if (!start) return fail(t('common.invalidRequestBody'), 400)
  if (start <= new Date()) return fail(t('calendar.demoPast'), 400)
  const slot = { start, end: demoEnd(start) }

  try {
    const { deal, calendar } = await load(ctx, (await params).id)
    if (!deal) return fail(t('common.notFound'), 404)
    if (!calendar) return fail(t('calendar.notConnected'), 409)

    // This lead's own demo must not stop it moving by a few minutes.
    const own = deal.demo_starts_at ? new Date(deal.demo_starts_at) : null
    const busy = (await getBusy(calendar, slot.start, slot.end)).filter(
      (b) =>
        !own ||
        b.start.getTime() !== own.getTime() ||
        b.end.getTime() !== demoEnd(own).getTime(),
    )
    if (busy.some((b) => overlaps(b, slot))) return fail(t('calendar.demoBusy'), 409)

    await putEvent(calendar, {
      id: eventIdFor(deal.id),
      summary: `Abitzu demo: ${deal.title}`,
      description: [
        '45-minute demo, set by the sales team in the CRM.',
        `Name: ${deal.contact?.name || 'not given'}`,
        `Phone: ${deal.contact?.phone ? `+${deal.contact.phone.replace(/^\+/, '')}` : 'not given'}`,
      ].join('\n'),
      ...slot,
    })

    const { data: stage } = await ctx.supabase
      .from('pipeline_stages')
      .select('id, position')
      .eq('pipeline_id', deal.pipeline_id)
      .eq('role', 'demo_booked')
      .maybeSingle()
    const forward = stage && deal.stage && deal.stage.position < stage.position
    const { error } = await ctx.supabase
      .from('deals')
      .update({
        demo_starts_at: start.toISOString(),
        ...(forward ? { stage_id: stage.id } : {}),
      })
      .eq('id', deal.id)
    if (error) throw error
    return NextResponse.json({ success: true })
  } catch (err) {
    return serverError(err)
  }
}

/** Take the demo off the lead and the calendar. The stage stays. */
export async function DELETE(_request: Request, { params }: Params) {
  let ctx: AccountContext
  try {
    ctx = await requireRole('agent')
  } catch (err) {
    return toErrorResponse(err)
  }
  try {
    const { deal, calendar } = await load(ctx, (await params).id)
    if (!deal) return fail(t('common.notFound'), 404)
    if (deal.demo_starts_at) {
      if (!calendar) return fail(t('calendar.notConnected'), 409)
      await deleteEvent(calendar, eventIdFor(deal.id))
    }
    const { error } = await ctx.supabase
      .from('deals')
      .update({ demo_starts_at: null })
      .eq('id', deal.id)
    if (error) throw error
    return NextResponse.json({ success: true })
  } catch (err) {
    return serverError(err)
  }
}
