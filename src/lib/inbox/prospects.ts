import type { Contact, Conversation, Deal } from "@/types";

export interface Prospect {
  contact: Contact;
  deal: Deal;
  chat: Conversation | null;
  /** Custom field id to value. */
  details: Record<string, string>;
  /** The demo if one is set, else the 15-minute call. */
  meeting: { kind: "call" | "demo"; at: string } | null;
  humanNeeded: boolean;
  closed: boolean;
}

/** Won and lost are recorded on the deal, or by a stage of that name. */
export function isClosedDeal(deal: Deal): boolean {
  return (
    deal.status === "won" ||
    deal.status === "lost" ||
    /^(won|lost)$/i.test(deal.stage?.name.trim() ?? "")
  );
}

/**
 * One row per customer with a lead: whoever needs a person first, then the
 * latest message first. An open lead counts before a closed one.
 */
export function buildProspects(input: {
  deals: readonly Deal[];
  chats: readonly Conversation[];
  values: readonly { contact_id: string; custom_field_id: string; value: string | null }[];
  calls: readonly { contact_id: string | null; starts_at: string }[];
}): Prospect[] {
  const chats = new Map(input.chats.map((c) => [c.contact_id, c]));
  const details = new Map<string, Record<string, string>>();
  for (const v of input.values) {
    if (!v.value) continue;
    const saved = details.get(v.contact_id) ?? {};
    saved[v.custom_field_id] = v.value;
    details.set(v.contact_id, saved);
  }
  const calls = new Map<string, string>();
  for (const c of input.calls) {
    const known = c.contact_id && calls.get(c.contact_id);
    if (c.contact_id && (!known || c.starts_at > known)) calls.set(c.contact_id, c.starts_at);
  }

  const best = new Map<string, Deal>();
  for (const deal of input.deals) {
    if (!deal.contact) continue;
    const other = best.get(deal.contact.id);
    const better =
      !other ||
      (isClosedDeal(other) && !isClosedDeal(deal)) ||
      (isClosedDeal(other) === isClosedDeal(deal) && deal.created_at > other.created_at);
    if (better) best.set(deal.contact.id, deal);
  }

  const lastAt = (p: Prospect) => p.chat?.last_message_at ?? p.deal.created_at;
  return [...best.values()]
    .map((deal): Prospect => {
      const contact = deal.contact as Contact;
      const call = calls.get(contact.id);
      const closed = isClosedDeal(deal);
      return {
        contact,
        deal,
        chat: chats.get(contact.id) ?? null,
        details: details.get(contact.id) ?? {},
        meeting: deal.demo_starts_at
          ? { kind: "demo", at: deal.demo_starts_at }
          : call
            ? { kind: "call", at: call }
            : null,
        humanNeeded: !closed && deal.stage?.role === "human_needed",
        closed,
      };
    })
    .sort(
      (a, b) =>
        Number(b.humanNeeded) - Number(a.humanNeeded) ||
        Date.parse(lastAt(b)) - Date.parse(lastAt(a)),
    );
}

/** Matches the name, number and every saved detail. */
export function matchesProspect(prospect: Prospect, search: string): boolean {
  const term = search.trim().toLowerCase();
  if (!term) return true;
  return [prospect.contact.name, prospect.contact.phone, ...Object.values(prospect.details)].some(
    (text) => text?.toLowerCase().includes(term),
  );
}
