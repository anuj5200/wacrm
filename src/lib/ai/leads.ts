import type { SupabaseClient } from '@supabase/supabase-js'
import { formatIstDate, formatIstTime } from '@/lib/booking/hours'

export interface Lead {
  /** The pipeline stage role, see migration 077. */
  role: 'human_needed' | 'new_lead'
  /** Shown on the pipeline card. */
  reason: string
  /** The salon, once known. The contact's name is used until then. */
  title?: string
}

/**
 * Put the customer in the sales pipeline. Best-effort: a pipeline problem
 * must never cost the customer their reply.
 */
export async function recordLead(
  db: SupabaseClient,
  args: { accountId: string; contactId: string; userId: string; assignTo: string | null },
  lead: Lead,
): Promise<void> {
  const now = new Date()
  try {
    const { error } = await db.rpc('record_ai_lead', {
      p_account_id: args.accountId,
      p_contact_id: args.contactId,
      p_user_id: args.userId,
      p_assigned_user_id: args.assignTo,
      p_role: lead.role,
      p_title: lead.title ?? '',
      p_note: `${lead.reason} (${formatIstDate(now)}, ${formatIstTime(now)})`,
    })
    if (error) throw error
  } catch (err) {
    console.error('[ai auto-reply] pipeline lead failed:', err)
  }
}
