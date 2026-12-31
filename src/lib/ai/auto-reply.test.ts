import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { AiConfig } from './types'

type Row = Record<string, unknown>

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  loadBookingConfig: vi.fn(),
  bookCall: vi.fn(),
  tables: {} as Record<string, Record<string, unknown>[]>,
  refuseClaims: false,
  leads: [] as Record<string, unknown>[],
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('@/lib/booking/config', () => ({ loadBookingConfig: h.loadBookingConfig }))
vi.mock('@/lib/booking/service', async () => {
  const { offerStarts } = await import('@/lib/booking/hours')
  return { bookCall: h.bookCall, timesToOffer: async (_: unknown, now: Date) => offerStarts(now) }
})
vi.mock('./usage', () => ({ logAiUsage: vi.fn() }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
}))

/** In-memory stand-in for the query builder, so tests check what ends up
 *  stored and sent rather than which calls were chained. */
vi.mock('./admin-client', () => {
  class Query {
    private rows: Row[]
    private patch: Row | null = null
    private one = false
    constructor(private table: string) {
      this.rows = h.tables[table] ??= []
    }
    select() { return this }
    update(patch: Row) { this.patch = patch; return this }
    insert(row: Row) { h.tables[this.table].push(row); this.rows = []; return this }
    private keep(f: (r: Row) => boolean) { this.rows = this.rows.filter(f); return this }
    eq(k: string, v: unknown) { return this.keep((r) => r[k] === v) }
    is(k: string, v: unknown) { return this.keep((r) => (r[k] ?? null) === v) }
    in(k: string, v: unknown[]) { return this.keep((r) => v.includes(r[k])) }
    gte(k: string, v: string) { return this.keep((r) => String(r[k]) >= v) }
    order(k: string) {
      this.rows = [...this.rows].sort((a, b) => String(b[k]).localeCompare(String(a[k])))
      return this
    }
    limit(n: number) { this.rows = this.rows.slice(0, n); return this }
    maybeSingle() { this.one = true; return this }
    then(resolve: (v: unknown) => void) {
      if (this.patch) for (const r of this.rows) Object.assign(r, this.patch)
      resolve({ data: this.one ? (this.rows[0] ?? null) : this.rows, error: null })
    }
  }
  return {
    supabaseAdmin: () => ({
      from: (table: string) => new Query(table),
      rpc: async (name: string, args: { max_replies: number }) => {
        if (name === 'record_ai_lead') {
          h.leads.push(args as unknown as Row)
          return { data: 'created', error: null }
        }
        const c = h.tables.conversations[0]
        const ok =
          !h.refuseClaims &&
          (c.ai_reply_count as number) < args.max_replies &&
          !c.ai_autoreply_disabled &&
          !c.assigned_agent_id
        if (ok) c.ai_reply_count = (c.ai_reply_count as number) + 1
        return { data: ok, error: null }
      },
    }),
  }
})

import { dispatchInboundToAiReply, type InboundKind } from './auto-reply'

// Thu 31 Dec 2026, 12:00 PM in India: open.
const NOW = new Date('2026-12-31T06:30:00Z')
let seq = 0
// New for each test: the per-account rate limit is shared by the whole file.
let accountId = ''
let accounts = 0

function add(sender_type: string, content_text: string | null, extra: Row = {}): Row {
  const row = {
    conversation_id: 'conv-1',
    sender_type,
    content_type: 'text',
    content_text,
    message_id: `m${++seq}`,
    ai_generated: false,
    created_at: new Date().toISOString(),
    ...extra,
  }
  h.tables.messages.push(row)
  return row
}

const ROWS: Record<InboundKind, Row> = {
  text: {},
  sticker: { content_type: 'image', media_type: 'image/webp' },
  voice: { content_type: 'audio' },
  photo: { content_type: 'image', media_type: 'image/jpeg' },
  video: { content_type: 'video' },
  document: { content_type: 'document' },
  unreadable: { content_text: '[Unsupported message type: unsupported]' },
}

/** Store a customer message the way the webhook does, then dispatch it. */
async function receive(text: string | null, kind: InboundKind = 'text') {
  vi.advanceTimersByTime(90_000)
  const row = add('customer', text, ROWS[kind])
  await dispatch(row, kind)
  return row
}

const dispatch = (row: Row, inboundKind: InboundKind = 'text') =>
  dispatchInboundToAiReply({
    accountId,
    conversationId: 'conv-1',
    contactId: 'contact-1',
    configOwnerUserId: 'owner-1',
    inboundMessageId: row.message_id as string,
    inboundKind,
  })

