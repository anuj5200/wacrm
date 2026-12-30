"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { formatDistanceToNow } from "date-fns";
import { Loader2, Search, Star, UserRound } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { getDateLocale } from "@/i18n/date-locale";
import { formatIstDate, formatIstTime } from "@/lib/booking/hours";
import { orderDetailFields } from "@/lib/contacts/detail-fields";
import { chatHref } from "@/lib/inbox/folders";
import { buildProspects, matchesProspect, type Prospect } from "@/lib/inbox/prospects";
import { createClient } from "@/lib/supabase/client";
import { fetchAllInChunks, fetchAllPages } from "@/lib/supabase/paged-query";
import { cn } from "@/lib/utils";
import { contactHandle } from "@/lib/whatsapp/wa-identity";
import type { Conversation, CustomField, Deal } from "@/types";

type ValueRow = { id: string; contact_id: string; custom_field_id: string; value: string | null };
type CallRow = { id: string; contact_id: string | null; starts_at: string };

async function loadProspects(): Promise<{ prospects: Prospect[]; fields: CustomField[] }> {
  const supabase = createClient();
  const [deals, chats, calls, fields] = await Promise.all([
    fetchAllPages<Deal>((from, to) =>
      supabase
        .from("deals")
        .select("*, stage:pipeline_stages(*), contact:contacts!inner(*)")
        .eq("contact.is_junk", false)
        .order("id")
        .range(from, to),
    ),
    fetchAllPages<Conversation>((from, to) =>
      supabase.from("conversations").select("*").eq("folder", "prospect").order("id").range(from, to),
    ),
    fetchAllPages<CallRow>((from, to) =>
      supabase
        .from("demo_bookings")
        .select("id, contact_id, starts_at")
        .eq("status", "confirmed")
        .order("id")
        .range(from, to),
    ),
    fetchAllPages<CustomField>((from, to) =>
      supabase.from("custom_fields").select("*").order("id").range(from, to),
    ),
  ]);
  const contactIds = [...new Set(deals.flatMap((d) => (d.contact ? [d.contact.id] : [])))];
  const values = await fetchAllInChunks<ValueRow, string>(contactIds, (ids, from, to) =>
    supabase
      .from("contact_custom_values")
      .select("id, contact_id, custom_field_id, value")
      .in("contact_id", ids)
      .order("id")
      .range(from, to),
  );
  return {
    prospects: buildProspects({ deals, chats, values, calls }),
    fields: orderDetailFields(fields),
  };
}

