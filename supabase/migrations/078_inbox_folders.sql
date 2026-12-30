-- Inbox, Prospect and Junk, and customer details the AI fills in.
-- Safe to apply before or after the code that uses it.

-- ---- Junk ------------------------------------------------------------
ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS is_junk BOOLEAN NOT NULL DEFAULT false,
  -- What staff have typed or cleared themselves: 'name', or the id of a
  -- custom field. The AI never changes these.
  ADD COLUMN IF NOT EXISTS ai_locked TEXT[] NOT NULL DEFAULT '{}';

UPDATE public.contacts c SET is_junk = true
WHERE NOT c.is_junk AND EXISTS (
  SELECT 1 FROM public.contact_tags ct JOIN public.tags t ON t.id = ct.tag_id
  WHERE ct.contact_id = c.id AND lower(t.name) = 'junk'
);

-- ---- Which list a chat is in -----------------------------------------
-- Junk first, then Prospect for anyone with a lead, else Inbox. Kept on the
-- row by triggers so that open inboxes see a chat move as it happens.
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS folder TEXT NOT NULL DEFAULT 'inbox'
    CHECK (folder IN ('inbox', 'prospect', 'junk'));

CREATE OR REPLACE FUNCTION public.set_conversation_folder()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  NEW.folder := CASE
    WHEN EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = NEW.contact_id AND c.is_junk)
      THEN 'junk'
    WHEN EXISTS (SELECT 1 FROM public.deals d WHERE d.contact_id = NEW.contact_id)
      THEN 'prospect'
    ELSE 'inbox'
  END;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS set_conversation_folder ON public.conversations;
CREATE TRIGGER set_conversation_folder
  BEFORE INSERT OR UPDATE OF folder, contact_id ON public.conversations
  FOR EACH ROW EXECUTE FUNCTION public.set_conversation_folder();

-- Writing `folder` runs the trigger above, which works out the value.
CREATE OR REPLACE FUNCTION public.refresh_conversation_folder()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_TABLE_NAME = 'contacts' THEN
    UPDATE public.conversations SET folder = folder WHERE contact_id = NEW.id;
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' AND OLD.contact_id IS NOT NULL THEN
    UPDATE public.conversations SET folder = folder WHERE contact_id = OLD.contact_id;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.contact_id IS NOT NULL THEN
    UPDATE public.conversations SET folder = folder WHERE contact_id = NEW.contact_id;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS refresh_folder_on_junk ON public.contacts;
CREATE TRIGGER refresh_folder_on_junk
  AFTER UPDATE OF is_junk ON public.contacts
  FOR EACH ROW WHEN (OLD.is_junk IS DISTINCT FROM NEW.is_junk)
  EXECUTE FUNCTION public.refresh_conversation_folder();

DROP TRIGGER IF EXISTS refresh_folder_on_deal ON public.deals;
CREATE TRIGGER refresh_folder_on_deal
  AFTER INSERT OR DELETE OR UPDATE OF contact_id ON public.deals
  FOR EACH ROW EXECUTE FUNCTION public.refresh_conversation_folder();

-- Existing chats, without touching their "updated" time.
ALTER TABLE public.conversations DISABLE TRIGGER set_updated_at;
UPDATE public.conversations SET folder = folder;
ALTER TABLE public.conversations ENABLE TRIGGER set_updated_at;

CREATE INDEX IF NOT EXISTS idx_conversations_folder
  ON public.conversations (account_id, folder, last_message_at DESC);