const config = (over: Partial<AiConfig> = {}): AiConfig => ({
  provider: 'openai',
  model: 'gpt-test',
  baseUrl: null,
  apiKey: 'sk-test',
  systemPrompt: null,
  isActive: true,
  autoReplyEnabled: true,
  autoReplyMaxPerConversation: 20,
  handoffAgentId: 'anuj',
  embeddingsApiKey: null,
  ...over,
})

const conv = () => h.tables.conversations[0]
// The layout has its own tests, in messages.test.ts.
const sent = () =>
  h.engineSendText.mock.calls.map((c) => (c[0].text as string).replace(/\n\n/g, ' '))
const alerts = () => h.tables.notifications
const says = (text: string, alert = false) => h.generateReply.mockResolvedValue({ text, alert, usage: null })

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.clearAllMocks()
  accountId = `acct-${++accounts}`
  h.refuseClaims = false
  h.tables = {
    automations: [],
    contacts: [{ id: 'contact-1', phone: '919000000001' }],
    messages: [],
    notifications: [],
    conversations: [
      {
        id: 'conv-1',
        assigned_agent_id: null,
        ai_autoreply_disabled: false,
        ai_reply_count: 0,
        ai_handoff_summary: null,
      },
    ],
  }
  h.loadAiConfig.mockResolvedValue(config())
  h.retrieveKnowledge.mockResolvedValue([])
  h.loadBookingConfig.mockResolvedValue(null)
  h.leads = []
  says('Hello!')
  h.engineSendText.mockImplementation(async ({ text }) => {
    vi.advanceTimersByTime(1000)
    add('bot', text, { ai_generated: true })
  })
  h.loadAccountMetaCredentials.mockResolvedValue({ phoneNumberId: 'pn-1', accessToken: 'tok' })
  h.sendTypingIndicator.mockResolvedValue(undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('AI auto-reply: every message gets an answer', () => {
  it('answers and stays on', async () => {
    await receive('hi')
    expect(sent()).toEqual(['Hello!'])
    expect(conv()).toMatchObject({ ai_autoreply_disabled: false, ai_reply_count: 1 })
  })

  it('dates an older conversation, so its "today" is not taken for today', async () => {
    add('bot', 'Perfect, 12 PM today it is!', { created_at: '2026-12-29T18:31:00.000Z' })
    await receive('Hello')
    const prompt = () => h.generateReply.mock.calls.at(-1)![0].systemPrompt as string
    expect(prompt()).toContain(
      'starts "Perfect, 12 PM today it is!" is old. It ended on Wed, 30 Dec at 12:01 AM.',
    )
    // Still dated on the next message of the new conversation.
    await receive('Features?')
    expect(prompt()).toContain('It ended on Wed, 30 Dec at 12:01 AM.')
  })

  it('does not call a running conversation old', async () => {
    await receive('Hello')
    await receive('Features?')
    expect(h.generateReply.mock.calls.at(-1)![0].systemPrompt).not.toContain('is old. It ended')
  })

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.'])
    await receive('returns?')
    expect(h.generateReply.mock.calls[0][0].systemPrompt).toContain('Returns accepted within 30 days.')
  })

  it('alerts the team but keeps answering when a person is needed', async () => {
    says('The team has been informed and will reply here.', true)
    await receive('I want to talk to a person')
    await receive('hello?')
    expect(sent()).toHaveLength(2)
    expect(conv()).toMatchObject({ ai_autoreply_disabled: false, assigned_agent_id: null })
    // One unread alert per chat.
    expect(alerts()).toEqual([
      expect.objectContaining({ user_id: 'anuj', body: 'I want to talk to a person' }),
    ])
  })

  it('retries a failed generation once', async () => {
    h.generateReply.mockRejectedValueOnce(new Error('overloaded'))
    await receive('hi')
    expect(sent()).toEqual(['Hello!'])
    expect(alerts()).toHaveLength(0)
  })

  it.each([
    ['the model keeps failing', () => h.generateReply.mockRejectedValue(new Error('down'))],
    ['the model says nothing', () => says('')],
    ['the model sends a broken marker', () => says('[[CALL|tomorrow]]')],
  ])('sends a follow-up line and alerts the team when %s', async (_, arrange) => {
    arrange()
    await receive('hi')
    expect(sent()).toEqual(['Thank you for your message. We will check and reply here shortly.'])
    expect(alerts()).toHaveLength(1)
    expect(conv().ai_autoreply_disabled).toBe(false)
  })

  it('does not start a second slow attempt it has no time for', async () => {
    h.generateReply.mockImplementation(async () => {
      vi.advanceTimersByTime(30_000)
      throw new Error('timeout')
    })
    await receive('hi')
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(sent()).toHaveLength(1)
  })

  it.each([
    ['voice', 'voice note'],
    ['document', 'file'],
    ['unreadable', 'message'],
  ] as const)('asks the customer to type instead of a %s and stays on', async (kind, word) => {
    await receive(null, kind)
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain(word)
    expect(sent()[0]).toContain('type')
    expect(conv().ai_autoreply_disabled).toBe(false)
  })

  it.each(['photo', 'video'] as const)('says it cannot open a %s and asks the next question', async (kind) => {
    says('What is your salon name?')
    await receive(null, kind)
    expect(sent()).toEqual([`Thank you! I cannot open ${kind}s here. What is your salon name?`])
    expect(conv().ai_autoreply_disabled).toBe(false)
    expect(alerts()[0].body).toMatch(/^\[(Photo|Video)\]$/)
    const { messages, systemPrompt } = h.generateReply.mock.calls[0][0]
    expect(messages.at(-1).content).toMatch(/^\[(Photo|Video), not visible to you\]$/)
    expect(systemPrompt).toContain(`The newest message is a ${kind} without text`)
  })

  it('uses Hinglish for a photo in a Hinglish chat', async () => {
    await receive('Demo chahiye')
    says('Aapke salon ka naam kya hai?')
    await receive(null, 'photo')
    expect(sent().at(-1)).toBe(
      'Thank you! Main yahan photo open nahi kar sakta. Aapke salon ka naam kya hai?',
    )
  })

  it('still answers a photo when the model fails', async () => {
    h.generateReply.mockRejectedValue(new Error('down'))
    await receive(null, 'photo')
    expect(sent()).toEqual(['Thank you for your message. We will check and reply here shortly.'])
  })

  it('answers an album once, in whichever order it is handled', async () => {
    const [a, b, c] = [1, 2, 3].map(() => add('customer', null, ROWS.photo))
    for (const row of [c, a, b]) await dispatch(row, 'photo')
    expect(sent()).toHaveLength(1)
    // One more straight after the answer.
    vi.advanceTimersByTime(10_000)
    await dispatch(add('customer', null, ROWS.video), 'video')
    expect(sent()).toHaveLength(1)
  })

  it('answers an album stamped the same second as the reply before it', async () => {
    await receive('Hello team please')
    const album = [1, 2].map(() =>
      add('customer', null, { ...ROWS.photo, created_at: new Date(Date.now() - 500).toISOString() }),
    )
    for (const row of album) await dispatch(row, 'photo')
    expect(sent()).toHaveLength(2)
  })

  it('answers a photo that follows a new question', async () => {
    await receive(null, 'photo')
    vi.advanceTimersByTime(5000)
    const question = add('customer', 'What is the price?')
    vi.advanceTimersByTime(2000)
    const photo = add('customer', null, ROWS.photo)
    await dispatch(question)
    await dispatch(photo, 'photo')
    expect(sent()).toHaveLength(2)
  })

  it('answers the caption of a photo', async () => {
    await dispatch(add('customer', 'Is this camera supported?', ROWS.photo))
    expect(sent()).toEqual(['Hello!'])
    expect(h.generateReply.mock.calls[0][0].messages.at(-1).content).toBe(
      '[Photo, not visible to you] Is this camera supported?',
    )
  })

  it('answers a sticker', async () => {
    await receive(null, 'sticker')
    expect(h.generateReply.mock.calls[0][0].messages.at(-1).content).toBe('[Sticker]')
    expect(sent()).toEqual(['Hello!'])
  })

  it('leaves the reply to a newer text, but not to a newer voice note', async () => {
    const first = add('customer', 'Demo chahiye')
    vi.advanceTimersByTime(2000)
    const second = add('customer', 'Salon ke liye')
    await dispatch(first)
    expect(sent()).toHaveLength(0)
    await dispatch(second)
    expect(sent()).toHaveLength(1)

    vi.advanceTimersByTime(90_000)
    const text = add('customer', 'Price?')
    vi.advanceTimersByTime(2000)
    add('customer', null, ROWS.voice)
    await dispatch(text)
    expect(sent()).toHaveLength(2)
  })

  it('answers both of two messages with the same WhatsApp second', async () => {
    const first = add('customer', 'hi')
    const second = add('customer', 'price?')
    await dispatch(second)
    await dispatch(first)
    expect(sent()).toHaveLength(2)
  })

  it('removes emojis and "Bhai" the model used anyway', async () => {
    says('Bilkul bhai, demo ho jayega 👍 Aapka naam?')
    await receive('demo')
    expect(sent()).toEqual(['Bilkul, demo ho jayega Aapka naam?'])
  })

  it('alerts the team when WhatsApp refuses the send', async () => {
    h.engineSendText.mockRejectedValue(new Error('Meta 400'))
    await receive('hi')
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(alerts()).toHaveLength(1)
  })
})

