import { describe, expect, it } from 'vitest'
import {
  askNamesLine,
  bookedLine,
  cannotOpenLine,
  detectLang,
  isAskNamesLine,
  isCannotOpenLine,
  isFollowUpLine,
  isStopLine,
  isAck,
  isTalkThenLine,
  nameDates,
  offerLine,
  restsOnKal,
  talkThenLine,
  followUpLine,
  spaceLines,
  stopLine,
} from './messages'

describe('spaceLines', () => {
  it('splits a paragraph into short lines', () => {
    expect(spaceLines('Thank you Lalit ji. 10-15 minute ki call par detail bata dunga. Salon ka naam?')).toBe(
      'Thank you Lalit ji.\n\n10-15 minute ki call par detail bata dunga.\n\nSalon ka naam?',
    )
  })

  it('makes at most three lines, with the question on its own', () => {
    expect(spaceLines('Hello. One is here. Two is here. Three is here. Which city?')).toBe(
      'Hello.\n\nOne is here. Two is here. Three is here.\n\nWhich city?',
    )
  })

  it('keeps breaks the writer made and evens them out', () => {
    expect(spaceLines('Namaste ji,\nMain Anuj. Abitzu se.\n\n\nOwner hain?')).toBe(
      'Namaste ji,\n\nMain Anuj. Abitzu se.\n\nOwner hain?',
    )
  })

  it('does not break inside titles, amounts, times or web addresses', () => {
    for (const text of [
      'Is Dr. Shah the owner?',
      'It is Rs. 500 there',
      'Call at 11 a.m. Monday?',
      'See abitzu.com for it',
    ]) {
      expect(spaceLines(text)).toBe(text)
    }
  })

  it('leaves the fixed lines recognisable', () => {
    for (const lang of ['en', 'hi'] as const) {
      expect(isStopLine(spaceLines(stopLine(lang)))).toBe(true)
      expect(isAskNamesLine(spaceLines(askNamesLine(lang)))).toBe(true)
      expect(isFollowUpLine(spaceLines(followUpLine(lang, new Date())))).toBe(true)
      expect(isCannotOpenLine(spaceLines(`${cannotOpenLine('photo', lang)} Salon?`))).toBe(true)
    }
  })

  it('splits the call confirmation', () => {
    expect(spaceLines(bookedLine(new Date('2027-01-01T06:30:00Z'), 'en'))).toBe(
      'Thank you, your 15-minute call is booked for Fri, 1 Jan at 12:00 PM.\n\nWe will call you on this number.',
    )
  })
})

describe('detectLang', () => {
  it("ignores the text an ad types for the customer", () => {
    expect(detectLang(['Aap owner hain ya staff?', 'Hello! Can I get more info on this?'])).toBe('hi')
    expect(detectLang(['Aap owner hain?', 'Can you tell me the price please'])).toBe('en')
  })
})

const NIGHT = new Date('2026-12-30T18:52:00Z') // Thu 31 Dec, 12:22 AM in India
const NOON = new Date('2026-12-31T06:30:00Z')
const T = (iso: string) => new Date(iso)

describe('offerLine', () => {
  it('always names the date', () => {
    const today = [T('2026-12-31T05:30:00Z'), T('2026-12-31T08:30:00Z')]
    expect(offerLine(today, 'hi', NIGHT)).toBe('Thu, 31 Dec ko 11:00 AM ya 2:00 PM theek rahega?')
    expect(offerLine([T('2026-12-31T07:00:00Z'), T('2027-01-01T05:30:00Z')], 'en', NOON)).toBe(
      'Would today, Thu, 31 Dec at 12:30 PM or Fri, 1 Jan at 11:00 AM suit you?',
    )
  })
})

describe('nameDates', () => {
  it('dates a bare "kal" next to a time, and nothing else', () => {
    expect(nameDates('Kal 12 baje theek rahega ya 4 baje?', NIGHT)).toBe(
      'Kal (Fri, 1 Jan) 12 baje theek rahega ya 4 baje?',
    )
    expect(nameDates('Kal, Fri, 1 Jan ko 12 baje?', NIGHT)).toBe('Kal, Fri, 1 Jan ko 12 baje?')
    expect(nameDates('Aaj salon khula hai?', NIGHT)).toBe('Aaj salon khula hai?')
  })
})

describe('isAck', () => {
  it.each(['Ok', 'ok thank you', 'Theek hai ji', '👍', 'Thanks!', 'Okay sir'])('%s', (t) =>
    expect(isAck(t)).toBe(true))
  it.each(['Ok but change it to 4', 'Price kya hai?', 'Vinita', '', '?'])('not %j', (t) =>
    expect(isAck(t)).toBe(false))
})

it('recognises its own closing line', () => {
  for (const lang of ['en', 'hi'] as const) {
    expect(isTalkThenLine(spaceLines(talkThenLine(NOON, lang)))).toBe(true)
    expect(isTalkThenLine(bookedLine(NOON, lang))).toBe(false)
  }
})

describe('restsOnKal', () => {
  const fri = T('2027-01-01T06:30:00Z')
  const chat = (...texts: string[]) =>
    texts.map((t) => ({ role: t[0] === '>' ? 'assistant' : 'user', content: t.replace('>', '') }))
  it.each([
    [['Kal 12 baje call karo'], true],
    [['Kal 12 baje', '>Salon ka naam?', 'Glow'], true],
    [['>Kal (Fri, 1 Jan) 12 baje theek rahega?', 'Kal theek hai'], false],
    [['Kal, 1 Jan ko 12 baje'], false],
    [['Friday 12 baje, kal nahi'], false],
    [['Kal 12 baje', '>Fri, 1 Jan ko 12:00 PM?', 'Ok'], false],
    [['12 baje call karo'], false],
  ] as const)('%j is %s', (texts, want) => expect(restsOnKal(chat(...texts), fri)).toBe(want))
})
