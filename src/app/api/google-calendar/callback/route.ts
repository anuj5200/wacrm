import type { NextRequest } from 'next/server'
import { relativeRedirect } from '@/lib/auth/callback'
import { requireRole } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'
import { exchangeCode } from '@/lib/booking/google-oauth'
import { redirectUriFor, STATE_COOKIE } from '@/lib/booking/oauth-state'

const back = (result: 'connected' | 'cancelled' | 'permissions' | 'failed') =>
  relativeRedirect(`/settings?tab=calendar&calendar=${result}`)

/** Google sends the calendar owner back here after its sign-in page. */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams
  try {
    const { accountId } = await requireRole('admin')
    const redirectUri = redirectUriFor(
      request.cookies.get(STATE_COOKIE)?.value,
      params.get('state'),
    )
    if (!redirectUri) return back('failed')
    if (params.get('error') === 'access_denied') return back('cancelled')
    const code = params.get('code')
    if (!code) {
      console.error('[google-calendar] sign-in error:', params.get('error'))
      return back('failed')
    }

    const { data, error } = await supabaseAdmin()
      .from('google_calendar_connections')
      .select('client_id, client_secret')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error || !data) throw error ?? new Error('no Google client saved')

    const result = await exchangeCode({
      clientId: data.client_id,
      clientSecret: decrypt(data.client_secret),
      redirectUri,
      code,
    })
    if (!result.ok) return back(result.reason)

    const { error: saveErr } = await supabaseAdmin()
      .from('google_calendar_connections')
      .update({
        refresh_token: encrypt(result.refreshToken),
        calendar_email: result.email,
        updated_at: new Date().toISOString(),
      })
      .eq('account_id', accountId)
    if (saveErr) throw saveErr
    return back('connected')
  } catch (err) {
    console.error('[google-calendar] connect failed:', err)
    return back('failed')
  }
}