describe('AI auto-reply: booking on the calendar', () => {
  beforeEach(() => {
    h.loadBookingConfig.mockResolvedValue({ calendarId: 'rm@example.com' })
    says('[[CALL|2027-01-01|12:00|Vinita|Glow Salon]]')
  })

  it('confirms a booked call, then hands over', async () => {
    h.bookCall.mockResolvedValue({ kind: 'booked' })
    await receive('Tomorrow 12 is fine')
    expect(h.loadBookingConfig).toHaveBeenCalledWith(expect.anything(), accountId, '919000000001')
    expect(sent()).toEqual([
      'Thank you, your 15-minute call is booked for Fri, 1 Jan at 12:00 PM. We will call you on this number.',
    ])
    expect(conv()).toMatchObject({ ai_autoreply_disabled: true, assigned_agent_id: 'anuj' })
    expect(conv().ai_handoff_summary).toContain('Call booked on the calendar for Fri, 1 Jan')
  })

  it('offers other times when the slot is taken, and stays on', async () => {
    h.bookCall.mockResolvedValue({
      kind: 'unavailable',
      problem: 'taken',
      alternatives: [new Date('2027-01-01T07:00:00Z')],
    })
    await receive('Tomorrow 12 is fine')
    expect(sent()).toEqual([
      'Sorry, that time is already booked. Would Fri, 1 Jan at 12:30 PM work for you?',
    ])
    expect(conv().ai_autoreply_disabled).toBe(false)
  })

  it('never says booked when the calendar fails, and passes the time on', async () => {
    h.bookCall.mockRejectedValue(new Error('Google 503'))
    await receive('Tomorrow 12 is fine')
    expect(sent()).toEqual(['Thank you for your message. We will check and reply here shortly.'])
    expect(conv()).toMatchObject({ ai_autoreply_disabled: true, assigned_agent_id: 'anuj' })
    expect(conv().ai_handoff_summary).toContain('nothing is booked. Customer wants Fri, 1 Jan at 12:00 PM')
  })

  it('asks for missing names before touching the calendar', async () => {
    says('[[CALL|2027-01-01|12:00||]]')
    await receive('Tomorrow 12 is fine')
    expect(sent()[0]).toContain('may I know your name')
    expect(h.bookCall).not.toHaveBeenCalled()
  })
})

