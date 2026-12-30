-- Tell Meta when a person on the team qualifies a lead that came from a
-- click-to-WhatsApp ad. Does nothing until an account has a settings row with
-- `enabled` on. See docs/meta-lead-reports.md.
CREATE TABLE IF NOT EXISTS public.meta_lead_report_settings (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT false,
  -- Moving a lead to this stage qualifies it. Not a stage `role`: the AI may
  -- move leads out of stages with a role, and never out of this one.
  stage_id UUID REFERENCES public.pipeline_stages(id) ON DELETE SET NULL,
  -- Where Meta collects the events. The app asks Meta for it when empty.
  dataset_id TEXT,
  event_name TEXT NOT NULL DEFAULT 'QualifiedLead'
    CHECK (event_name IN ('QualifiedLead', 'LeadSubmitted')),
  -- Never reported (digits only, with country code).
  test_phones TEXT[] NOT NULL DEFAULT '{}'
);

ALTER TABLE public.meta_lead_report_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.meta_lead_report_settings FROM anon, authenticated;
GRANT ALL ON TABLE public.meta_lead_report_settings TO service_role;

-- One row per customer, so nobody is reported twice.
CREATE TABLE IF NOT EXISTS public.meta_lead_reports (
  contact_id UUID PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  deal_id UUID,
  qualified_by UUID NOT NULL,
  qualified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- unconfirmed: Meta may have it, so it is never sent again.
  status TEXT NOT NULL
    CHECK (status IN ('waiting', 'sending', 'sent', 'skipped', 'failed', 'unconfirmed')),
  skip_reason TEXT CHECK (skip_reason IN ('no_ad_click', 'test_number', 'junk')),
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (contact_id, account_id)
    REFERENCES public.contacts(id, account_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_meta_lead_reports_due
  ON public.meta_lead_reports (account_id, qualified_at)
  WHERE status IN ('waiting', 'sending');

ALTER TABLE public.meta_lead_reports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS meta_lead_reports_select ON public.meta_lead_reports;
CREATE POLICY meta_lead_reports_select ON public.meta_lead_reports FOR SELECT
  USING (public.is_account_member(account_id));

REVOKE ALL ON TABLE public.meta_lead_reports FROM anon, authenticated;
GRANT SELECT ON TABLE public.meta_lead_reports TO authenticated;
GRANT ALL ON TABLE public.meta_lead_reports TO service_role;

-- auth.uid() is set for a signed-in person and null for the AI, automations
-- and the server, so only a person can qualify a lead.
CREATE OR REPLACE FUNCTION public.queue_meta_lead_report()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL OR NEW.contact_id IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND NEW.stage_id IS NOT DISTINCT FROM OLD.stage_id THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.meta_lead_reports AS r (
    contact_id, account_id, deal_id, qualified_by, status, skip_reason
  )
  SELECT c.id, c.account_id, NEW.id, auth.uid(),
         CASE WHEN x.reason IS NULL THEN 'waiting' ELSE 'skipped' END, x.reason
  FROM public.meta_lead_report_settings s
  JOIN public.contacts c ON c.id = NEW.contact_id AND c.account_id = s.account_id
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN c.is_junk THEN 'junk'
      WHEN c.phone_normalized = ANY (s.test_phones) THEN 'test_number'
      WHEN COALESCE(c.referral_source->>'ctwa_clid', '') = '' THEN 'no_ad_click'
    END AS reason
  ) x
  WHERE s.account_id = NEW.account_id AND s.enabled AND s.stage_id = NEW.stage_id
  -- Moving the lead out and back in tries again, unless Meta has it already.
  ON CONFLICT (contact_id) DO UPDATE
    SET deal_id = EXCLUDED.deal_id, qualified_by = EXCLUDED.qualified_by,
        qualified_at = now(), status = EXCLUDED.status,
        skip_reason = EXCLUDED.skip_reason, attempts = 0, error = NULL,
        updated_at = now()
    WHERE r.status IN ('skipped', 'failed');
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Reporting must never stop the team from moving a lead.
  RAISE WARNING 'meta lead report was not queued: %', SQLERRM;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.queue_meta_lead_report() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS queue_meta_lead_report ON public.deals;
CREATE TRIGGER queue_meta_lead_report
  AFTER INSERT OR UPDATE OF stage_id ON public.deals
  FOR EACH ROW EXECUTE FUNCTION public.queue_meta_lead_report();

-- As in 075, plus the two tables above.
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM demo_bookings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM google_calendar_connections WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM meta_lead_report_settings WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM meta_lead_reports WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;
