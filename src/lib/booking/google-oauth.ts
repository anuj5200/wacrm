// Google sign-in for the calendar owner. Only that person can approve it, on
// Google's own page; the app keeps the resulting refresh token.

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const TIMEOUT_MS = 10_000

/** Google has no scope for a single main calendar, so this is the narrowest
 *  that can add events to one. */
const EVENTS_SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned'
const FREEBUSY_SCOPE = 'https://www.googleapis.com/auth/calendar.events.freebusy'

export function consentUrl(args: {
  clientId: string
  redirectUri: string
  state: string
}): string {
  const params = new URLSearchParams({
    client_id: args.clientId,
    redirect_uri: args.redirectUri,
    response_type: 'code',
    scope: ['openid', 'email', EVENTS_SCOPE, FREEBUSY_SCOPE].join(' '),
    // Google returns a refresh token only when both of these are set.
    access_type: 'offline',
    prompt: 'consent select_account',
    state: args.state,
  })
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`
}

async function tokenRequest(params: Record<string, string>): Promise<Response> {
  return fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
}

/** Google's error name only; the rest of the body is not logged. */
async function failure(what: string, res: Response): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null
  const name = typeof body?.error === 'string' ? body.error : 'unknown error'
  return new Error(`${what} (${res.status} ${name})`)
}

export type ExchangeResult =
  | { ok: true; refreshToken: string; email: string }
  /** The owner left a calendar permission unticked. */
  | { ok: false; reason: 'permissions' }

export async function exchangeCode(args: {
  clientId: string
  clientSecret: string
  redirectUri: string
  code: string
}): Promise<ExchangeResult> {
  const res = await tokenRequest({
    grant_type: 'authorization_code',
    client_id: args.clientId,
    client_secret: args.clientSecret,
    redirect_uri: args.redirectUri,
    code: args.code,
  })
  if (!res.ok) throw await failure('Google sign-in failed', res)
  const data = (await res.json()) as {
    refresh_token?: string
    scope?: string
    id_token?: string
  }
  const granted = (data.scope ?? '').split(' ')
  if (!granted.includes(EVENTS_SCOPE) || !granted.includes(FREEBUSY_SCOPE)) {
    return { ok: false, reason: 'permissions' }
  }
  // Straight from Google over TLS, so the signature needs no check.
  const claims = JSON.parse(
    Buffer.from((data.id_token ?? '').split('.')[1] ?? '', 'base64url').toString() || '{}',
  ) as { email?: string }
  if (!data.refresh_token || !claims.email) {
    throw new Error('Google sign-in returned no refresh token or email')
  }
  return { ok: true, refreshToken: data.refresh_token, email: claims.email }
}

const tokens = new Map<string, { token: string; expiresAt: number }>()

export function clearTokenCache(): void {
  tokens.clear()
}

export async function accessToken(config: {
  clientId: string
  clientSecret: string
  refreshToken: string
}): Promise<string> {
  const cached = tokens.get(config.refreshToken)
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token
  const res = await tokenRequest({
    grant_type: 'refresh_token',
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: config.refreshToken,
  })
  if (!res.ok) throw await failure('Google access was refused', res)
  const data = (await res.json()) as { access_token: string; expires_in: number }
  tokens.set(config.refreshToken, {
    token: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  })
  return data.access_token
}

/** Withdraw the app's access at Google. */
export async function revokeToken(refreshToken: string): Promise<void> {
  tokens.delete(refreshToken)
  const res = await fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: refreshToken }).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) throw await failure('Google revoke failed', res)
}
