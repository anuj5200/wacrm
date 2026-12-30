import {
  addDays,
  formatIstDate,
  formatIstTime,
  isAfterMidnight,
  isOpenNow,
  istDateKey,
  nextOpening,
  type SlotProblem,
} from './hours'

// Fixed customer lines. Dates, times and promises are written here rather
// than by the model, so the customer is only told what really happened.
// House style: 1-2 short lines, no emojis, no slang.

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u200D\uFE0F]/gu
const EMOJI_ANY = /\p{Extended_Pictographic}/u

export type Lang = 'en' | 'hi'

const HINGLISH = new Set(
  ('hai hain kya kaise kitna kitne kab kal aaj abhi mera meri mere aap aapka aapki ' +
    'chahiye karna karte nahi nahin haan bhai batao bataiye mujhe hum humara ' +
    'theek thik accha acha baje shaam subah dopahar bhejo milega hoga wala ye yeh woh ko ka ki ke kar karo se par sakte sakta sakti').split(' '),
)
const ENGLISH = new Set(
  ('the is are am i you my me we our your it this that what how when where which can could do does ' +
    'have has want need please send tell for of in on at and with yes not would will').split(' '),
)
/** Enough on their own to show that two words, such as "More info", are English. */
const ENGLISH_TOPIC = new Set(
  ('more info information details detail about interested price pricing cost demo call want need ' +
    'send tell help how what when where which who why').split(' '),
)

const ACK =
  /^(?:(?:ok+|okay|okk?ay|k|done|sure|fine|great|good|nice|perfect|noted|yes|yeah|ya|haan?|ji|han|thanks?|thank you|thank u|thx|ty|dhanyavaad|dhanyawad|shukriya|theek hai|thik hai|theek|thik|sahi hai|accha|acha|achha|cool|alright|got it|sir|so much|very much)(?:[\s,.!]+|$))+$/i

/** "Ok", "Thank you ji", "Theek hai", a thumbs up: nothing in it to answer. */
export function isAck(text: string): boolean {
  const plain = text.replace(EMOJI, ' ').replace(/\s+/g, ' ').trim()
  return plain ? ACK.test(plain) : EMOJI_ANY.test(text)
}

/** What a click-to-WhatsApp ad types for the customer. It says nothing about
 *  their language. */
const AD_PREFILL = /^\W*hello\W*can i get more info on this\W*$/i

/**
 * The language to answer in: that of the newest message that shows one.
 * Names and short answers ("Ok", "Haan", "Vinita, Ram Salon") do not, so they
 * never switch a chat. With nothing to go by, the ad's own text gets
 * Hinglish, like the ad, and anything else English.
 */
export function detectLang(texts: string[]): Lang {
  // Our own marks, such as "[Photo, not visible to you]", are English.
  const plain = texts.map((t) => t.replace(/\[[^\]]*\]/g, '')).reverse()
  const wordsOf = (t: string): string[] => t.toLowerCase().match(/[a-z]+/g) ?? []
  for (const text of plain) {
    if (/[\u0900-\u097F]/.test(text)) return 'hi'
    if (AD_PREFILL.test(text) || isAck(text)) continue
    const words = wordsOf(text)
    if (words.length < 2) continue
    if (words.some((w) => HINGLISH.has(w))) return 'hi'
    if (words.some((w) => ENGLISH_TOPIC.has(w))) return 'en'
    if (words.length >= 3 && words.some((w) => ENGLISH.has(w))) return 'en'
  }
  return plain.some((t) => AD_PREFILL.test(t) || wordsOf(t).some((w) => HINGLISH.has(w)))
    ? 'hi'
    : 'en'
}

const when = (at: Date, lang: Lang) =>
  lang === 'hi'
    ? `${formatIstDate(at)} ko ${formatIstTime(at)}`
    : `${formatIstDate(at)} at ${formatIstTime(at)}`

/** One line again, to compare a sent message with the line it came from. */
const flat = (text: string) => text.replace(/\s+/g, ' ').trim()
export const isSameLine = (a: string, b: string) => flat(a) === flat(b)

const SENTENCE_END =
  /(?<=[\p{L}\p{M}\p{N})"][.!?।])(?<!\b(?:dr|mr|mrs|ms|rs|st|no|approx|a\.m|p\.m)\.)[ \t]+(?=["(]?[\p{Lu}\p{Lo}\p{N}])/iu

/**
 * Lay a message out as short lines with a gap between them, which is easier
 * to read on a phone than one paragraph. Breaks the writer made are kept;
 * a single paragraph becomes at most three lines, the last sentence (the
 * question) on its own.
 */
