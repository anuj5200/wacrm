import type { Conversation, ConversationFolder } from "@/types";

/** The page that lists each folder's chats. */
export const FOLDER_PATH: Record<ConversationFolder, string> = {
  inbox: "/inbox",
  prospect: "/prospects",
  junk: "/junk",
};

export const folderOf = (conv: Pick<Conversation, "folder">): ConversationFolder =>
  conv.folder ?? "inbox";

export const chatHref = (conv: Pick<Conversation, "id" | "folder">): string =>
  `${FOLDER_PATH[folderOf(conv)]}?c=${encodeURIComponent(conv.id)}`;
