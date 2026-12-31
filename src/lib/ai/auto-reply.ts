import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildAutoReplyContext, type EarlierTalk } from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { buildSystemPrompt, parseChatAction, usableName, type ChatAction } from './defaults'
import {
  detailsPrompt,
  loadContactDetails,
  parseLearnedDetails,
  saveLearnedDetails,
  withCallNames,
} from './details'
import { buildHandoffSummary } from './handoff'
import { recordLead, type Lead } from './leads'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import type { AiConfig, ChatMessage } from './types'
import {
  addDays,
  formatIstDate,
  formatIstTime,
  freeStarts,
  isAfterMidnight,
  istDateKey,
  offerStarts,
  parseIst,
  parseUpcoming,
  slotProblem,
} from '@/lib/booking/hours'
import { loadBookingConfig } from '@/lib/booking/config'
import { bookCall, timesToOffer } from '@/lib/booking/service'
import {
  askNamesLine,
  askToTypeLine,
  bookedLine,
  callSetLine,
  cannotOpenLine,
  cleanTone,
  detectLang,
  followUpLine,
  isAck,
  isAskNamesLine,
  isCannotOpenLine,
  isFollowUpLine,
  isSameLine,
  isStopLine,
  isTalkThenLine,
  nameDates,
  offerLine,
  restsOnKal,
  spaceLines,
  stopLine,
  talkThenLine,
  unavailableLine,
  whichDayLine,
  type Lang,
  type UnreadKind,
} from '@/lib/booking/messages'
import {
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send'
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'

/**
 * What arrived. `text` (including captions, button taps and locations),
 * stickers, photos and videos are answered by the model. The rest it cannot
 * read, so the customer is asked to type.
 */
export type InboundKind = 'text' | 'sticker' | 'photo' | 'video' | UnreadKind

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** Meta's wamid of the customer message we're replying to. When set,
   *  a typing indicator (which also marks it read) is shown while the
   *  reply is generated. Optional so older callers keep working. */
  inboundMessageId?: string
  /** Defaults to `text`. */
  inboundKind?: InboundKind
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * The rule: while the AI owns a chat, every message gets a reply. It stops
 * only when a call time is agreed, the reply cap is reached, or the
 * customer asks for no more messages, and each of those sends one line and
 * passes the chat to the handoff agent. When the model fails or wants a
 * person to look, the customer still gets a reply, the agent is alerted
 * and the AI stays on.
 *
 * Silent only when:
 *   - AI off / auto-reply disabled for the account
 *   - a person has the chat (see `acknowledgeAfterHandover`)
 *   - an automation already answered this message
 *   - a newer message is about to be answered together with this one
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
    inboundKind = 'text',
  } = args

  try {
    const db = supabaseAdmin()

    const config = await loadAiConfig(accountId)
    if (!config || !config.autoReplyEnabled) return

    if (await automationReplied(db, accountId, conversationId, inboundMessageId)) return

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count, ai_handoff_summary')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) {
      console.error('[ai auto-reply] conversation lookup failed:', convErr)
      return
    }

    const { messages, unanswered, earlier } = await loadContext(db, conversationId)
    const thread: Thread = {
      db,
      config,
      messages,
      lang: detectLang([
        // Our own replies count last, for a chat opened by an ad's text.
        ...messages.filter((m) => m.role === 'assistant').map((m) => m.content),
        ...unanswered,
        ...messages.filter((m) => m.role === 'user').map((m) => m.content),
      ]),
      replyCount: conv.ai_reply_count ?? 0,
      accountId,
      conversationId,
      contactId,
      userId: configOwnerUserId,
    }

    if (conv.ai_autoreply_disabled) {
      // The note is only there when the AI itself handed the chat over.
      if (conv.ai_handoff_summary) {
        await acknowledgeAfterHandover(thread, inboundKind === 'text', conv.ai_handoff_summary)
      }
      return
    }
    if (conv.assigned_agent_id) return // a human owns this thread

    if (inboundKind === 'voice' || inboundKind === 'document' || inboundKind === 'unreadable') {
      await askToType(thread, inboundKind)
      return
    }
    const media =
      inboundKind === 'photo' || inboundKind === 'video'
        ? { kind: inboundKind, opening: cannotOpenLine(inboundKind, thread.lang) }
        : null
    if (media && (await answeredWithOtherMedia(db, conversationId, inboundMessageId))) return
    if (messages.length === 0) {
      await askToType(thread, 'unreadable')
      return
    }

    // The authoritative cap check is the atomic claim in `reply` (this
    // read can race a concurrent inbound).
    if (await atReplyCap(thread)) return

    // Show the customer "typing…" (and mark their message read) while the
    // retrieval + LLM round trips run. Meta clears the indicator after
    // 25 s or when our reply lands, whichever is first. Strictly
    // best-effort: a failed indicator must never cost us the reply.
    if (inboundMessageId) {
      await showTypingIndicator(db, accountId, inboundMessageId)
    }

    const [details, customerName, offer] = await Promise.all([
      loadContactDetails(db, accountId, contactId),
      loadCustomerName(db, contactId),
      // Never worth losing the reply over.
      loadOffer(thread).catch((err) => {
        console.error('[ai auto-reply] could not work out call times:', err)
        return null
      }),
    ])
    const draft = await draftReply(
      thread,
      unanswered,
      earlier,
      media,
      details && detailsPrompt(details),
      customerName,
      offer,
    )
    const action = draft && parseChatAction(draft.text)

    // Before the check below: the answer may be left to a newer message, but
    // what the customer has said is known now.
    if (draft && details) {
      const learned = parseLearnedDetails(draft.text, details.fields)
      await saveLearnedDetails(
        db,
        accountId,
        contactId,
        action?.kind === 'call' ? withCallNames(learned, details.fields, action) : learned,
      )
    }

    if (
      inboundMessageId &&
      ((await newerInboundWillBeAnswered(db, conversationId, inboundMessageId)) ||
        (media && (await answeredWithOtherMedia(db, conversationId, inboundMessageId))))
    ) {
      return
    }

    if (action) {
      await runAction(thread, action)
      return
    }

    // Anything else that looks like a marker is never for the customer, nor
    // is one that was cut short.
    const text = nameDates(
      cleanTone((draft?.text ?? '').replace(/\[\[[^\]]*(\]\]?|$)/g, '')),
      new Date(),
    )
    // A person can open the photo or video in the inbox.
    if (!text || draft?.alert || media) await alertTeam(thread)
    if (!text || draft?.alert) {
      const asked = latestUserMessage(messages).replace(/\s+/g, ' ').slice(0, 160)
      await addLead(thread, {
        role: 'human_needed',
        reason: text ? `Needs a person: "${asked}"` : `The AI could not answer: "${asked}"`,
      })
    }
    const answer = text || followUpLine(thread.lang, new Date())
    await reply(thread, media && text ? `${media.opening} ${text}` : answer)
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}