export function spaceLines(text: string): string {
  const lines = text.split(/\s*\n\s*/).filter(Boolean)
  if (lines.length > 1) return lines.join('\n\n')
  const sentences = text.trim().split(SENTENCE_END)
  if (sentences.length <= 3) return sentences.join('\n\n')
  return [sentences[0], sentences.slice(1, -1).join(' '), sentences.at(-1)].join('\n\n')
}

const THANKS = 'Thank you for your message.'

/** Sent when the AI has no answer to give: the team has been alerted. */
export function followUpLine(lang: Lang, now: Date): string {
  const opening = nextOpening(now)
  if (lang === 'hi') {
    return isOpenNow(now)
      ? `${THANKS} Hum check karke yahin jaldi reply karenge.`
      : `${THANKS} Hum ${when(opening, lang)} ke baad yahin reply karenge.`
  }
  return isOpenNow(now)
    ? `${THANKS} We will check and reply here shortly.`
    : `${THANKS} We will check and reply here after ${formatIstTime(opening)} on ${formatIstDate(opening)}.`
}

export const isFollowUpLine = (text: string) => text.startsWith(THANKS)

export type UnreadKind = 'voice' | 'document' | 'unreadable'

/** Messages the AI cannot read: ask for text and carry on. */
export function askToTypeLine(kind: UnreadKind, lang: Lang): string {
  if (kind === 'voice' || kind === 'unreadable') {
    const what = kind === 'voice' ? 'voice note' : 'message'
    return lang === 'hi'
      ? `Sorry, aapka ${what} yahan open nahi ho paya. Kya aap please type karke bhej sakte hain?`
      : `Sorry, we could not open that ${what} here. Could you please type it instead?`
  }
  return lang === 'hi'
    ? 'Thank you, aapka file mil gaya. Aap iske baare mein kya jaanna chahte hain, please type karke batayein?'
    : 'Thank you, we have received your file. Could you please type what you would like to know about it?'
}

/** Opens the reply to a photo or video without a caption. Fixed, so the
 *  customer is never led to think it was looked at; the model adds the
 *  next question after it. */
export function cannotOpenLine(kind: 'photo' | 'video', lang: Lang): string {
  return lang === 'hi'
    ? `Thank you! Main yahan ${kind} open nahi kar sakta.`
    : `Thank you! I cannot open ${kind}s here.`
}

export const isCannotOpenLine = (text: string) =>
  (['photo', 'video'] as const).some((kind) =>
    (['en', 'hi'] as const).some((lang) => flat(text).startsWith(cannotOpenLine(kind, lang))),
  )

/** The call time is agreed and goes to the team. Nothing has checked a
 *  calendar, so this does not say "booked". */
export function callSetLine(start: Date, lang: Lang): string {
  return lang === 'hi'
    ? `Thank you, aapki 15-minute call ${when(start, lang)} ke liye set hai. Hum aapko isi number par call karenge.`
    : `Thank you, your 15-minute call is set for ${when(start, lang)}. We will call you on this number.`
}

/** Sent only once the call is on the calendar. */
export function bookedLine(start: Date, lang: Lang): string {
  return lang === 'hi'
    ? `Thank you, aapki 15-minute call ${when(start, lang)} ke liye book ho gayi hai. Hum aapko isi number par call karenge.`
    : `Thank you, your 15-minute call is booked for ${when(start, lang)}. We will call you on this number.`
}

/** The answer to "Ok" or "Thank you" once the call is set. */
export function talkThenLine(start: Date, lang: Lang): string {
  return lang === 'hi'
    ? `Thank you, ${when(start, lang)} par baat karte hain.`
    : `Thank you, we will speak on ${when(start, lang)}.`
}

export const isTalkThenLine = (text: string) =>
  /^Thank you, (we will speak on .+|.+ par baat karte hain)\.$/.test(flat(text))

/** The question that offers call times. The date is always named, because
 *  "kal" alone is misread around midnight. */
export function offerLine(starts: Date[], lang: Lang, now: Date): string {
  const [first, second] = starts
  const today =
    istDateKey(first) === istDateKey(now) && !isAfterMidnight(now)
      ? lang === 'hi' ? 'Aaj, ' : 'today, '
      : ''
  const later =
    second &&
    (istDateKey(second) === istDateKey(first) ? formatIstTime(second) : when(second, lang))
  if (lang === 'hi') return `${today}${when(first, lang)}${later ? ` ya ${later}` : ''} theek rahega?`
  return `Would ${today}${when(first, lang)}${later ? ` or ${later}` : ''} suit you?`
}

const TIME = /\b\d{1,2}(?::\d{2})?\s*(?:baje|am|pm|a\.m|p\.m)\b/i
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*'
const DATE = new RegExp(`\\b(?:\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}|${MONTH}\\s+\\d{1,2})\\b`, 'i')