-- Mark a customer as junk, or bring them back. Runs with the caller's own
-- rights. `p_fresh_start` is for a junk number that writes again: the AI
-- starts over with them as with a new customer.
CREATE OR REPLACE FUNCTION public.set_contact_junk(
  p_contact_id UUID,
  p_junk BOOLEAN,
  p_fresh_start BOOLEAN DEFAULT false
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.contacts SET is_junk = p_junk
  WHERE id = p_contact_id AND is_junk <> p_junk;
  IF NOT FOUND THEN RETURN false; END IF;

  IF p_junk THEN
    UPDATE public.conversations SET status = 'closed', unread_count = 0
    WHERE contact_id = p_contact_id;
  ELSIF p_fresh_start THEN
    UPDATE public.conversations
    SET status = 'open', ai_autoreply_disabled = false, ai_reply_count = 0,
        ai_handoff_summary = NULL, assigned_agent_id = NULL
    WHERE contact_id = p_contact_id;
  ELSE
    UPDATE public.conversations SET status = 'open' WHERE contact_id = p_contact_id;
  END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.set_contact_junk(UUID, BOOLEAN, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_contact_junk(UUID, BOOLEAN, BOOLEAN)
  TO authenticated, service_role;

-- ---- Details the AI saves --------------------------------------------
-- auth.uid() is set for a signed-in person and null for the AI's own writes.
CREATE OR REPLACE FUNCTION public.lock_contact_name()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT ('name' = ANY (NEW.ai_locked))
     AND ((TG_OP = 'INSERT' AND COALESCE(NEW.name, '') <> '')
          OR (TG_OP = 'UPDATE' AND NEW.name IS DISTINCT FROM OLD.name)) THEN
    NEW.ai_locked := NEW.ai_locked || 'name'::TEXT;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS lock_contact_name ON public.contacts;
CREATE TRIGGER lock_contact_name
  BEFORE INSERT OR UPDATE OF name ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.lock_contact_name();

CREATE OR REPLACE FUNCTION public.lock_contact_custom_value()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_contact UUID;
  v_field TEXT;
BEGIN
  IF auth.uid() IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND NEW.value IS NOT DISTINCT FROM OLD.value THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN
    v_contact := OLD.contact_id;
    v_field := OLD.custom_field_id::TEXT;
  ELSE
    v_contact := NEW.contact_id;
    v_field := NEW.custom_field_id::TEXT;
  END IF;
  UPDATE public.contacts SET ai_locked = ai_locked || v_field
  WHERE id = v_contact AND NOT (v_field = ANY (ai_locked));
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS lock_contact_custom_value ON public.contact_custom_values;
CREATE TRIGGER lock_contact_custom_value
  AFTER INSERT OR UPDATE OR DELETE ON public.contact_custom_values
  FOR EACH ROW EXECUTE FUNCTION public.lock_contact_custom_value();

-- Save what the customer told the AI. `p_values` maps custom field ids to
-- values. Anything staff have set or cleared is left alone.
CREATE OR REPLACE FUNCTION public.save_ai_contact_details(
  p_account_id UUID,
  p_contact_id UUID,
  p_name TEXT,
  p_values JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_locked TEXT[];
  v_old_name TEXT;
BEGIN
  SELECT ai_locked, COALESCE(NULLIF(name, ''), phone) INTO v_locked, v_old_name
  FROM public.contacts
  WHERE id = p_contact_id AND account_id = p_account_id
  FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF COALESCE(p_name, '') <> '' AND NOT ('name' = ANY (v_locked)) THEN
    UPDATE public.contacts SET name = p_name
    WHERE id = p_contact_id AND name IS DISTINCT FROM p_name;
    -- A lead still titled with the old name follows it.
    UPDATE public.deals SET title = p_name
    WHERE contact_id = p_contact_id AND title = v_old_name AND title <> p_name;
  END IF;

  INSERT INTO public.contact_custom_values (contact_id, custom_field_id, value)
  SELECT p_contact_id, f.id, v.value
  FROM pg_catalog.jsonb_each_text(COALESCE(p_values, '{}'::JSONB)) v
  JOIN public.custom_fields f ON f.id::TEXT = v.key AND f.account_id = p_account_id
  WHERE COALESCE(v.value, '') <> '' AND NOT (v.key = ANY (v_locked))
  ON CONFLICT (contact_id, custom_field_id) DO UPDATE SET value = EXCLUDED.value;
END;
$$;

REVOKE ALL ON FUNCTION public.save_ai_contact_details(UUID, UUID, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_ai_contact_details(UUID, UUID, TEXT, JSONB)
  TO service_role;

REVOKE ALL ON FUNCTION public.set_conversation_folder() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.refresh_conversation_folder() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.lock_contact_name() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.lock_contact_custom_value() FROM PUBLIC, anon, authenticated;

-- ---- As in 077, but junk is now the column, not a tag ----------------
CREATE OR REPLACE FUNCTION public.record_ai_lead(
  p_account_id UUID,
  p_contact_id UUID,
  p_user_id UUID,
  p_assigned_user_id UUID,
  p_role TEXT,
  p_title TEXT,
  p_note TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_stage public.pipeline_stages%ROWTYPE;
  v_contact public.contacts%ROWTYPE;
  v_deal RECORD;
  v_default_title TEXT;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ai_lead:' || p_contact_id::TEXT, 0)
  );

  SELECT s.* INTO v_stage
  FROM public.pipeline_stages s
  JOIN public.pipelines p ON p.id = s.pipeline_id
  WHERE p.account_id = p_account_id AND s.role = p_role
  ORDER BY p.created_at
  LIMIT 1;
  IF NOT FOUND THEN RETURN 'no_stage'; END IF;

  SELECT * INTO v_contact
  FROM public.contacts
  WHERE id = p_contact_id AND account_id = p_account_id;
  IF NOT FOUND THEN RETURN 'no_contact'; END IF;

  IF v_contact.is_junk THEN
    RETURN 'junk';
  END IF;

  v_default_title := COALESCE(NULLIF(v_contact.name, ''), v_contact.phone, 'WhatsApp lead');

  -- A lead the team is already working on counts before one still waiting.
  SELECT d.id, d.status, d.title, d.notes, s.role INTO v_deal
  FROM public.deals d
  JOIN public.pipeline_stages s ON s.id = d.stage_id
  WHERE d.contact_id = p_contact_id AND d.pipeline_id = v_stage.pipeline_id
  ORDER BY (s.role IS NOT DISTINCT FROM 'human_needed'), d.created_at DESC
  LIMIT 1
  FOR UPDATE OF d;

  IF NOT FOUND THEN
    INSERT INTO public.deals (
      account_id, user_id, pipeline_id, stage_id, contact_id, title, value,
      currency, notes, assigned_to
    ) VALUES (
      p_account_id, p_user_id, v_stage.pipeline_id, v_stage.id, p_contact_id,
      COALESCE(NULLIF(p_title, ''), v_default_title), 0,
      COALESCE((SELECT a.default_currency FROM public.accounts a WHERE a.id = p_account_id), 'USD'),
      p_note,
      (SELECT pr.id FROM public.profiles pr
       WHERE pr.user_id = p_assigned_user_id AND pr.account_id = p_account_id)
    );
    RETURN 'created';
  END IF;

  IF v_deal.status IS DISTINCT FROM 'open'
     OR v_deal.role IS NULL OR v_deal.role = 'demo_booked'
     OR (v_deal.role = 'new_lead' AND p_role = 'human_needed') THEN
    RETURN 'kept';
  END IF;

  UPDATE public.deals
  SET stage_id = v_stage.id,
      title = CASE
        WHEN p_title <> '' AND title = v_default_title THEN p_title
        ELSE title
      END,
      -- Newest first: the card shows the top of the notes.
      notes = pg_catalog.concat_ws(E'\n', p_note, NULLIF(v_deal.notes, ''))
  WHERE id = v_deal.id;
  RETURN CASE WHEN v_deal.role = p_role THEN 'noted' ELSE 'moved' END;
END;
$$;

REVOKE ALL ON FUNCTION public.record_ai_lead(
  UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_ai_lead(
  UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT
) TO service_role;

-- ---- As in 062, plus `p_include_junk` --------------------------------
DROP FUNCTION IF EXISTS public.filter_contacts_by_tags(UUID[], TEXT, INT, INT, TEXT);
CREATE OR REPLACE FUNCTION public.filter_contacts_by_tags(
  p_tag_ids UUID[],
  p_search TEXT DEFAULT NULL,
  p_limit INT DEFAULT 25,
  p_offset INT DEFAULT 0,
  p_phone_pattern TEXT DEFAULT NULL,
  p_include_junk BOOLEAN DEFAULT true
)
RETURNS TABLE (contact contacts, total_count BIGINT)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH matched AS (
    SELECT DISTINCT c.id, c.created_at
    FROM contacts c
    JOIN contact_tags ct ON ct.contact_id = c.id
    WHERE ct.tag_id = ANY(p_tag_ids)
      AND (p_include_junk OR NOT c.is_junk)
      AND (
        p_search IS NULL
        OR c.name ILIKE '%' || p_search || '%'
        OR c.phone ILIKE '%' || p_search || '%'
        OR c.email ILIKE '%' || p_search || '%'
      )
      AND (
        p_phone_pattern IS NULL
        OR c.phone_normalized LIKE p_phone_pattern
      )
  ),
  page AS (
    SELECT id, count(*) OVER() AS total_count
    FROM matched
    ORDER BY created_at DESC, id
    LIMIT p_limit OFFSET p_offset
  )
  SELECT c AS contact, page.total_count
  FROM page
  JOIN contacts c ON c.id = page.id
  ORDER BY c.created_at DESC, c.id;
$$;

ALTER FUNCTION public.filter_contacts_by_tags(UUID[], TEXT, INT, INT, TEXT, BOOLEAN) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.filter_contacts_by_tags(UUID[], TEXT, INT, INT, TEXT, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.filter_contacts_by_tags(UUID[], TEXT, INT, INT, TEXT, BOOLEAN) FROM anon;
GRANT EXECUTE ON FUNCTION public.filter_contacts_by_tags(UUID[], TEXT, INT, INT, TEXT, BOOLEAN) TO authenticated;
