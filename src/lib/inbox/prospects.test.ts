import { describe, expect, it } from "vitest";
import type { Conversation, Deal } from "@/types";
import { buildProspects, matchesProspect } from "./prospects";

const deal = (contact: string, stage: string, extra: Partial<Deal> = {}) =>
  ({
    id: `${contact}-${stage}`,
    status: "open",
    created_at: "2026-12-01T00:00:00Z",
    contact: { id: contact, name: contact, phone: `+91${contact}` },
    stage: { name: stage, role: stage === "Human needed" ? "human_needed" : null },
    ...extra,
  }) as Deal;
const chat = (contact_id: string, last_message_at: string) =>
  ({ id: `chat-${contact_id}`, contact_id, last_message_at, unread_count: 0 }) as Conversation;
const build = (input: Partial<Parameters<typeof buildProspects>[0]>) =>
  buildProspects({ deals: [], chats: [], values: [], calls: [], ...input });

describe("buildProspects", () => {
  it("puts whoever needs a person first, then the latest message", () => {
    const rows = build({
      deals: [deal("a", "New lead"), deal("b", "New lead"), deal("c", "Human needed")],
      chats: [
        chat("a", "2026-12-02T00:00:00+00:00"),
        chat("b", "2026-12-03T00:00:00+00:00"),
        chat("c", "2026-12-01T00:00:00+00:00"),
      ],
    });
    expect(rows.map((r) => r.contact.id)).toEqual(["c", "b", "a"]);
    expect(rows[0].humanNeeded).toBe(true);
  });

  it("shows one row per customer, preferring the open lead", () => {
    const rows = build({
      deals: [
        deal("a", "Lost", { created_at: "2026-12-05T00:00:00Z" }),
        deal("a", "Qualified"),
        deal("b", "New lead", { status: "won" }),
      ],
    });
    expect(rows.find((r) => r.contact.id === "a")).toMatchObject({
      deal: { stage: { name: "Qualified" } },
      closed: false,
      chat: null,
    });
    expect(rows.find((r) => r.contact.id === "b")?.closed).toBe(true);
  });

  it("shows the demo once there is one, else the latest call", () => {
    const calls = [
      { contact_id: "a", starts_at: "2026-12-10T06:00:00Z" },
      { contact_id: "a", starts_at: "2026-12-09T06:00:00Z" },
      { contact_id: "b", starts_at: "2026-12-09T06:00:00Z" },
    ];
    const rows = build({
      deals: [deal("a", "New lead"), deal("b", "Demo booked", { demo_starts_at: "2026-12-12T06:00:00Z" })],
      calls,
    });
    expect(rows.find((r) => r.contact.id === "a")?.meeting).toEqual({
      kind: "call",
      at: "2026-12-10T06:00:00Z",
    });
    expect(rows.find((r) => r.contact.id === "b")?.meeting?.kind).toBe("demo");
  });

  it("can be searched by any saved detail", () => {
    const [row] = build({
      deals: [deal("a", "New lead")],
      values: [{ contact_id: "a", custom_field_id: "city", value: "Pune" }],
    });
    expect(matchesProspect(row, " pune ")).toBe(true);
    expect(matchesProspect(row, "Delhi")).toBe(false);
  });
});