/** One conversation being answered, and how to reach the customer. */
interface Thread {
  db: ReturnType<typeof supabaseAdmin>
  config: AiConfig
  messages: ChatMessage[]
  lang: Lang
  replyCount: number
  accountId: string
  conversationId: string
  contactId: string
  userId: string
}

async function say(thread: Thread, text: string): Promise<void> {
  const { accountId, userId, conversationId, contactId } = thread
  try {
    await engineSendText({
      accountId,
      userId,
      conversationId,
      contactId,
      text: spaceLines(text),
      aiGenerated: true,
    })
  } catch (err) {
    // Not re-sent: WhatsApp may have accepted it before the error.
    await alertTeam(thread)
    throw err
  }
}

/** Send one counted AI reply. */
async function reply(thread: Thread, text: string): Promise<void> {
  if (await claimReplySlot(thread)) await say(thread, text)
  // A concurrent message took the last slot. Does nothing when the slot
  // was refused because a person has just taken the chat.
  else await capReached(thread)
}

/** The history, or none if it cannot be read: a lookup error must not
 *  leave the customer without an answer. */
async function loadContext(
  db: Thread['db'],
  conversationId: string,
): Promise<{ messages: ChatMessage[]; unanswered: string[]; earlier: EarlierTalk | null }> {
  try {
    return await buildAutoReplyContext(db, conversationId)
  } catch (err) {
    console.error('[ai auto-reply] history lookup failed:', err)
    return { messages: [], unanswered: [], earlier: null }
  }
}

