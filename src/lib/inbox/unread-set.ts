import type { ConversationFolder } from "@/types";

export type UnreadCounts = Record<ConversationFolder, number>;

export type UnreadChange =
  | { eventType: "DELETE"; old: { id?: string } }
  | {
      eventType: "INSERT" | "UPDATE";
      new: { id: string; unread_count?: number | null; folder?: ConversationFolder };
    };

/** Keep the unread chats, and the folder each is in, up to date. */
export function applyUnreadChange(
  unread: Map<string, ConversationFolder>,
  change: UnreadChange,
): void {
  if (change.eventType === "DELETE") {
    if (change.old.id) unread.delete(change.old.id);
    return;
  }
  if ((change.new.unread_count ?? 0) > 0) {
    unread.set(change.new.id, change.new.folder ?? "inbox");
  } else unread.delete(change.new.id);
}

export function countUnread(unread: Map<string, ConversationFolder>): UnreadCounts {
  const counts: UnreadCounts = { inbox: 0, prospect: 0, junk: 0 };
  for (const folder of unread.values()) counts[folder]++;
  return counts;
}
