import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildAutoReplyContext, buildConversationContext } from './context'

/** Minimal fake matching the query chain in buildConversationContext:
 *  from().select().eq().in().order().limit() → { data, error }. */
function fakeDb(rows: unknown[]): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    in: () => chain,
    order: () => chain,
    limit: () => Promise.resolve({ data: rows, error: null }),
  }
  return chain as unknown as SupabaseClient
}

describe('buildConversationContext', () => {
  it('maps sender_type to role and returns chronological order', async () => {
    // DB returns newest-first (created_at DESC); the fn reverses it.
    const rows = [
      { sender_type: 'customer', content_text: 'third' },
      { sender_type: 'agent', content_text: 'second' },
      { sender_type: 'customer', content_text: 'first' },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ])
  })

  it('treats bot messages as assistant', async () => {
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'bot', content_text: 'auto reply' }]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'assistant', content: 'auto reply' }])
  })

  it('drops empty / whitespace-only messages', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_text: '   ' },
        { sender_type: 'customer', content_text: null },
        { sender_type: 'customer', content_text: 'real' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'real' }])
  })

  it('keeps photo captions and says the photo itself was not seen', async () => {
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'customer', content_type: 'image', content_text: 'my salon' }]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: '[Photo, not visible to you] my salon' }])
  })
})

describe('buildAutoReplyContext', () => {
  const row = (sender_type: string, content_text: string, time: string) => ({
    sender_type,
    content_type: 'text',
    content_text,
    created_at: `2026-12-30T${time}Z`,
  })
  const load = (...rows: ReturnType<typeof row>[]) =>
    buildAutoReplyContext(fakeDb([...rows].reverse()), 'conv-1')

  it('does not fold an old unanswered request into the newest message', async () => {
    const out = await load(
      row('bot', 'Which time suits you?', '09:00:00'),
      row('customer', 'Send me a calendar link', '09:15:00'),
      row('customer', 'Yo', '11:01:00'),
      row('customer', 'Demo chahiye', '11:06:00'),
    )
    expect(out.messages).toEqual([
      { role: 'assistant', content: 'Which time suits you?' },
      { role: 'user', content: 'Demo chahiye' },
    ])
    expect(out.unanswered).toEqual(['Send me a calendar link', 'Yo'])
  })

  it('keeps messages typed in one go together', async () => {
    const out = await load(
      row('customer', 'I want to talk to a person', '11:00:00'),
      row('customer', 'hello?', '11:00:20'),
    )
    expect(out.messages).toHaveLength(2)
    expect(out.unanswered).toEqual([])
  })

  it('handles an empty history', async () => {
    expect(await load()).toEqual({ messages: [], unanswered: [], earlier: null })
  })
})
