import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createEvent, deleteEvent, getBusy, getEventStart } from './google-calendar'
import { clearTokenCache, consentUrl, exchangeCode } from './google-oauth'
import { redirectUriFor } from './oauth-state'

const config = {
  calendarId: 'team@example.com',
  clientId: 'id',
  clientSecret: 'secret',
  refreshToken: 'refresh',
}
const slot = { start: new Date('2027-01-04T06:30:00Z'), end: new Date('2027-01-04T06:45:00Z') }
const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const FREEBUSY = 'https://www.googleapis.com/auth/calendar.events.freebusy'

let token: { status: number; body: unknown }
let reply: { status: number; body?: unknown }
beforeEach(() => {
  clearTokenCache()
  token = { status: 200, body: { access_token: 't', expires_in: 3600 } }
  vi.stubGlobal('fetch', async (url: string) => {
    const r: { status: number; body?: unknown } = url.includes('oauth2') ? token : reply
    return new Response(r.body ? JSON.stringify(r.body) : null, { status: r.status })
  })
})
afterEach(() => vi.unstubAllGlobals())

it('fails, rather than reporting "free", when Google will not show the calendar', async () => {
  reply = {
    status: 200,
    body: { calendars: { [config.calendarId]: { errors: [{ reason: 'notFound' }], busy: [] } } },
  }
  await expect(getBusy(config, slot.start, slot.end)).rejects.toThrow('notFound')
})

it('fails when the owner has withdrawn access', async () => {
  token = { status: 400, body: { error: 'invalid_grant' } }
  await expect(getBusy(config, slot.start, slot.end)).rejects.toThrow('invalid_grant')
})

it('treats a repeated create and a repeated delete as done', async () => {
  reply = { status: 409 }
  await expect(createEvent(config, { id: 'a', summary: 's', description: 'd', ...slot })).resolves.toBeUndefined()
  reply = { status: 410 }
  await expect(deleteEvent(config, 'a')).resolves.toBeUndefined()
})

const code = { clientId: 'id', clientSecret: 'secret', redirectUri: 'https://crm/cb', code: 'c' }
const idToken = `h.${Buffer.from(JSON.stringify({ email: 'team@example.com' })).toString('base64url')}.s`

it('keeps the refresh token and email of whoever signed in', async () => {
  token.body = { refresh_token: 'r', id_token: idToken, scope: `openid ${OWNED} ${FREEBUSY}` }
  expect(await exchangeCode(code)).toEqual({ ok: true, refreshToken: 'r', email: 'team@example.com' })
})

it('refuses a sign-in with a calendar permission left unticked', async () => {
  token.body = { refresh_token: 'r', id_token: idToken, scope: `openid ${FREEBUSY}` }
  expect(await exchangeCode(code)).toEqual({ ok: false, reason: 'permissions' })
})

it('asks for access that lasts, and no wider scope than owned events', () => {
  const params = new URL(consentUrl({ clientId: 'id', redirectUri: 'https://crm/cb', state: 's' })).searchParams
  expect(params.get('access_type')).toBe('offline')
  expect(params.get('scope')).toBe(`openid email ${OWNED} ${FREEBUSY}`)
})

it('accepts only the state this browser was given', () => {
  expect(redirectUriFor('abc|https://crm/cb', 'abc')).toBe('https://crm/cb')
  expect(redirectUriFor('abc|https://crm/cb', 'abd')).toBeNull()
  expect(redirectUriFor(undefined, 'abc')).toBeNull()
  expect(redirectUriFor('abc|https://crm/cb', null)).toBeNull()
})

it('reads when a call is now, and reports a deleted one as gone', async () => {
  reply = { status: 200, body: { start: { dateTime: '2027-01-04T12:00:00+05:30' } } }
  await expect(getEventStart(config, 'a')).resolves.toEqual(slot.start)
  reply = { status: 200, body: { status: 'cancelled' } }
  await expect(getEventStart(config, 'a')).resolves.toBeNull()
  reply = { status: 503 }
  await expect(getEventStart(config, 'a')).rejects.toThrow('503')
})