/** The saved name, or the one on their WhatsApp profile. */
async function loadCustomerName(db: Thread['db'], contactId: string): Promise<string | null> {
  const { data } = await db.from('contacts').select('name').eq('id', contactId).maybeSingle()
  return usableName(data?.name as string | null | undefined)
}

/** The question that offers the earliest free call times. */
async function loadOffer(thread: Thread): Promise<string | null> {
  const { db, accountId, contactId, lang } = thread
  const now = new Date()
  const booking = await loadBookingConfig(db, accountId, await loadPhone(db, contactId))
  const starts = await timesToOffer(booking, now)
  return starts.length > 0 ? offerLine(starts, lang, now) : null
}

async function loadPhone(db: Thread['db'], contactId: string): Promise<string | null> {
  const { data } = await db.from('contacts').select('phone').eq('id', contactId).maybeSingle()
  return (data?.phone as string | null | undefined) || null
}

const languageName = (lang: Lang) =>
  lang === 'hi' ? 'Hinglish (Hindi in English letters)' : 'English'

/** Retry only while a second full attempt still fits in the webhook's 60 s. */
const RETRY_WITHIN_MS = 15_000

/** The model's answer, or null when it could not give one. */
async function draftReply(
  thread: Thread,
  unanswered: string[],
  earlier: EarlierTalk | null,
  media: { kind: 'photo' | 'video'; opening: string } | null,
  details: string | null,
  customerName: string | null,
  offer: string | null,
): Promise<{ text: string; alert: boolean } | null> {
  const { db, config, messages, accountId, conversationId } = thread

  // Account-wide throttle on the shared BYO key. The per-conversation
  // cap bounds one thread; this bounds a burst across many threads (a
  // marketing blast landing 200 replies at once) so we never run the
  // owner's key past the provider's rate limit.
  const acctLimit = checkRateLimit(
    `ai-autoreply:${accountId}`,
    RATE_LIMITS.aiAutoReplyAccount,
  )
  if (!acctLimit.success) {
    console.warn(`[ai auto-reply] account ${accountId} hit the per-account rate limit.`)
    return null
  }

  const started = Date.now()
  for (let attempt = 1; ; attempt++) {
    try {
      // Ground the reply in the account's knowledge base (best-effort).
      const knowledge = await retrieveKnowledge(
        db,
        accountId,
        config,
        latestUserMessage(messages),
      )
      const systemPrompt = buildSystemPrompt({
        userPrompt: config.systemPrompt,
        mode: 'auto_reply',
        knowledge,
        unanswered,
        earlier,
        details,
        customerName,
        language: languageName(thread.lang),
        offer,
        media: media && { ...media, language: languageName(thread.lang) },
      })
      const { text, alert, usage } = await generateReply({
        config,
        systemPrompt,
        messages,
      })

      // Record token spend on the account's BYO key. Fire-and-forget so
      // it never adds latency to the customer-facing send: `logAiUsage`
      // swallows its own errors, so the floating promise can't reject.
      void logAiUsage(db, {
        accountId,
        conversationId,
        mode: 'auto_reply',
        provider: config.provider,
        model: config.model,
        usage,
      })
      return { text, alert }
    } catch (err) {
      console.error('[ai auto-reply] generation failed:', err)
      if (attempt > 1 || Date.now() - started > RETRY_WITHIN_MS) return null
    }
  }
}

