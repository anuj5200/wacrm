import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import { getOrCreateWabaDataset, MetaApiError, sendAdLeadEvent } from '@/lib/whatsapp/meta-api'

/** Time to undo a wrong move before Meta is told. */
const GRACE_MS = 10 * 60_000
const STUCK_MS = 10 * 60_000
/** Meta refuses events older than this. */
const MAX_AGE_MS = 7 * 24 * 60 * 60_000
const MAX_ATTEMPTS = 5
/** Meta was busy and did not take the event. */
const RETRY_CODES = [1, 2, 4, 17, 341, 368]

interface Settings {
  account_id: string
  stage_id: string
  dataset_id: string | null
  event_name: string
}

interface Report {
  contact_id: string
  deal_id: string | null
  qualified_at: string
  attempts: number
}

/** Tell Meta about the leads the team has qualified, for every account that
 *  has this switched on. */
export async function sendLeadReports(
  db: SupabaseClient,
  now = new Date(),
): Promise<{ sent: number; failed: number }> {
  const { data, error } = await db
    .from('meta_lead_report_settings')
    .select('account_id, stage_id, dataset_id, event_name')
    .eq('enabled', true)
    .not('stage_id', 'is', null)
  if (error) throw new Error(`lead report settings lookup failed: ${error.message}`)

  const counts = { sent: 0, failed: 0 }
  for (const settings of (data ?? []) as Settings[]) {
    try {
      await sendForAccount(db, settings, now, counts)
    } catch (err) {
      console.error(`[meta-events] account ${settings.account_id} failed:`, err)
      counts.failed++
    }
  }
  return counts
}

async function sendForAccount(
  db: SupabaseClient,
  settings: Settings,
  now: Date,
  counts: { sent: number; failed: number },
) {
  const accountId = settings.account_id

  // A run that died mid-send: Meta may have the event, so do not resend.
  await db
    .from('meta_lead_reports')
    .update({ status: 'unconfirmed', error: 'interrupted while sending' })
    .eq('account_id', accountId)
    .eq('status', 'sending')
    .lt('updated_at', new Date(now.getTime() - STUCK_MS).toISOString())

  const { data, error } = await db
    .from('meta_lead_reports')
    .select('contact_id, deal_id, qualified_at, attempts')
    .eq('account_id', accountId)
    .eq('status', 'waiting')
    .lte('qualified_at', new Date(now.getTime() - GRACE_MS).toISOString())
    .order('qualified_at', { ascending: true })
    .limit(20)
  if (error) throw new Error(`lead report lookup failed: ${error.message}`)
  const due = (data ?? []) as Report[]
  if (due.length === 0) return

  const { data: config, error: configErr } = await db
    .from('whatsapp_config')
    .select('waba_id, access_token')
    .eq('account_id', accountId)
    .maybeSingle()
  if (configErr) throw new Error(`WhatsApp settings lookup failed: ${configErr.message}`)
  if (!config?.waba_id || !config.access_token) throw new Error('WhatsApp is not connected')
  const wabaId = config.waba_id as string
  const accessToken = decrypt(config.access_token)

  for (const report of due) {
    /** Change the row only if it is still in the state this run left it in. */
    const move = async (from: 'waiting' | 'sending', values: Record<string, unknown>) => {
      const { data: rows, error: moveErr } = await db
        .from('meta_lead_reports')
        .update({ ...values, updated_at: new Date().toISOString() })
        .eq('contact_id', report.contact_id)
        .eq('status', from)
        .select('contact_id')
      if (moveErr) console.error('[meta-events] report update failed:', moveErr)
      return !!rows?.length
    }

    const check = await checkLead(db, settings.stage_id, report)
    if (check === 'undone') {
      await db
        .from('meta_lead_reports')
        .delete()
        .eq('contact_id', report.contact_id)
        .eq('status', 'waiting')
      continue
    }
    if (check === 'junk') {
      await move('waiting', { status: 'skipped', skip_reason: 'junk' })
      continue
    }
    if (now.getTime() - new Date(report.qualified_at).getTime() >= MAX_AGE_MS) {
      await move('waiting', { status: 'failed', error: 'qualified more than 7 days ago' })
      counts.failed++
      continue
    }

    const attempts = report.attempts + 1
    if (!(await move('waiting', { status: 'sending', attempts }))) continue

    let eventMayHaveArrived = false
    try {
      if (!settings.dataset_id) {
        settings.dataset_id = await getOrCreateWabaDataset({ wabaId, accessToken })
        const { error: saveErr } = await db
          .from('meta_lead_report_settings')
          .update({ dataset_id: settings.dataset_id })
          .eq('account_id', accountId)
        if (saveErr) console.error('[meta-events] dataset id not saved:', saveErr)
      }
      eventMayHaveArrived = true
      const received = await sendAdLeadEvent({
        datasetId: settings.dataset_id,
        accessToken,
        wabaId,
        eventName: settings.event_name,
        eventId: `${report.contact_id}:qualified`,
        eventTime: new Date(report.qualified_at),
        ctwaClid: check.ctwaClid,
      })
      if (received > 0) {
        await move('sending', { status: 'sent', error: null })
        counts.sent++
      } else {
        await move('sending', { status: 'failed', error: 'Meta did not accept the event' })
        counts.failed++
      }
    } catch (err) {
      console.error(`[meta-events] report for ${report.contact_id} failed:`, err)
      counts.failed++
      const refused = err instanceof MetaApiError && err.code !== null
      const retry = refused ? RETRY_CODES.includes(err.code!) : !eventMayHaveArrived
      const status =
        eventMayHaveArrived && !refused
          ? 'unconfirmed'
          : retry && attempts < MAX_ATTEMPTS
            ? 'waiting'
            : 'failed'
      await move('sending', {
        status,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      })
    }
  }
}

/** The lead as it is now: moved back, lost or deleted means the move was undone. */
async function checkLead(
  db: SupabaseClient,
  qualifiedStageId: string,
  report: Report,
): Promise<'undone' | 'junk' | { ctwaClid: string }> {
  const [deal, qualified, contact] = await Promise.all([
    db
      .from('deals')
      .select('status, contact_id, pipeline_id, stage:pipeline_stages(position)')
      .eq('id', report.deal_id ?? '')
      .maybeSingle(),
    db
      .from('pipeline_stages')
      .select('pipeline_id, position')
      .eq('id', qualifiedStageId)
      .maybeSingle(),
    db
      .from('contacts')
      .select('is_junk, referral_source')
      .eq('id', report.contact_id)
      .maybeSingle(),
  ])
  const failed = [deal, qualified, contact].find((r) => r.error)
  if (failed) throw new Error(`lead lookup failed: ${failed.error?.message}`)

  const lead = deal.data as unknown as {
    status: string
    contact_id: string | null
    pipeline_id: string
    stage: { position: number } | null
  } | null
  if (
    !lead?.stage ||
    !qualified.data ||
    lead.status === 'lost' ||
    lead.contact_id !== report.contact_id ||
    lead.pipeline_id !== qualified.data.pipeline_id ||
    lead.stage.position < qualified.data.position
  ) {
    return 'undone'
  }
  if (contact.data?.is_junk) return 'junk'
  const ctwaClid = (contact.data?.referral_source as { ctwa_clid?: string } | null)?.ctwa_clid
  return ctwaClid ? { ctwaClid } : 'undone'
}
