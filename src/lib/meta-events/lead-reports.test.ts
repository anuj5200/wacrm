import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => `plain-${v}` }))

import { sendLeadReports } from './lead-reports'

type Row = Record<string, unknown>

/** Just enough of the query builder, over in-memory tables. */
function fakeDb(tables: Record<string, Row[]>) {
  const from = (name: string) => {
    const filters: ((r: Row) => boolean)[] = []
    let act: 'select' | 'delete' | Row = 'select'
    const run = () => {
      const rows = tables[name].filter((r) => filters.every((f) => f(r)))
      if (act === 'delete') tables[name] = tables[name].filter((r) => !rows.includes(r))
      else if (act !== 'select') rows.forEach((r) => Object.assign(r, act))
      return rows.map((r) => ({ ...r }))
    }
    const q = {
      select: () => q,
      order: () => q,
      limit: () => q,
      update: (v: Row) => ((act = v), q),
      delete: () => ((act = 'delete'), q),
      eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), q),
      not: (k: string) => (filters.push((r) => r[k] != null), q),
      lt: (k: string, v: string) => (filters.push((r) => String(r[k]) < v), q),
      lte: (k: string, v: string) => (filters.push((r) => String(r[k]) <= v), q),
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: run(), error: null }).then(ok),
    }
    return q
  }
  return { from } as unknown as SupabaseClient
}

const NOW = new Date('2027-01-05T10:00:00.000Z')
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString()

let tables: Record<string, Row[]>
const fetchMock = vi.fn()
const answer = (body: unknown, status = 200) =>
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }))
const report = () => tables.meta_lead_reports[0]
const run = () => sendLeadReports(fakeDb(tables), NOW)

beforeEach(() => {
  tables = {
    meta_lead_report_settings: [
      { account_id: 'a', enabled: true, stage_id: 'q', dataset_id: 'ds', event_name: 'QualifiedLead' },
    ],
    meta_lead_reports: [
      { contact_id: 'c', account_id: 'a', deal_id: 'd', status: 'waiting', attempts: 0, qualified_at: ago(15), updated_at: ago(15) },
    ],
    whatsapp_config: [{ account_id: 'a', waba_id: 'waba', access_token: 'token' }],
    deals: [{ id: 'd', status: 'open', contact_id: 'c', pipeline_id: 'p', stage: { position: 2 } }],
    pipeline_stages: [{ id: 'q', pipeline_id: 'p', position: 2 }],
    contacts: [
      { id: 'c', name: 'Asha', phone: '919800000001', is_junk: false, referral_source: { ctwa_clid: 'click' } },
    ],
  }
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('sendLeadReports', () => {
  it('sends the ad click once, and nothing about the customer', async () => {
    answer({ events_received: 1 })
    expect(await run()).toEqual({ sent: 1, failed: 0 })
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toMatch(/\/ds\/events$/)
    expect(JSON.parse(init.body)).toEqual({
      data: [
        {
          event_name: 'QualifiedLead',
          event_time: new Date(ago(15)).getTime() / 1000,
          event_id: 'c:qualified',
          action_source: 'business_messaging',
          messaging_channel: 'whatsapp',
          user_data: { whatsapp_business_account_id: 'waba', ctwa_clid: 'click' },
        },
      ],
    })
    expect(report().status).toBe('sent')
  })

  it('sends nothing while switched off', async () => {
    tables.meta_lead_report_settings[0].enabled = false
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(report().status).toBe('waiting')
  })

  it('waits before sending', async () => {
    report().qualified_at = ago(5)
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ['moved back', () => (tables.deals[0].stage = { position: 1 })],
    ['lost', () => (tables.deals[0].status = 'lost')],
    ['deleted', () => (tables.deals = [])],
  ])('cancels the report of a lead that was %s', async (_name, undo) => {
    undo()
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(tables.meta_lead_reports).toEqual([])
  })

  it('still reports a lead that has moved further', async () => {
    tables.deals[0].stage = { position: 6 }
    answer({ events_received: 1 })
    await run()
    expect(report().status).toBe('sent')
  })

  it('skips a customer marked as junk since', async () => {
    tables.contacts[0].is_junk = true
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(report()).toMatchObject({ status: 'skipped', skip_reason: 'junk' })
  })

  it('asks Meta for the dataset once and keeps it', async () => {
    tables.meta_lead_report_settings[0].dataset_id = null
    answer({ id: 'new-ds' })
    answer({ events_received: 1 })
    await run()
    expect(fetchMock.mock.calls.map((c) => String(c[0]).split('/').slice(-2).join('/'))).toEqual([
      'waba/dataset',
      'new-ds/events',
    ])
    expect(tables.meta_lead_report_settings[0].dataset_id).toBe('new-ds')
  })

  it('tries again when Meta was busy, up to 5 times', async () => {
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ error: { code: 4, message: 'busy' } }), { status: 400 }),
    )
    await run()
    expect(report()).toMatchObject({ status: 'waiting', attempts: 1 })
    for (let i = 0; i < 6; i++) await run()
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(report()).toMatchObject({ status: 'failed', error: 'busy' })
  })

  it('stops at a refusal and keeps the reason', async () => {
    answer({ error: { code: 200, message: 'no permission' } }, 403)
    await run()
    expect(report()).toMatchObject({ status: 'failed', error: 'no permission' })
  })

  it('never resends when the answer was lost', async () => {
    fetchMock.mockRejectedValueOnce(new Error('timeout'))
    await run()
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(report().status).toBe('unconfirmed')
  })

  it('never resends after a run that died while sending', async () => {
    Object.assign(report(), { status: 'sending', updated_at: ago(20) })
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(report().status).toBe('unconfirmed')
  })

  it('does not send a lead qualified more than 7 days ago', async () => {
    report().qualified_at = ago(8 * 24 * 60)
    await run()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(report().status).toBe('failed')
  })
})