/** Do what the model asked, and tell the customer what really happened. */
async function runAction(thread: Thread, action: ChatAction): Promise<void> {
  const { db, lang, messages, accountId, conversationId, contactId } = thread
  if (action.kind === 'stop') {
    await handOff(thread, stopLine(lang), 'Customer asked for no more messages.', null)
    return
  }

  const now = new Date()
  const start = parseIst(action.date, action.time)
  const problem = start ? slotProblem(start, now) : 'closed'
  // Ask for the names once. A customer who will not share them still gets
  // their call.
  const asked = messages.some((m) => m.role === 'assistant' && isAskNamesLine(m.content))
  if (start && !problem && (!action.name || !action.salon) && !asked) {
    await reply(thread, askNamesLine(lang))
    return
  }

  if (start && !problem && isAfterMidnight(now) && restsOnKal(messages, start)) {
    const isToday = istDateKey(start) === istDateKey(now)
    const isTomorrow = istDateKey(start) === istDateKey(addDays(now, 1))
    const other = addDays(start, isToday ? 1 : -1)
    if ((isToday || isTomorrow) && !slotProblem(other, now)) {
      await reply(thread, whichDayLine(start, other, lang))
      return
    }
  }

  const phone = await loadPhone(db, contactId)
  const booking = await loadBookingConfig(db, accountId, phone)
  const customerName = action.name || 'not given'
  const salonName = action.salon || 'not given'
  const details = (at: Date) =>
    `${formatIstDate(at)} at ${formatIstTime(at)}. Name: ${customerName}. Salon: ${salonName}.`
  const title = action.salon || action.name || undefined

  if (start && booking) {
    let result
    try {
      result = await bookCall(db, booking, {
        accountId,
        conversationId,
        contactId,
        contactPhone: phone,
        customerName,
        salonName,
        lang,
        start,
        now,
      })
    } catch (err) {
      console.error('[ai auto-reply] booking failed:', err)
      await handOff(
        thread,
        followUpLine(lang, now),
        `The calendar could not be reached, so nothing is booked. Customer wants ${details(start)}`,
        { role: 'human_needed', title },
      )
      return
    }
    if (result.kind === 'booked') {
      await handOff(
        thread,
        bookedLine(start, lang),
        `Call booked on the calendar for ${details(start)}`,
        { role: 'new_lead', title },
      )
    } else if (result.kind === 'unavailable') {
      await reply(thread, unavailableLine(result.problem, result.alternatives, lang))
    }
    return
  }

  if (!start || problem) {
    const alternatives =
      problem === 'too_far'
        ? []
        : start && problem === 'closed'
          ? freeStarts(start, now)
          : offerStarts(now)
    await reply(thread, unavailableLine(problem ?? 'closed', alternatives, lang))
    return
  }
  await handOff(
    thread,
    callSetLine(start, lang),
    `Call set for ${details(start)}`,
    { role: 'human_needed', title },
    `Not on the calendar yet. Call set for ${details(start)}`,
  )
}

/** Ask for text instead of a message the AI cannot read. The team is
 *  alerted too, since a person can open most of them in the inbox. */
async function askToType(thread: Thread, kind: UnreadKind): Promise<void> {
  if (await atReplyCap(thread)) return
  const line = askToTypeLine(kind, thread.lang)
  // Several files sent together get one answer.
  const last = await lastOutbound(thread)
  if (last && isSameLine(last.content_text ?? '', line) && Date.now() - Date.parse(last.created_at) < 60_000) return
  if (kind !== 'unreadable') await alertTeam(thread)
  await reply(thread, line)
}

async function atReplyCap(thread: Thread): Promise<boolean> {
  if (thread.replyCount < thread.config.autoReplyMaxPerConversation) return false
  await capReached(thread)
  return true
}

async function capReached(thread: Thread): Promise<void> {
  await handOff(thread, followUpLine(thread.lang, new Date()), 'Reply limit reached.', {
    role: 'human_needed',
  })
}

/**
 * Atomically claim a reply slot: the cap check + increment happen in one
 * UPDATE, so concurrent inbounds can never overshoot the cap. False means
 * another inbound took the last slot or a person took the thread. (We
 * consume a slot slightly before the send lands — fail-safe: under-reply
 * rather than over-reply.)
 */
async function claimReplySlot(thread: Thread): Promise<boolean> {
  const { data: claimed, error } = await thread.db.rpc('claim_ai_reply_slot', {
    conversation_id: thread.conversationId,
    max_replies: thread.config.autoReplyMaxPerConversation,
  })
  if (error) {
    // A real error here (vs. losing the cap race) is almost always a
    // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
    // service role, or the migration not applied. Log it loudly: a
    // silent return makes "auto-reply never fires" undiagnosable.
    console.error('[ai auto-reply] claim_ai_reply_slot failed:', error)
    return false
  }
  return claimed === true
}

