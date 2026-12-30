import type { SupabaseClient } from '@supabase/supabase-js'
import type { CustomField } from '@/types'
import { fieldOptions, isSalonField, orderDetailFields } from '@/lib/contacts/detail-fields'

/** The contact's custom fields, and what is saved in them already. */
export interface ContactDetails {
  fields: CustomField[]
  saved: Record<string, string>
}

export interface LearnedDetails {
  name: string
  /** Custom field id to value. */
  values: Record<string, string>
}

const NAME = 'Name'
const MAX_VALUE = 120
const SAVE_MARKER = /\[\[SAVE\|([^\]]*)\]\]/gi
const NO_ANSWER = /^(unknown|none given|not (given|shared|provided|known|mentioned|sure)|n\/?a|null|-+|\?+)$/i

const clean = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, MAX_VALUE)
const key = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/** Null when they cannot be read: the reply matters more. */
export async function loadContactDetails(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
): Promise<ContactDetails | null> {
  const [fields, values] = await Promise.all([
    db.from('custom_fields').select('*').eq('account_id', accountId),
    db.from('contact_custom_values').select('custom_field_id, value').eq('contact_id', contactId),
  ])
  if (fields.error || values.error) {
    console.error('[ai auto-reply] contact details lookup failed:', fields.error ?? values.error)
    return null
  }
  const saved: Record<string, string> = {}
  for (const row of values.data ?? []) {
    if (row.value) saved[row.custom_field_id as string] = row.value as string
  }
  return { fields: orderDetailFields((fields.data ?? []) as CustomField[]), saved }
}

/** Teaches the model to note down what the customer says about themselves. */
export function detailsPrompt({ fields, saved }: ContactDetails): string | null {
  if (fields.length === 0) return null
  const list = fields.map((f) => {
    const options = fieldOptions(f)
    const hint =
      options.length > 0
        ? ` (one of: ${options.join(', ')})`
        : f.field_type === 'number'
          ? ' (a number)'
          : ''
    return `- ${f.field_name}${hint}`
  })
  const known = fields
    .filter((f) => saved[f.id])
    .map((f) => `${f.field_name}=${clean(saved[f.id]).replace(/[[\]|]/g, ' ')}`)
  return (
    "Saving the customer's details. When the customer has told you any of these about themselves or their business and it is not saved yet, or they correct it, " +
    'add one last line after your reply, with only the details they gave:\n' +
    '[[SAVE|field=value|field=value]]\n' +
    `Fields, written exactly like this:\n- ${NAME} (the customer's own name)\n${list.join('\n')}\n` +
    (known.length > 0 ? `Already saved: ${known.join('; ')}.\n` : '') +
    'Save only what the customer said themselves, in a few words in English letters. Never guess, and never save something only you said. ' +
    'The system removes that line, so the customer never sees it: do not mention saving, and always write the reply itself as well. ' +
    'It is the only thing that may also follow a [[CALL|...]] line.'
  )
}

/** Read what the model asked to save. Unknown fields and answers that do not
 *  fit the field are dropped. */
export function parseLearnedDetails(
  text: string,
  fields: readonly CustomField[],
): LearnedDetails {
  const learned: LearnedDetails = { name: '', values: {} }
  const byName = new Map(fields.map((f) => [key(f.field_name), f]))
  for (const [, body] of text.matchAll(SAVE_MARKER)) {
    for (const part of body.split('|')) {
      const at = part.indexOf('=')
      if (at < 1) continue
      const name = key(part.slice(0, at))
      const value = clean(part.slice(at + 1))
      if (!value || NO_ANSWER.test(value)) continue
      const field = byName.get(name)
      if (!field) {
        if (name === key(NAME)) learned.name = value
        continue
      }
      const options = fieldOptions(field)
      if (options.length > 0) {
        const match = options.find((o) => key(o) === key(value))
        if (match) learned.values[field.id] = match
      } else if (field.field_type !== 'number' || /\d/.test(value)) {
        learned.values[field.id] = value
      }
    }
  }
  return learned
}

/** The names given for the call, which the model may not repeat. */
export function withCallNames(
  learned: LearnedDetails,
  fields: readonly CustomField[],
  call: { name: string; salon: string },
): LearnedDetails {
  const salon = fields.find((f) => isSalonField(f.field_name))
  return {
    name: learned.name || clean(call.name),
    values: {
      ...(salon && call.salon ? { [salon.id]: clean(call.salon) } : {}),
      ...learned.values,
    },
  }
}

/** Best-effort. Whatever staff have edited is kept, see migration 078. */
export async function saveLearnedDetails(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  learned: LearnedDetails,
): Promise<void> {
  if (!learned.name && Object.keys(learned.values).length === 0) return
  try {
    const { error } = await db.rpc('save_ai_contact_details', {
      p_account_id: accountId,
      p_contact_id: contactId,
      p_name: learned.name,
      p_values: learned.values,
    })
    if (error) throw error
  } catch (err) {
    console.error('[ai auto-reply] saving contact details failed:', err)
  }
}
