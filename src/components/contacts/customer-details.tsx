"use client";

import { useCallback, useEffect, useState } from "react";
import { ClipboardList } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Input } from "@/components/ui/input";
import { useCan } from "@/hooks/use-can";
import { planCustomValueWrites } from "@/lib/contacts/custom-value-writes";
import { fieldOptions, orderDetailFields } from "@/lib/contacts/detail-fields";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";
import type { Contact, CustomField } from "@/types";

const NAME = "name";

/** A text box, or a list of choices for a select field. */
export function DetailInput({
  field,
  value,
  onChange,
  onCommit,
  className,
  ...rest
}: {
  field: Pick<CustomField, "field_name" | "field_type" | "field_options">;
  value: string;
  onChange: (value: string) => void;
  /** Called with the final value when the person has finished with it. */
  onCommit?: (value: string) => void;
  className?: string;
  placeholder?: string;
  disabled?: boolean;
}) {
  const options = fieldOptions(field);
  if (options.length > 0) {
    return (
      <select
        aria-label={field.field_name}
        value={value}
        disabled={rest.disabled}
        onChange={(e) => {
          onChange(e.target.value);
          onCommit?.(e.target.value);
        }}
        className={cn("w-full rounded-md border px-2 capitalize", className)}
      >
        <option value="" />
        {/* Keep a value that is no longer one of the choices. */}
        {(value && !options.includes(value) ? [value, ...options] : options).map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    );
  }
  return (
    <Input
      aria-label={field.field_name}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onBlur={(e) => onCommit?.(e.target.value)}
      onKeyDown={(e) => {
        if (onCommit && e.key === "Enter") e.currentTarget.blur();
      }}
      className={className}
      {...rest}
    />
  );
}

/**
 * What is known about a customer, filled in by the AI from the chat. Each box
 * saves when left, and the AI then leaves that one alone.
 */
export function CustomerDetails({
  contact,
  refreshKey,
}: {
  contact: Contact;
  refreshKey?: string;
}) {
  const t = useTranslations("Contacts.customerDetails");
  const canEdit = useCan("send-messages");
  const [fields, setFields] = useState<CustomField[]>([]);
  const [saved, setSaved] = useState<Record<string, string>>({ [NAME]: contact.name ?? "" });
  // Only the box being edited, so that a refresh cannot wipe what is typed.
  const [draft, setDraft] = useState<{ id: string; value: string } | null>(null);

  const load = useCallback(async () => {
    const supabase = createClient();
    const [person, fieldRows, valueRows] = await Promise.all([
      supabase.from("contacts").select("name").eq("id", contact.id).maybeSingle(),
      supabase.from("custom_fields").select("*"),
      supabase
        .from("contact_custom_values")
        .select("custom_field_id, value")
        .eq("contact_id", contact.id),
    ]);
    if (person.error || fieldRows.error || valueRows.error) return;
    setFields(orderDetailFields((fieldRows.data ?? []) as CustomField[]));
    setSaved({
      [NAME]: person.data?.name ?? "",
      ...Object.fromEntries((valueRows.data ?? []).map((v) => [v.custom_field_id, v.value ?? ""])),
    });
  }, [contact.id]);

  useEffect(() => {
    // The AI saves details moments after a message lands.
    const soon = setTimeout(load, 0);
    const later = setTimeout(load, 8000);
    return () => {
      clearTimeout(soon);
      clearTimeout(later);
    };
  }, [load, refreshKey]);

  async function commit(id: string, raw: string) {
    setDraft(null);
    const value = raw.trim();
    const before = saved[id] ?? "";
    if (value === before) return;
    setSaved((prev) => ({ ...prev, [id]: value }));
    const supabase = createClient();
    const { upserts } = planCustomValueWrites(contact.id, { [id]: value });
    const { error } =
      id === NAME
        ? await supabase.from("contacts").update({ name: value || null }).eq("id", contact.id)
        : upserts.length > 0
          ? await supabase
              .from("contact_custom_values")
              .upsert(upserts, { onConflict: "contact_id,custom_field_id" })
          : await supabase
              .from("contact_custom_values")
              .delete()
              .eq("contact_id", contact.id)
              .eq("custom_field_id", id);
    if (error) {
      setSaved((prev) => ({ ...prev, [id]: before }));
      toast.error(t("saveFailed"));
    }
  }

  const rows = [{ id: NAME, field_name: t("name"), field_type: "text" }, ...fields];
  return (
    <div>
      <div className="flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
        <ClipboardList className="h-3 w-3" />
        {t("title")}
      </div>
      <div className="mt-2 space-y-1.5">
        {rows.map((field) => (
          <label key={field.id} className="flex items-center gap-2 px-1 text-xs">
            <span className="w-24 shrink-0 text-muted-foreground">{field.field_name}</span>
            <DetailInput
              field={field}
              value={draft?.id === field.id ? draft.value : (saved[field.id] ?? "")}
              onChange={(value) => setDraft({ id: field.id, value })}
              onCommit={(value) => void commit(field.id, value)}
              disabled={!canEdit}
              className="h-7 min-w-0 flex-1 border-border bg-muted px-2 text-xs text-foreground md:text-xs"
            />
          </label>
        ))}
      </div>
    </div>
  );
}