/**
 * Stop auto-replying on this thread and hand it to a person: pause the
 * bot (sticky until re-enabled), leave a short internal note, route the
 * chat to the configured handoff agent (null leaves it in the shared
 * queue; assigning notifies them), and tell the customer in one line.
 *
 * The pause is conditional on the bot still being on, so of several
 * messages arriving together only one sends the line.
 *
 * `lead` is where the customer goes in the sales pipeline, with the note as
 * the reason unless one is given; null keeps them out of it.
 */
async function handOff(
  thread: Thread,
  line: string,
  note: string,
  lead: Omit<Lead, 'reason'> | null,
  reason = note,
): Promise<void> {
  const { db, config, conversationId } = thread
  const { data: paused, error } = await db
    .from('conversations')
    .update({
      ai_autoreply_disabled: true,
      ai_handoff_summary: `${note} ${buildHandoffSummary({
        messages: thread.messages,
        replyCount: thread.replyCount,
      })}`,
    })
    .eq('id', conversationId)
    .eq('ai_autoreply_disabled', false)
    .is('assigned_agent_id', null)
    .select('id')
  if (error) {
    console.error('[ai auto-reply] handoff failed:', error)
    return
  }
  if (!paused || paused.length === 0) return

  // Never stomp an existing human assignment.
  if (config.handoffAgentId) {
    await db
      .from('conversations')
      .update({ assigned_agent_id: config.handoffAgentId })
      .eq('id', conversationId)
      .is('assigned_agent_id', null)
  } else {
    await alertTeam(thread)
  }
  if (lead) await addLead(thread, { ...lead, reason })
  await say(thread, line)
}

const addLead = (thread: Thread, lead: Lead) =>
  recordLead(
    thread.db,
    {
      accountId: thread.accountId,
      contactId: thread.contactId,
      userId: thread.userId,
      assignTo: thread.config.handoffAgentId,
    },
    lead,
  )

/** The start of the note left when a call was agreed. */
const CALL_NOTE = /^Call (?:booked on the calendar|set) for (.+? at \d{1,2}:\d{2} [AP]M)/

/**
 * The customer wrote after the AI handed the chat over. Alert the team
 * and, until a person has replied, tell the customer once that they will.
 * A plain "Ok" after a call was set needs nobody: it gets one closing line.
 */
async function acknowledgeAfterHandover(
  thread: Thread,
  isText: boolean,
  note: string,
): Promise<void> {
  const last = await lastOutbound(thread)
  const shown = CALL_NOTE.exec(note)?.[1]
  const now = new Date()
  const call = shown ? parseUpcoming(shown, now) : null
  if (call && isText && isAck(latestUserMessage(thread.messages))) {
    const text = last?.content_text ?? ''
    if (last?.sender_type === 'agent' || isTalkThenLine(text) || isFollowUpLine(text)) return
    await say(thread, talkThenLine(call, thread.lang))
    return
  }
  await alertTeam(thread)
  if (last?.sender_type === 'agent') return
  const text = last?.content_text ?? ''
  if (isFollowUpLine(text) || isStopLine(text)) return
  await say(thread, followUpLine(thread.lang, new Date()))
}

/** Stored as is: `notificationText` shows this title instead of the
 *  assignment wording. */
const ALERT_TITLE = 'Customer needs a reply'

/** Notify the handoff agent without taking the chat away from the AI.
 *  Best-effort, and one unread alert per chat is enough. */
async function alertTeam(thread: Thread): Promise<void> {
  const { db, accountId, conversationId, contactId, messages } = thread
  const userId = thread.config.handoffAgentId ?? thread.userId
  try {
    const { data: unread } = await db
      .from('notifications')
      .select('id')
      .eq('conversation_id', conversationId)
      .eq('user_id', userId)
      .eq('title', ALERT_TITLE)
      .is('read_at', null)
      .limit(1)
    if (unread && unread.length > 0) return
    const { error } = await db.from('notifications').insert({
      account_id: accountId,
      user_id: userId,
      // The only type the table allows.
      type: 'conversation_assigned',
      conversation_id: conversationId,
      contact_id: contactId,
      title: ALERT_TITLE,
      body: latestUserMessage(messages).replace(', not visible to you]', ']').slice(0, 160) || null,
    })
    if (error) throw error
  } catch (err) {
    console.error('[ai auto-reply] team alert failed:', err)
  }
}