/** Adds the date to a "kal" or "today" the model put next to a time. */
export function nameDates(text: string, now: Date): string {
  if (!TIME.test(text) || DATE.test(text)) return text
  return text
    .replace(/\b(?:kal|tomorrow)\b/i, (w) => `${w} (${formatIstDate(addDays(now, 1))})`)
    .replace(/\b(?:aaj|today)\b/i, (w) => `${w} (${formatIstDate(now)})`)
}

const TOMORROW = /\b(?:kal|tomorrow|tomorow|tommorow|tmrw|tmr)\b|कल/i
const NAMES_A_DAY =
  /\b(?:aaj|today|parso|mon|tue|wed|thu|fri|sat|sun)(?:s|r|rs|nes|ur)?(?:day)?\b|आज|परसों|\b\d{1,2}(?:st|nd|rd|th|\s*tarikh|\s*tareekh)\b/i

const WHICH_DAY: Record<Lang, string> = {
  en: 'Just to confirm the day: should we call on ',
  hi: 'Bas din confirm kar dijiye: call ',
}

/** Asked when "kal" was said after midnight. */
export function whichDayLine(start: Date, other: Date, lang: Lang): string {
  const [a, b] = start < other ? [start, other] : [other, start]
  return lang === 'hi'
    ? `${WHICH_DAY.hi}${when(a, lang)} chahiye ya ${formatIstDate(b)} ko?`
    : `${WHICH_DAY.en}${formatIstDate(a)} or ${formatIstDate(b)} at ${formatIstTime(b)}?`
}

/**
 * True when the day rests on a customer's "kal" that nobody has put a date
 * to: neither the customer, nor us just before or after it.
 */
export function restsOnKal(
  messages: { role: string; content: string }[],
  start: Date,
): boolean {
  const recent = messages.slice(-8)
  if (recent.some((m) => m.role === 'assistant' && Object.values(WHICH_DAY).some((q) => m.content.startsWith(q)))) {
    return false
  }
  const said = recent.findLastIndex((m) => m.role === 'user' && TOMORROW.test(m.content))
  if (said < 0) return false
  const day = formatIstDate(start)
  const before = recent[said - 1]?.content ?? ''
  if (TOMORROW.test(before) && before.includes(day)) return false
  return !recent
    .slice(said)
    .some((m) =>
      m.role === 'user'
        ? NAMES_A_DAY.test(m.content) || DATE.test(m.content)
        : m.content.includes(day),
    )
}

const STOP_LINES: Record<Lang, string> = {
  en: 'Understood, we will not message you further. Thank you for letting us know.',
  hi: 'Theek hai, hum aapko aage message nahi karenge. Batane ke liye thank you.',
}

export const stopLine = (lang: Lang) => STOP_LINES[lang]
export const isStopLine = (text: string) => Object.values(STOP_LINES).includes(flat(text))

export function unavailableLine(
  problem: SlotProblem | 'taken',
  alternatives: Date[],
  lang: Lang,
): string {
  const reasons = {
    en: {
      taken: 'Sorry, that time is already booked.',
      past: 'Sorry, that time is too soon or has passed.',
      closed: 'We take calls Mon-Fri 11 AM-8 PM and Sat 11 AM-6 PM.',
      too_far: 'We can set calls up to 30 days ahead.',
    },
    hi: {
      taken: 'Sorry, woh time already booked hai.',
      past: 'Sorry, woh time nikal chuka hai ya bahut paas hai.',
      closed: 'Hum calls Mon-Fri 11 AM-8 PM aur Sat 11 AM-6 PM lete hain.',
      too_far: 'Hum 30 din aage tak ki call set kar sakte hain.',
    },
  }
  const options = alternatives.map((a) => when(a, lang)).join(lang === 'hi' ? ' ya ' : ' or ')
  const ask = options
    ? lang === 'hi'
      ? `Kya ${options} theek rahega?`
      : `Would ${options} work for you?`
    : lang === 'hi'
      ? 'Kaunsa aur time theek rahega?'
      : 'Which other time would suit you?'
  return `${reasons[lang][problem]} ${ask}`
}

const NAME_LINES: Record<Lang, string> = {
  en: 'To set the call, may I know your name and your salon name, please?',
  hi: 'Call set karne ke liye, may I know your name aur salon ka naam, please?',
}

export const askNamesLine = (lang: Lang) => NAME_LINES[lang]
export const isAskNamesLine = (text: string) => Object.values(NAME_LINES).includes(flat(text))

/**
 * Last check on model text: the prompt bans emojis and "Bhai", this makes
 * sure. Only the standalone word goes, so a name like Rajubhai is safe.
 */
export function cleanTone(text: string): string {
  const cleaned = text
    .replace(EMOJI, '')
    .replace(/,?[ \t]*\b(?:bhai|bhaiya|bro)\b/giu, '')
    .replace(/[ \t]+([,.!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[\s,.!]+/, '')
    .trim()
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1)
}
