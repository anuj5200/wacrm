import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'
import { aiContextMessageLimit } from './defaults'

interface DbMessage {
  sender_type: 'customer' | 'agent' | 'bot'
  content_type?: string
  content_text: string | null
  media_type?: string | null
  created_at?: string
}

/**
 * Fetch the last N text messages of a conversation and map them to the
 * provider-neutral chat shape. Customer messages become `user`; agent
 * and bot messages become `assistant`. Photos and videos are kept with any
 * caption, marked so the model knows it cannot see them, and so are
 * stickers, shared locations and button taps. Templates and other media
 * are excluded.
 *
 * Ordered oldest-first (chronological) so the transcript reads
 * naturally and the most recent customer message lands last.
 */
export async function buildConversationContext(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
): Promise<ChatMessage[]> {
  return (await loadMessages(db, conversationId, limit)).map(toChatMessage)
}

/** Messages typed closer together than this count as one message. The bot
 *  normally answers well within it. */
const SAME_BURST_MS = 60_000

/** A longer silence than this starts a new conversation. */
const NEW_TALK_MS = 2 * 60 * 60_000

/** Where an older conversation in the history ended. The model sees no
 *  dates, so without this it reads an old "12 PM today" as today. */
export interface EarlierTalk {
  lastText: string
  endedAt: Date
}

/**
 * The same history for the auto-reply bot, with customer messages that
 * never got an answer (sent while the bot was off, or before a person
 * switched it back on) taken out of the turn being answered.
 *
 * Providers merge consecutive customer messages into one turn. Left in,
 * the request that caused a handoff was read as part of every later
 * message, so the bot handed off again on a plain "Hi" each time it was
 * switched back on.
 */
export async function buildAutoReplyContext(
  db: SupabaseClient,
  conversationId: string,
): Promise<{ messages: ChatMessage[]; unanswered: string[]; earlier: EarlierTalk | null }> {
  const rows = await loadMessages(db, conversationId, aiContextMessageLimit())
  let first = rows.length - 1
  while (
    first > 0 &&
    rows[first - 1].sender_type === 'customer' &&
    Date.parse(rows[first].created_at ?? '') -
      Date.parse(rows[first - 1].created_at ?? '') <=
      SAME_BURST_MS
  ) {
    first--
  }
  let old = first
  while (old > 0 && rows[old - 1].sender_type === 'customer') old--
  const kept = [...rows.slice(0, old), ...rows.slice(Math.max(first, 0))]
  const sentAt = (m: DbMessage) => Date.parse(m.created_at ?? '')
  let start = kept.length - 1
  while (start > 0 && !(sentAt(kept[start]) - sentAt(kept[start - 1]) > NEW_TALK_MS)) start--
  return {
    messages: kept.map(toChatMessage),
    earlier:
      start > 0
        ? {
            lastText: toChatMessage(kept[start - 1]).content,
            endedAt: new Date(sentAt(kept[start - 1])),
          }
        : null,
    unanswered: rows.slice(old, Math.max(first, 0)).map((m) => toChatMessage(m).content),
  }
}

async function loadMessages(
  db: SupabaseClient,
  conversationId: string,
  limit: number,
): Promise<DbMessage[]> {
  const { data, error } = await db
    .from('messages')
    .select('sender_type, content_type, content_text, media_type, created_at')
    .eq('conversation_id', conversationId)
    .in('content_type', ['text', 'image', 'video', 'location', 'interactive'])
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw error

  const rows = ((data ?? []) as DbMessage[]).reverse()
  return rows
    .filter(
      (m) =>
        (m.content_text?.trim() || m.content_type === 'image' || m.content_type === 'video') &&
        // The inbox placeholder for a message WhatsApp did not pass on. It
        // reads as a system error to the model, which then hands off.
        !m.content_text?.startsWith('[Unsupported message type'),
    )
}

function toChatMessage(m: DbMessage): ChatMessage {
  const text = m.content_text?.trim() ?? ''
  if (m.content_type === 'image' && m.media_type === 'image/webp' && !text) {
    return { role: m.sender_type === 'customer' ? 'user' : 'assistant', content: '[Sticker]' }
  }
  const media =
    m.content_type === 'image' ? 'Photo' : m.content_type === 'video' ? 'Video' : null
  if (m.content_type === 'location') return { role: 'user', content: `[Location] ${text}` }
  return {
    role: m.sender_type === 'customer' ? 'user' : 'assistant',
    content: media ? `[${media}, not visible to you] ${text}`.trim() : text,
  }
}
