import { describe, expect, it } from 'vitest'
import { describeClock, freeStarts, isOpenNow, nextOpening, offerStarts, parseIst, parseUpcoming, slotProblem } from './hours'
import { cleanTone, detectLang, followUpLine } from './messages'

const ist = (d: string, t: string) => parseIst(d, t)!
// Wednesday 30 Dec 2026, 4:00 PM India time.
const NOW = ist('2026-12-30', '16:00')

describe('parseIst', () => {
  it('reads India wall-clock time', () => {
    expect(NOW.toISOString()).toBe('2026-12-30T10:30:00.000Z')
  })
  it.each([['2026-02-31', '12:00'], ['tomorrow', '12:00'], ['2026-12-31', '25:00'], ['2026-12-31', '12']])(
    'rejects %s %s',
    (d, t) => expect(parseIst(d, t)).toBeNull(),
  )
})

describe('slotProblem', () => {
  it.each([
    ['2026-12-31', '11:00', null],
    ['2026-12-31', '10:59', 'closed'],
    ['2026-12-31', '19:45', null],
    ['2026-12-31', '19:46', 'closed'],
    ['2027-01-02', '17:45', null], // Saturday
    ['2027-01-02', '18:00', 'closed'],
    ['2027-01-03', '12:00', 'closed'], // Sunday
    ['2026-12-30', '15:00', 'past'],
    ['2026-12-30', '16:04', 'past'], // under 5 minutes' notice
    ['2026-12-30', '16:10', null], // offered a few minutes ago
    ['2027-03-01', '12:00', 'too_far'],
  ] as const)('%s %s → %s', (d, t, want) => {
    expect(slotProblem(ist(d, t), NOW)).toBe(want)
  })
})

describe('freeStarts', () => {
  it('skips busy slots', () => {
    const from = ist('2026-12-31', '12:00')
    const busy = [{ start: from, end: ist('2026-12-31', '12:45') }]
    expect(freeStarts(from, NOW, busy)).toEqual([
      ist('2026-12-31', '13:00'),
      ist('2026-12-31', '13:30'),
    ])
  })
  it('rolls over a Sunday', () => {
    expect(freeStarts(ist('2027-01-02', '18:00'), NOW, [], 1)).toEqual([ist('2027-01-04', '11:00')])
  })
})

describe('offerStarts', () => {
  it.each([
    ['just after midnight: later that day', ist('2026-12-31', '00:10'), [['2026-12-31', '11:00'], ['2026-12-31', '14:00']]],
    ['in the working day: from 15 minutes on', ist('2026-12-31', '14:02'), [['2026-12-31', '14:30'], ['2026-12-31', '17:30']]],
    ['exactly 15 minutes away', ist('2026-12-31', '14:00'), [['2026-12-31', '14:15'], ['2026-12-31', '17:30']]],
    ['near closing: today, then the next day', ist('2026-12-31', '19:00'), [['2026-12-31', '19:15'], ['2027-01-01', '11:00']]],
    ['after closing on Saturday: Monday', ist('2027-01-02', '18:30'), [['2027-01-04', '11:00'], ['2027-01-04', '14:00']]],
  ] as const)('%s', (_, now, want) => {
    expect(offerStarts(now)).toEqual(want.map(([d, t]) => ist(d, t)))
  })
  it('skips what is busy on the calendar', () => {
    const busy = [{ start: ist('2026-12-31', '11:00'), end: ist('2026-12-31', '11:45') }]
    expect(offerStarts(ist('2026-12-31', '00:10'), busy)[0]).toEqual(ist('2026-12-31', '11:45'))
  })
})

it('reads a shown call time back, across the new year', () => {
  expect(parseUpcoming('Fri, 1 Jan at 12:00 PM', NOW)).toEqual(ist('2027-01-01', '12:00'))
  expect(parseUpcoming('Wed, 30 Dec at 3:00 PM', NOW)).toBeNull()
})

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
    expect(followUpLine('en', ist('2027-01-02', '19:00'))).toBe(
      'Thank you for your message. We will check and reply here after 11:00 AM on Mon, 4 Jan.',
    )
  })
  it.each([
    [['Demo chahiye'], 'hi'],
    [['Feature kya hain', 'Ok'], 'hi'],
    [['Demo chahiye', 'Vinita, Ram Salon'], 'hi'],
    [['डेमो'], 'hi'],
    [['I want a demo please'], 'en'],
    [['Kitna hai', 'please send me the details'], 'en'],
    [[], 'en'],
    [['More info'], 'en'],
    [['Hello'], 'en'],
    [['Hello! Can I get more info on this?'], 'hi'],
    [['Hi, can I get more information about this?'], 'en'],
    [['More info', 'Manager', 'New biz salon', 'Bhopal', 'Zylu', '10 chair\n4 CCTV', 'Ok'], 'en'],
    [['More info', 'Haan'], 'en'],
    [['Hello! Can I get more info on this?', 'Aap owner hain?', 'Owner', 'Ok thank you'], 'hi'],
    [['Demo chahiye', 'More details'], 'en'],
  ])('%j is %s', (texts, want) => expect(detectLang(texts as string[])).toBe(want))
  it.each([
    ['Bhai, pehle naam bata do 👍', 'Pehle naam bata do'],
    ['Hello Rajubhai, how are you?', 'Hello Rajubhai, how are you?'],
    ['Hey! 👋 Welcome', 'Hey! Welcome'],
    ['Great 🙂.', 'Great.'],
  ])('cleans %j', (text, want) => expect(cleanTone(text)).toBe(want))
})
