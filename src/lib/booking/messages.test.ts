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
