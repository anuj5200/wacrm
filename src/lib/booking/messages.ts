import { formatIstDate, formatIstTime, isOpenNow, nextOpening, type SlotProblem } from './hours'

// Fixed customer lines. Dates, times and promises are written here rather
// than by the model, so the customer is only told what really happened.
// House style: 1-2 short lines, no emojis, no slang.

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

/** What a click-to-WhatsApp ad types for the customer. It says nothing about
 *  their language. */
const AD_PREFILL = /^\W*(hello|hi)?\W*can i get more info(rmation)? (on|about) this\W*$/i

/** Hinglish or Hindi script gets the Hinglish line; anything else English. */
export function detectLang(customerTexts: string[]): Lang {
  for (const raw of [...customerTexts].reverse()) {
    // Our own marks, such as "[Photo, not visible to you]", are English.
    const text = raw.replace(/\[[^\]]*\]/g, '')
    if (/[\u0900-\u097F]/.test(text)) return 'hi'
    if (AD_PREFILL.test(text)) continue
    const words = text.toLowerCase().match(/[a-z]+/g) ?? []
    if (words.some((w) => HINGLISH.has(w))) return 'hi'
    // Names and short answers ("Ok", "Vinita, Ram Salon") say nothing
    // about language, so look further back.
    if (words.length >= 3 && words.some((w) => ENGLISH.has(w))) return 'en'
  }
  return 'en'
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

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u200D\uFE0F]/gu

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