describe('AI auto-reply: handing over', () => {
  it('confirms an agreed call time, then hands over with the details', async () => {
    says('[[CALL|2027-01-01|12:00|Vinita|Glow Salon]]')
    await receive('Tomorrow 12 is fine')
    expect(sent()).toEqual([
      'Thank you, your 15-minute call is set for Fri, 1 Jan at 12:00 PM. We will call you on this number.',
    ])
    expect(conv()).toMatchObject({ ai_autoreply_disabled: true, assigned_agent_id: 'anuj' })
    expect(conv().ai_handoff_summary).toContain(
      'Call set for Fri, 1 Jan at 12:00 PM. Name: Vinita. Salon: Glow Salon.',
    )
  })

  it.each([
    ['a Sunday', '2027-01-03|12:00', 'We take calls'],
    ['a time that has passed', '2026-12-31|11:00', 'has passed'],
    ['an unreadable time', '2026-02-31|noon', 'We take calls'],
  ])('offers other times for %s and stays on', async (_, slot, text) => {
    says(`[[CALL|${slot}|Vinita|Glow]]`)
    await receive('call me then')
    expect(sent()[0]).toContain(text)
    expect(sent()[0]).toMatch(/Would .+ or .+ work for you\?/)
    expect(conv().ai_autoreply_disabled).toBe(false)
  })

  it('asks for missing names once, then sets the call without them', async () => {
    says('[[CALL|2027-01-01|12:00||]]')
    await receive('Tomorrow 12 is fine')
    expect(sent()[0]).toContain('may I know your name')
    expect(conv().ai_autoreply_disabled).toBe(false)
    await receive('Just call me')
    expect(sent()[1]).toContain('call is set for')
    expect(conv().ai_autoreply_disabled).toBe(true)
  })

  it('answers 20 times, then says so and hands over', async () => {
    conv().ai_reply_count = 19
    await receive('one')
    expect(conv().ai_autoreply_disabled).toBe(false)
    await receive('two')
    expect(sent()).toEqual(['Hello!', expect.stringMatching(/^Thank you for your message/)])
    expect(conv()).toMatchObject({ ai_autoreply_disabled: true, assigned_agent_id: 'anuj' })
  })

  it('hands over when a concurrent message took the last reply', async () => {
    h.refuseClaims = true
    await receive('hi')
    expect(sent()).toEqual([expect.stringMatching(/^Thank you for your message/)])
    expect(conv().ai_autoreply_disabled).toBe(true)
  })

  it('honours a request to stop and stays quiet afterwards', async () => {
    says('[[STOP]]')
    await receive('Please stop messaging me')
    expect(sent()[0]).toContain('will not message you further')
    await receive('ok')
    expect(sent()).toHaveLength(1)
  })

  it('acknowledges a message after handover once, and alerts the team', async () => {
    says('[[CALL|2027-01-01|12:00|Vinita|Glow]]')
    await receive('Tomorrow 12')
    await receive('Can we make it 3 PM?')
    await receive('Hello?')
    expect(sent()).toHaveLength(2)
    expect(sent()[1]).toMatch(/^Thank you for your message/)
    expect(alerts()).toHaveLength(1)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
  })

  it('stays out once a person has replied after handover', async () => {
    Object.assign(conv(), { ai_autoreply_disabled: true, ai_handoff_summary: 'x', assigned_agent_id: 'anuj' })
    add('agent', 'Hi, Anuj here')
    await receive('Thanks')
    expect(sent()).toHaveLength(0)
  })
})

