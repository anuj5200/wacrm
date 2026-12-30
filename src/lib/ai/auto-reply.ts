import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildAutoReplyContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { buildSystemPrompt } from './defaults'
import { buildHandoffSummary } from './handoff'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import type { AiConfig, ChatMessage } from './types'
import {
  cleanTone,
  detectLang,
  handoffLine,
  unreadableLine,
  type HandoffReason,
  type Lang,
} from '@/lib/booking/messages'
import {
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send'
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'

/**
 * What arrived. `text` is answered by the model. Media the model cannot
 * read goes to a person with a short line to the customer. `unreadable`
 * is a message WhatsApp did not pass on, which nobody can open, so the
 * customer is asked to type it.
 */
export type InboundKind =
  | 'text'
  | 'voice'
  | 'photo'
  | 'video'
  | 'document'
  | 'unreadable'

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
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - there's nothing to reply to
 *
 * Whenever the bot stops on a thread (the model asks for a human, the
 * reply cap is reached, media it cannot read) the
 * customer gets one short line and the chat goes to the handoff agent.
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

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) return

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return
    if (conv.assigned_agent_id) return // a human owns this thread
    if (conv.ai_autoreply_disabled) return // handed off / turned off here

    const { messages, unanswered } = await buildAutoReplyContext(db, conversationId)
    const lang = detectLang(
      [
        ...unanswered,
        ...messages.filter((m) => m.role === 'user').map((m) => m.content),
      ],
    )
    const thread: Thread = {
      db,
      config,
      messages,
      lang,
      replyCount: conv.ai_reply_count ?? 0,
      accountId,
      conversationId,
      contactId,
      userId: configOwnerUserId,
    }

    // The authoritative cap check is the atomic claim below (this read
    // can race a concurrent inbound).
    if (thread.replyCount >= config.autoReplyMaxPerConversation) {
      await handOff(thread, 'limit')
      return
    }
    if (inboundKind === 'unreadable') {
      if (await claimReplySlot(thread)) await say(thread, unreadableLine(lang))
      return
    }
    if (inboundKind !== 'text') {
      await handOff(thread, inboundKind)
      return
    }
    if (messages.length === 0) return

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return
    }

    // Every gate has passed — we're committed to attempting a reply, so
    // show the customer "typing…" (and mark their message read) while the
    // retrieval + LLM round trips run. Meta clears the indicator after
    // 25 s or when our reply lands, whichever is first, so there's
    // nothing to undo on the handoff / no-text path. Strictly
    // best-effort: a failed indicator must never cost us the reply.
    if (inboundMessageId) {
      await showTypingIndicator(db, accountId, inboundMessageId)
    }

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
    })

    const { text, handoff, usage } = await generateReply({
      config,
      systemPrompt,
      messages,
    })

    // Record token spend on the account's BYO key. Fire-and-forget so it
    // never adds latency to the customer-facing send: `logAiUsage`
    // swallows its own errors, so the floating promise can't reject.
    // Logged regardless of handoff — the provider call happened either
    // way.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })

    if (
      inboundMessageId &&
      (await hasNewerInbound(db, conversationId, inboundMessageId))
    ) {
      return
    }

    if (handoff || !text) {
      await handOff(thread, 'model')
      return
    }

    const reply = cleanTone(text)
    if (!reply) {
      await handOff(thread, 'model')
      return
    }
    if (!(await claimReplySlot(thread))) return
    await say(thread, reply)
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
  await engineSendText({
    accountId,
    userId,
    conversationId,
    contactId,
    text,
    aiGenerated: true,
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
 */
async function handOff(thread: Thread, reason: HandoffReason): Promise<void> {
  const { db, config, conversationId } = thread
  const { data: paused, error } = await db
    .from('conversations')
    .update({
      ai_autoreply_disabled: true,
      ai_handoff_summary: buildHandoffSummary({
        messages: thread.messages,
        replyCount: thread.replyCount,
      }),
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
  }
  await say(thread, handoffLine(reason, thread.lang, new Date()))
}

async function hasNewerInbound(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  inboundMessageId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
  if (error || !data || data.length === 0) return false
  return data[0].message_id !== inboundMessageId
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
