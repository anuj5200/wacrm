import { describe, expect, it } from 'vitest'
import { describeClock, isOpenNow, nextOpening } from './hours'
import { cleanTone, detectLang, handoffLine } from './messages'

const ist = (d: string, t: string) => new Date(`${d}T${t}:00+05:30`)
// Wednesday 30 Dec 2026, 4:00 PM India time.
const NOW = ist('2026-12-30', '16:00')

it('knows when the team is next in', () => {
  expect(isOpenNow(NOW)).toBe(true)
  const satNight = ist('2027-01-02', '19:00')
  expect(isOpenNow(satNight)).toBe(false)
  expect(nextOpening(satNight)).toEqual(ist('2027-01-04', '11:00'))
})

it('uses the India date just after midnight, when UTC is still on yesterday', () => {
  const clock = describeClock(ist('2026-12-31', '00:10'))
  expect(clock).toContain('Thu, 31 Dec 2026, 12:10 AM')
  expect(clock).toContain('2026-12-31 (today)')
})

describe('customer lines', () => {
  it('says when the team is back outside hours', () => {
    expect(handoffLine('voice', 'en', ist('2027-01-02', '19:00'))).toBe(
      'Thank you, we have received your voice note. We will check and reply here after 11:00 AM on Mon, 4 Jan.',
    )
  })
  it.each([
    [['Demo chahiye'], 'hi'],
    [['Feature kya hain', 'Ok'], 'hi'],
    [['डेमो'], 'hi'],
    [['I want a demo please'], 'en'],
    [['Kitna hai', 'please send me the details'], 'en'],
    [[], 'en'],
  ])('%j is %s', (texts, want) => expect(detectLang(texts as string[])).toBe(want))
  it.each([
    ['Bhai, pehle naam bata do 👍', 'Pehle naam bata do'],
    ['Hello Rajubhai, how are you?', 'Hello Rajubhai, how are you?'],
    ['Hey! 👋 Welcome', 'Hey! Welcome'],
    ['Great 🙂.', 'Great.'],
  ])('cleans %j', (text, want) => expect(cleanTone(text)).toBe(want))
})
