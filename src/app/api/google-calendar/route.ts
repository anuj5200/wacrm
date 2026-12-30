import { randomBytes } from 'node:crypto'
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils'
import { consentUrl, revokeToken } from '@/lib/booking/google-oauth'
import { CALLBACK_PATH, STATE_COOKIE } from '@/lib/booking/oauth-state'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

const bad = (message: string) => NextResponse.json({ error: message }, { status: 400 })

const connections = () => supabaseAdmin().from('google_calendar_connections')

function failed(what: string, error: unknown) {
  console.error(`[google-calendar] ${what} failed:`, error)
  return NextResponse.json({ error: t('calendar.failed') }, { status: 500 })
}

/** The connection's state, without its credentials. Admin only. */
export async function GET() {
  try {
    const { accountId } = await requireRole('admin')
    const { data, error } = await connections()
      .select('client_id, calendar_email, refresh_token, is_live, test_phones')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) return failed('load', error)
    return NextResponse.json({
      client_id: data?.client_id ?? '',
      has_secret: !!data,
      connected_email: data?.refresh_token ? data.calendar_email : null,
      is_live: data?.is_live ?? false,
      test_phones: ((data?.test_phones as string[]) ?? []).map((p) => `+${p}`),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** Save the Google client and return the address of Google's sign-in page.
 *  An empty secret keeps the stored one, for the same client only. */
export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`google-calendar:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    const clientId = typeof body?.client_id === 'string' ? body.client_id.trim() : ''
    const secret = typeof body?.client_secret === 'string' ? body.client_secret.trim() : ''
    if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
      return bad(t('calendar.clientIdInvalid'))
    }
    // Browsers always send Origin on a POST. It is the address Google must
    // send the person back to, which a server behind a proxy cannot know.
    const origin = request.headers.get('origin')
    if (!origin) return bad(t('common.invalidRequestBody'))

    const { data: existing, error: readErr } = await connections()
      .select('client_id')
      .eq('account_id', accountId)
      .maybeSingle()
    if (readErr) return failed('load', readErr)
    const sameClient = existing?.client_id === clientId
    if (!secret && !sameClient) return bad(t('calendar.secretRequired'))

    const { error } = existing
      ? await connections()
          .update({
            client_id: clientId,
            ...(secret ? { client_secret: encrypt(secret) } : {}),
            // A token only works with the client it was issued to.
            ...(sameClient ? {} : { refresh_token: null, calendar_email: null }),
            updated_at: new Date().toISOString(),
          })
          .eq('account_id', accountId)
      : await connections().insert({
          account_id: accountId,
          client_id: clientId,
          client_secret: encrypt(secret),
        })
    if (error) return failed('save', error)

    const state = randomBytes(24).toString('base64url')
    const redirectUri = `${origin}${CALLBACK_PATH}`
    const res = NextResponse.json({ url: consentUrl({ clientId, redirectUri, state }) })
    res.cookies.set(STATE_COOKIE, `${state}|${redirectUri}`, {
      httpOnly: true,
      // Lax, because Google sends the person back with a cross-site link.
      sameSite: 'lax',
      secure: origin.startsWith('https:'),
      path: CALLBACK_PATH,
      maxAge: 600,
    })
    return res
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** Choose who gets calls booked: everyone, or only the test numbers. */
export async function PATCH(request: Request) {
  try {
    const { accountId } = await requireRole('admin')
    const body = await request.json().catch(() => null)
    if (typeof body?.is_live !== 'boolean' || !Array.isArray(body.test_phones)) {
      return bad(t('common.invalidRequestBody'))
    }
    const phones = (body.test_phones as unknown[]).slice(0, 20).map((p) =>
      parseInternationalPhone(typeof p === 'string' ? p : null),
    )
    if (phones.includes(null)) return bad(t('calendar.testPhoneInvalid'))
    const { error } = await connections()
      .update({
        is_live: body.is_live,
        test_phones: phones,
        updated_at: new Date().toISOString(),
      })
      .eq('account_id', accountId)
    if (error) return failed('save', error)
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function DELETE() {
  try {
    const { accountId } = await requireRole('admin')
    const { data, error } = await connections()
      .delete()
      .eq('account_id', accountId)
      .select('refresh_token')
    if (error) return failed('delete', error)
    const stored = data?.[0]?.refresh_token as string | null | undefined
    if (stored) {
      // Best-effort: the stored copy is gone either way.
      try {
        await revokeToken(decrypt(stored))
      } catch (err) {
        console.error('[google-calendar] revoke failed:', err)
      }
    }
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
