import { formatIstDate, formatIstTime, isOpenNow, nextOpening } from './hours'

// Fixed customer lines. Dates, times and promises are written here rather
// than by the model, so the customer is only told what really happened.
// House style: 1-2 short lines, no emojis, no slang.

export type Lang = 'en' | 'hi'

const HINGLISH = new Set(
  ('hai hain kya kaise kitna kitne kab kal aaj abhi mera meri mere aap aapka aapki ' +
    'chahiye karo karna karte nahi nahin haan bhai batao bataiye mujhe hum humara ' +
    'theek thik accha acha baje shaam subah dopahar bhejo milega hoga wala ye yeh woh ko ka ki').split(' '),
)

/** Hinglish or Hindi script gets the Hinglish line; anything else English. */
export function detectLang(customerTexts: string[]): Lang {
  for (const text of [...customerTexts].reverse()) {
    if (/[\u0900-\u097F]/.test(text)) return 'hi'
    const words = text.toLowerCase().match(/[a-z]+/g) ?? []
    if (words.some((w) => HINGLISH.has(w))) return 'hi'
    // One-word answers ("Ok", "Vinita") say nothing about language.
    if (words.length >= 3) return 'en'
  }
  return 'en'
}

const when = (at: Date, lang: Lang) =>
  lang === 'hi'
    ? `${formatIstDate(at)} ko ${formatIstTime(at)}`
    : `${formatIstDate(at)} at ${formatIstTime(at)}`

export type HandoffReason = 'model' | 'limit' | 'voice' | 'photo' | 'video' | 'document'

const MEDIA_EN: Partial<Record<HandoffReason, string>> = {
  voice: 'voice note', photo: 'photo', video: 'video', document: 'file',
}

export function handoffLine(reason: HandoffReason, lang: Lang, now: Date): string {
  const media = MEDIA_EN[reason]
  const opening = nextOpening(now)
  if (lang === 'hi') {
    const thanks = media ? `Thank you, aapka ${media} mil gaya.` : 'Thank you for your message.'
    return isOpenNow(now)
      ? `${thanks} Hum check karke yahin jaldi reply karenge.`
      : `${thanks} Hum ${when(opening, lang)} ke baad yahin reply karenge.`
  }
  const thanks = media ? `Thank you, we have received your ${media}.` : 'Thank you for your message.'
  return isOpenNow(now)
    ? `${thanks} We will check and reply here shortly.`
    : `${thanks} We will check and reply here after ${formatIstTime(opening)} on ${formatIstDate(opening)}.`
}

export function unreadableLine(lang: Lang): string {
  return lang === 'hi'
    ? 'Sorry, aapka message yahan open nahi ho paya. Kya aap please use type karke bhej sakte hain?'
    : 'Sorry, we could not open that message here. Could you please type it instead?'
}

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