describe('AI auto-reply: pipeline leads', () => {
  const CALL = '[[CALL|2027-01-01|12:00|Vinita|Glow Salon]]'

  it('a call on the calendar is a new lead, named after the salon', async () => {
    h.loadBookingConfig.mockResolvedValue({ calendarId: 'rm@example.com' })
    h.bookCall.mockResolvedValue({ kind: 'booked' })
    says(CALL)
    await receive('Tomorrow 12 is fine')
    expect(h.leads).toEqual([
      expect.objectContaining({
        p_contact_id: 'contact-1',
        p_assigned_user_id: 'anuj',
        p_role: 'new_lead',
        p_title: 'Glow Salon',
        p_note: expect.stringContaining('Call booked on the calendar for Fri, 1 Jan at 12:00 PM'),
      }),
    ])
  })

  it.each([
    ['an agreed call is not on the calendar', () => says(CALL), 'Not on the calendar yet'],
    ['the customer wants a person', () => says('The team has been informed.', true), 'Needs a person: "hello"'],
    ['the AI has no answer', () => says(''), 'The AI could not answer: "hello"'],
    ['the limit is reached', () => { conv().ai_reply_count = 20 }, 'Reply limit reached.'],
  ])('needs a human when %s', async (_, setup, reason) => {
    setup()
    await receive('hello')
    expect(h.leads).toHaveLength(1)
    expect(h.leads[0]).toMatchObject({ p_role: 'human_needed', p_note: expect.stringContaining(reason) })
  })

  it.each([
    ['a chat the AI is handling', () => says('Which salon?')],
    ['a customer who wants no more messages', () => says('[[STOP]]')],
  ])('leaves out %s', async (_, setup) => {
    setup()
    await receive('hello')
    expect(sent()).toHaveLength(1)
    expect(h.leads).toEqual([])
  })
})

