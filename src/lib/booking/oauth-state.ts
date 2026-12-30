import { timingSafeEqual } from 'node:crypto'

export const CALLBACK_PATH = '/api/google-calendar/callback'
export const STATE_COOKIE = 'gcal_oauth'

/** The return address of the sign-in this browser started, or null when
 *  `state` does not belong to it. */
export function redirectUriFor(cookie: string | undefined, state: string | null): string | null {
  const [expected, redirectUri] = (cookie ?? '').split('|')
  if (!expected || !redirectUri || !state) return null
  const a = Buffer.from(expected)
  const b = Buffer.from(state)
  return a.length === b.length && timingSafeEqual(a, b) ? redirectUri : null
}