async function lastOutbound(thread: Thread): Promise<{
  sender_type: string
  content_text: string | null
  created_at: string
} | null> {
  const { data } = await thread.db
    .from('messages')
    .select('sender_type, content_text, created_at')
    .eq('conversation_id', thread.conversationId)
    .in('sender_type', ['agent', 'bot'])
    .order('created_at', { ascending: false })
    .limit(1)
  return data?.[0] ?? null
}

/**
 * Whether a message automation answered this inbound, in which case the AI
 * stands down to avoid double-texting. The webhook awaits automations
 * before calling us, so their send is already stored. An automation that
 * is only waiting (a follow-up an hour later) does not silence the AI.
 */
async function automationReplied(
  db: Thread['db'],
  accountId: string,
  conversationId: string,
  inboundMessageId: string | undefined,
): Promise<boolean> {
  const { data: active } = await db
    .from('automations')
    .select('id')
    .eq('account_id', accountId)
    .eq('is_active', true)
    .in('trigger_type', ['new_message_received', 'keyword_match', 'interactive_reply'])
    .limit(1)
  if (!active || active.length === 0 || !inboundMessageId) return false

  const { data: inbound } = await db
    .from('messages')
    .select('created_at')
    .eq('conversation_id', conversationId)
    .eq('message_id', inboundMessageId)
    .limit(1)
  if (!inbound || inbound.length === 0) return false
  const { data: sent } = await db
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'bot')
    .eq('ai_generated', false)
    .gte('created_at', inbound[0].created_at)
    .limit(1)
  return !!sent && sent.length > 0
}

/** True when a newer message has arrived that the model will answer
 *  together with this one. A newer voice note or file does not count: it
 *  only gets a request to type. WhatsApp times are whole seconds, so for two messages
 *  in the same second neither counts as newer: two replies are better than
 *  none. */
async function newerInboundWillBeAnswered(
  db: Thread['db'],
  conversationId: string,
  inboundMessageId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id, content_type, content_text, media_type, created_at')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(20)
  const own = data?.find((m) => m.message_id === inboundMessageId)
  if (error || !data || !own) return false
  const { content_type, content_text, created_at } = data[0]
  if (created_at === own.created_at) return false
  return (
    ['image', 'video'].includes(content_type) ||
    (!!content_text?.trim() &&
      !content_text.startsWith('[Unsupported message type') &&
      !['audio', 'document'].includes(content_type))
  )
}

/**
 * Photos and videos sent together get one answer. True for a photo or video
 * without a caption when a later one will get it, or an earlier one just
 * did and the customer has written nothing since.
 *
 * WhatsApp gives an album's items the same second, so the message id
 * decides which of those is the later one.
 */
async function answeredWithOtherMedia(
  db: Thread['db'],
  conversationId: string,
  inboundMessageId: string | undefined,
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id, sender_type, content_type, content_text, media_type, created_at')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(30)
  const own = data?.find((m) => m.message_id === inboundMessageId)
  if (error || !data || !own) return false

  const others = data.filter((m) => m !== own)
  const isMedia = (m: (typeof data)[number]) =>
    ['image', 'video'].includes(m.content_type) &&
    m.media_type !== 'image/webp' &&
    !m.content_text?.trim()
  const fromCustomer = others.filter((m) => m.sender_type === 'customer')
  if (
    fromCustomer.some(
      (m) =>
        isMedia(m) &&
        (m.created_at > own.created_at ||
          (m.created_at === own.created_at && m.message_id > own.message_id)),
    )
  ) {
    return true
  }

  // Read from the reply itself: WhatsApp's whole seconds cannot tell a photo
  // sent just before our reply from one sent just after it.
  const lastReply = others.find((m) => m.sender_type !== 'customer')
  return (
    !!lastReply &&
    isCannotOpenLine(lastReply.content_text ?? '') &&
    Date.parse(own.created_at) - Date.parse(lastReply.created_at) < 60_000 &&
    fromCustomer.length > 0 &&
    isMedia(fromCustomer[0])
  )
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  inboundMessageId: string,
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      db,
      accountId,
    )
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    })
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', err)
  }
}
