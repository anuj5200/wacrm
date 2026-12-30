import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'

export interface BookingConfig {
  /** The email of the Google account whose main calendar is used. */
  calendarId: string
  clientId: string
  clientSecret: string
  refreshToken: string
}

/**
 * The account's calendar connection, or null when calls must not be booked
 * for this customer: nothing connected, or still in test mode and the
 * customer is not a test number. A connection that cannot be read counts as
 * none, so the call is still passed to the team as before.
 */
export async function loadBookingConfig(
  db: SupabaseClient,
  accountId: string,
  customerPhone: string | null,
): Promise<BookingConfig | null> {
  const { data, error } = await db
    .from('google_calendar_connections')
    .select('client_id, client_secret, refresh_token, calendar_email, is_live, test_phones')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error) {
    console.error('[booking] calendar connection lookup failed:', error)
    return null
  }
  if (!data?.refresh_token || !data.calendar_email) return null
  if (!data.is_live) {
    const phone = normalizePhone(customerPhone ?? '')
    if (!phone || !(data.test_phones as string[]).includes(phone)) return null
  }
  try {
    return {
      calendarId: data.calendar_email,
      clientId: data.client_id,
      clientSecret: decrypt(data.client_secret),
      refreshToken: decrypt(data.refresh_token),
    }
  } catch (err) {
    console.error('[booking] stored calendar connection cannot be decrypted:', err)
    return null
  }
}