describe('AI auto-reply: when it must not speak', () => {
  it.each([
    ['AI is not configured', () => h.loadAiConfig.mockResolvedValue(null)],
    ['auto-reply is off', () => h.loadAiConfig.mockResolvedValue(config({ autoReplyEnabled: false }))],
    ['a person is assigned', () => { conv().assigned_agent_id = 'anuj' }],
    ['a person paused the AI', () => { conv().ai_autoreply_disabled = true }],
  ])('is silent when %s', async (_, arrange) => {
    arrange()
    await receive('hi')
    await receive(null, 'voice')
    expect(sent()).toHaveLength(0)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('stands down for an automation that answered, not one that is waiting', async () => {
    h.tables.automations = [{ id: 'a', account_id: accountId, is_active: true, trigger_type: 'new_message_received' }]
    await receive('hi')
    expect(sent()).toHaveLength(1)
    vi.advanceTimersByTime(90_000)
    const row = add('customer', 'price')
    vi.advanceTimersByTime(500)
    add('bot', 'Our automation reply')
    await dispatch(row)
    expect(sent()).toHaveLength(1)
  })
})

describe('AI auto-reply: typing indicator (#527)', () => {
  it('shows "typing…" before calling the model', async () => {
    const row = await receive('hi')
    expect(h.sendTypingIndicator).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      messageId: row.message_id,
    })
    expect(h.sendTypingIndicator.mock.invocationCallOrder[0]).toBeLessThan(
      h.generateReply.mock.invocationCallOrder[0],
    )
  })

  it.each([
    ['the indicator fails', () => h.sendTypingIndicator.mockRejectedValue(new Error('400'))],
    ['the credentials cannot be loaded', () => h.loadAccountMetaCredentials.mockRejectedValue(new Error('none'))],
  ])('still replies when %s', async (_, arrange) => {
    arrange()
    await receive('hi')
    expect(sent()).toEqual(['Hello!'])
  })
})

describe('AI auto-reply: call days and closing the chat', () => {
  // Thu 31 Dec 2026, 12:20 AM in India.
  const MIDNIGHT = new Date('2026-12-30T18:50:00Z')
  const prompt = () => h.generateReply.mock.calls.at(-1)![0].systemPrompt as string
  beforeEach(() => {
    h.loadBookingConfig.mockResolvedValue({})
    h.bookCall.mockResolvedValue({ kind: 'booked' })
  })

  it('offers the same day after midnight, in the customer language', async () => {
    vi.setSystemTime(MIDNIGHT)
    await receive('More info')
    expect(prompt()).toContain('"Would Thu, 31 Dec at 11:00 AM or 2:00 PM suit you?"')
    expect(prompt()).toContain('write this reply in English')
    await receive('Demo chahiye')
    expect(prompt()).toContain('"Thu, 31 Dec ko 11:00 AM ya 2:00 PM theek rahega?"')
  })

  it('still answers when the call times cannot be worked out', async () => {
    h.loadBookingConfig.mockRejectedValue(new Error('down'))
    await receive('Hello')
    expect(sent()).toEqual(['Hello!'])
  })

  it('asks once which day a "kal" after midnight means, then books', async () => {
    vi.setSystemTime(MIDNIGHT)
    says('[[CALL|2027-01-01|12:00|Vinita|Glow]]')
    await receive('Kal 12 baje call karo')
    expect(sent()).toEqual([
      'Bas din confirm kar dijiye: call Thu, 31 Dec ko 12:00 PM chahiye ya Fri, 1 Jan ko?',
    ])
    expect(h.bookCall).not.toHaveBeenCalled()
    says('[[CALL|2026-12-31|12:00|Vinita|Glow]]')
    await receive('Kal')
    expect(sent()[1]).toContain('Thu, 31 Dec ko 12:00 PM ke liye book ho gayi hai')
  })

  it('takes "kal" as the next day during the day', async () => {
    says('[[CALL|2027-01-01|12:00|Vinita|Glow]]')
    await receive('Kal 12 baje call karo')
    expect(sent()[0]).toContain('Fri, 1 Jan')
    expect(sent()[0]).toContain('book ho gayi hai')
  })

  it('answers "Ok" after a booking with the call, once and without an alert', async () => {
    vi.setSystemTime(MIDNIGHT)
    says('[[CALL|2027-01-01|12:00|Vinita|Glow]]')
    await receive('Friday 12 baje call karo')
    await receive('Ok')
    await receive('Thank you')
    expect(sent().slice(1)).toEqual(['Thank you, Fri, 1 Jan ko 12:00 PM par baat karte hain.'])
    expect(alerts()).toHaveLength(0)
    await receive('Price kya hai?')
    expect(sent()).toHaveLength(3)
    expect(sent()[2]).toContain('ke baad yahin reply karenge')
    expect(alerts()).toHaveLength(1)
  })
})
