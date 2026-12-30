import { describe, expect, it } from "vitest";
import type { ConversationFolder } from "@/types";
import { applyUnreadChange, countUnread } from "./unread-set";

const unread = (...ids: string[]) =>
  new Map<string, ConversationFolder>(ids.map((id) => [id, "inbox"]));

describe("applyUnreadChange", () => {
  it("adds a conversation that gains unread messages", () => {
    const ids = unread();
    applyUnreadChange(ids, { eventType: "INSERT", new: { id: "c1", unread_count: 2 } });
    expect([...ids]).toEqual([["c1", "inbox"]]);
  });

  it("removes a conversation once it is read", () => {
    const ids = unread("c1");
    applyUnreadChange(ids, { eventType: "UPDATE", new: { id: "c1", unread_count: 0 } });
    expect(ids.size).toBe(0);
  });

  it("removes a deleted conversation", () => {
    const ids = unread("c1", "c2");
    applyUnreadChange(ids, { eventType: "DELETE", old: { id: "c1" } });
    expect([...ids.keys()]).toEqual(["c2"]);
  });

  it("treats a null unread_count as read", () => {
    const ids = unread("c1");
    applyUnreadChange(ids, { eventType: "UPDATE", new: { id: "c1", unread_count: null } });
    expect(ids.size).toBe(0);
  });

  it("counts an unread chat in the folder it moves to", () => {
    const ids = unread("c1", "c2");
    applyUnreadChange(ids, {
      eventType: "UPDATE",
      new: { id: "c1", unread_count: 1, folder: "prospect" },
    });
    expect(countUnread(ids)).toEqual({ inbox: 1, prospect: 1, junk: 0 });
  });
});