/** Everyone in the pipeline, with what is known about them. */
export function ProspectsTable() {
  const t = useTranslations("Prospects");
  const router = useRouter();
  const dateLocale = getDateLocale(useLocale());
  const [prospects, setProspects] = useState<Prospect[] | null>(null);
  const [fields, setFields] = useState<CustomField[]>([]);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState("");
  const [showClosed, setShowClosed] = useState(false);

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const next = await loadProspects();
      if (seq !== loadSeq.current) return;
      setProspects(next.prospects);
      setFields(next.fields);
      setFailed(false);
    } catch (err) {
      console.error("Failed to load prospects:", err);
      if (seq === loadSeq.current) setFailed(true);
    }
  }, []);

  // A chat's row changes on every message and when it becomes a prospect.
  useEffect(() => {
    const supabase = createClient();
    let timer = setTimeout(load, 0);
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(load, 500);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const channel = supabase
      .channel("prospects-realtime")
      .on("postgres_changes", { event: "*", schema: "public", table: "conversations" }, refresh)
      .subscribe();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      void supabase.removeChannel(channel);
    };
  }, [load]);

  const shown = useMemo(
    () => (prospects ?? []).filter((p) => (showClosed || !p.closed) && matchesProspect(p, search)),
    [prospects, search, showClosed],
  );
  const waiting = shown.filter((p) => p.humanNeeded);
  const others = shown.filter((p) => !p.humanNeeded);
  const columns = 6 + fields.length;
  // Salon and city sit beside the name, the rest after the last message.
  const [mainFields, moreFields] = [fields.slice(0, 2), fields.slice(2)];

  const renderRow = (p: Prospect) => {
    const chat = p.chat;
    return (
      <TableRow
        key={p.contact.id}
        onClick={chat ? () => router.push(chatHref(chat)) : undefined}
        className={cn(
          "border-border",
          chat && "cursor-pointer",
          p.humanNeeded
            ? "bg-amber-500/10 hover:bg-amber-500/20"
            : "hover:bg-muted/50",
        )}
      >
        <TableCell className="font-medium text-foreground">
          {chat ? (
            <button
              type="button"
              className="text-left hover:underline"
              onClick={(e) => {
                e.stopPropagation();
                router.push(chatHref(chat));
              }}
            >
              {p.contact.name || t("unnamed")}
            </button>
          ) : (
            p.contact.name || t("unnamed")
          )}
        </TableCell>
        <TableCell className="font-mono text-xs text-muted-foreground">
          {contactHandle(p.contact)}
        </TableCell>
        {mainFields.map((f) => (
          <TableCell key={f.id} className="text-sm text-foreground">
            {p.details[f.id] || "-"}
          </TableCell>
        ))}
        <TableCell>
          {p.deal.stage && (
            <span
              className="inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium"
              style={{ backgroundColor: `${p.deal.stage.color}20`, color: p.deal.stage.color }}
            >
              {p.deal.stage.name}
            </span>
          )}
        </TableCell>
        <TableCell className="whitespace-nowrap text-sm text-foreground">
          {p.meeting ? (
            <>
              <span className="block text-[11px] text-muted-foreground">{t(p.meeting.kind)}</span>
              {formatIstDate(new Date(p.meeting.at))}, {formatIstTime(new Date(p.meeting.at))}
            </>
          ) : (
            "-"
          )}
        </TableCell>
        <TableCell className="max-w-64 text-sm">
          {chat ? (
            <span className="flex items-center gap-2">
              <span className="min-w-0">
                <span className="block truncate text-foreground">{chat.last_message_text}</span>
                {chat.last_message_at && (
                  <span className="block text-[11px] text-muted-foreground">
                    {formatDistanceToNow(new Date(chat.last_message_at), {
                      locale: dateLocale,
                      addSuffix: true,
                    })}
                  </span>
                )}
              </span>
              {chat.unread_count > 0 && (
                <span
                  aria-label={t("unread", { count: chat.unread_count })}
                  className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground"
                >
                  {chat.unread_count}
                </span>
              )}
            </span>
          ) : (
            <span className="text-muted-foreground">{t("noChat")}</span>
          )}
        </TableCell>
        {moreFields.map((f) => (
          <TableCell key={f.id} className="text-sm text-muted-foreground">
            {p.details[f.id] || "-"}
          </TableCell>
        ))}
      </TableRow>
    );
  };

  const heading = (label: string, count: number, amber: boolean) => (
    <TableRow className="border-border hover:bg-transparent">
      <TableCell
        colSpan={columns}
        className={cn(
          "py-2 text-xs font-semibold",
          amber ? "bg-amber-500/20 text-amber-700 dark:text-amber-300" : "bg-muted/40 text-muted-foreground",
        )}
      >
        <span className="inline-flex items-center gap-1.5">
          {amber && <UserRound className="size-3.5" />}
          {label} ({count})
        </span>
      </TableCell>
    </TableRow>
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-foreground">{t("title")}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <div className="relative w-full max-w-sm">
          <Search className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("searchPlaceholder")}
            className="border-border bg-muted pl-8 text-foreground"
          />
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
          <Checkbox checked={showClosed} onCheckedChange={(c) => setShowClosed(c === true)} />
          {t("showClosed")}
        </label>
      </div>

      {failed && <p className="text-sm text-red-400">{t("loadFailed")}</p>}

      <div className="overflow-hidden rounded-lg border border-border">
        <Table>
          <TableHeader>
            <TableRow className="border-border hover:bg-transparent">
              {[
                t("name"),
                t("mobile"),
                ...mainFields.map((f) => f.field_name),
                t("stage"),
                t("meeting"),
                t("lastMessage"),
                ...moreFields.map((f) => f.field_name),
              ].map((label) => (
                <TableHead key={label} className="whitespace-nowrap text-muted-foreground">
                  {label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.length === 0 ? (
              <TableRow className="border-border hover:bg-transparent">
                <TableCell colSpan={columns} className="py-12 text-center text-sm text-muted-foreground">
                  {prospects === null && !failed ? (
                    <Loader2 className="mx-auto size-6 animate-spin text-primary" />
                  ) : (
                    <span className="flex flex-col items-center gap-2">
                      <Star className="size-8" />
                      {prospects?.length ? t("noMatch") : t("empty")}
                    </span>
                  )}
                </TableCell>
              </TableRow>
            ) : (
              <>
                {waiting.length > 0 && heading(t("humanNeeded"), waiting.length, true)}
                {waiting.map(renderRow)}
                {waiting.length > 0 && others.length > 0 && heading(t("others"), others.length, false)}
                {others.map(renderRow)}
              </>
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
