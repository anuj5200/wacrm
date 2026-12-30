"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { InboxView } from "@/components/inbox/inbox-view";
import { ProspectsTable } from "@/components/inbox/prospects-table";

export default function ProspectsPage() {
  return (
    <Suspense fallback={null}>
      <Prospects />
    </Suspense>
  );
}

/** The list, or one prospect's chat (`?c=<id>`). */
function Prospects() {
  return useSearchParams().get("c") ? <InboxView folder="prospect" /> : <ProspectsTable />;
}
