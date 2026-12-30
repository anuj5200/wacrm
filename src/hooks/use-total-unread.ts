"use client";

import { useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { fetchAllPages } from "@/lib/supabase/paged-query";
import {
  applyUnreadChange,
  countUnread,
  type UnreadChange,
  type UnreadCounts,
} from "@/lib/inbox/unread-set";
import type { ConversationFolder } from "@/types";

/**
 * How many chats in each folder have an unread customer message. Used by the
 * sidebar to mark Inbox and Prospect when the user is elsewhere in the app.
 *
 * Lives on its own realtime channel (distinct from the inbox page's
 * "inbox-realtime") so both can coexist without sharing state.
 */
export function useTotalUnread(): UnreadCounts {
  const [counts, setCounts] = useState<UnreadCounts>({ inbox: 0, prospect: 0, junk: 0 });

  const unreadRef = useRef<Map<string, ConversationFolder>>(new Map());

  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;

    // Initial load. RLS scopes this to the signed-in user automatically —
    // no explicit user_id filter needed here.
    (async () => {
      let rows: { id: string; folder: ConversationFolder }[];
      try {
        rows = await fetchAllPages<{ id: string; folder: ConversationFolder }>((from, to) =>
          supabase
            .from("conversations")
            .select("id, folder")
            .gt("unread_count", 0)
            .order("id")
            .range(from, to),
        );
      } catch {
        return;
      }
      if (cancelled) return;
      for (const row of rows) unreadRef.current.set(row.id, row.folder);
      setCounts(countUnread(unreadRef.current));
    })();

    const channel = supabase
      .channel("total-unread-realtime")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "conversations" },
        (payload) => {
          applyUnreadChange(unreadRef.current, payload as unknown as UnreadChange);
          setCounts(countUnread(unreadRef.current));
        },
      )
      .subscribe();

    return () => {
      cancelled = true;
      supabase.removeChannel(channel);
    };
  }, []);

  return counts;
}
