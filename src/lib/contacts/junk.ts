import { createClient } from "@/lib/supabase/client";

/** Mark a customer as junk, or bring them back (migration 078). */
export async function setContactJunk(contactId: string, junk: boolean): Promise<boolean> {
  const { error } = await createClient().rpc("set_contact_junk", {
    p_contact_id: contactId,
    p_junk: junk,
  });
  if (error) console.error("Failed to change junk:", error.message);
  return !error;
}
