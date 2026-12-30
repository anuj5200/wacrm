-- Leads the AI adds to the sales pipeline. A stage takes them only when it
-- has a role, so its name can be changed freely, and an account that sets
-- no roles gets no automatic leads.
ALTER TABLE public.pipeline_stages
  ADD COLUMN IF NOT EXISTS role TEXT
    CHECK (role IN ('human_needed', 'new_lead', 'demo_booked'));

-- The 45-minute demo sales agrees with the customer. The calendar event's id
-- comes from the deal's id.
ALTER TABLE public.deals
  ADD COLUMN IF NOT EXISTS demo_starts_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_stages_role
  ON public.pipeline_stages (pipeline_id, role)
  WHERE role IS NOT NULL;

-- Put the customer in the stage with this role, or move them there from
-- "human_needed" once a call is booked. One lead per customer: a lead the
-- team has moved further, won or lost is left alone. Contacts tagged "Junk"
-- are skipped. The lock makes messages arriving together take turns.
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

  IF EXISTS (
    SELECT 1
    FROM public.contact_tags ct
    JOIN public.tags t ON t.id = ct.tag_id
    WHERE ct.contact_id = p_contact_id AND pg_catalog.lower(t.name) = 'junk'
  ) THEN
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
