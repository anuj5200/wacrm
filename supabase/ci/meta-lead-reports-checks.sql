-- Only a person moving an ad lead to the chosen stage queues a report, once.
BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'owner-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000002', 'owner-b@ci.test');

DO $$
DECLARE
  v_a UUID;
  v_user UUID := 'a0000000-0000-4000-8000-000000000001';
  v_pipeline UUID := 'f0000000-0000-4000-8000-00000000000a';
  v_new UUID := 'f1000000-0000-4000-8000-000000000001';
  v_qualified UUID := 'f1000000-0000-4000-8000-000000000002';
  v_click JSONB := '{"ctwa_clid":"click"}';
BEGIN
  SELECT account_id INTO v_a FROM profiles WHERE user_id = v_user;
  INSERT INTO pipelines (id, user_id, account_id, name) VALUES (v_pipeline, v_user, v_a, 'P');
  INSERT INTO pipeline_stages (id, pipeline_id, name, position)
  VALUES (v_new, v_pipeline, 'New', 0), (v_qualified, v_pipeline, 'Qualified', 1);
  INSERT INTO contacts (id, user_id, account_id, phone, referral_source, is_junk) VALUES
    ('c0000000-0000-4000-8000-000000000001', v_user, v_a, '15550000001', v_click, false),
    ('c0000000-0000-4000-8000-000000000002', v_user, v_a, '15550000002', NULL, false),
    ('c0000000-0000-4000-8000-000000000003', v_user, v_a, '+1 555 000 0003', v_click, false),
    ('c0000000-0000-4000-8000-000000000004', v_user, v_a, '15550000004', v_click, true),
    ('c0000000-0000-4000-8000-000000000005', v_user, v_a, '15550000005', v_click, false);
  INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, status)
  SELECT v_user, v_a, v_pipeline, v_new, id, 'lead', 0, 'open' FROM contacts WHERE account_id = v_a;
  INSERT INTO meta_lead_report_settings (account_id, stage_id, test_phones)
  VALUES (v_a, v_qualified, '{15550000003}');

  -- As a person, while switched off.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  UPDATE deals SET stage_id = v_qualified WHERE account_id = v_a;
  IF EXISTS (SELECT 1 FROM meta_lead_reports) THEN
    RAISE EXCEPTION 'a report was queued while switched off';
  END IF;
  UPDATE deals SET stage_id = v_new WHERE account_id = v_a;
  UPDATE meta_lead_report_settings SET enabled = true;

  -- As the AI or an automation: no signed-in person.
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  UPDATE deals SET stage_id = v_qualified WHERE account_id = v_a;
  IF EXISTS (SELECT 1 FROM meta_lead_reports) THEN
    RAISE EXCEPTION 'a report was queued without a person';
  END IF;
  UPDATE deals SET stage_id = v_new WHERE account_id = v_a;
END;
$$;

SELECT set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_got TEXT;
BEGIN
  UPDATE deals SET stage_id = 'f1000000-0000-4000-8000-000000000002';
  SELECT string_agg(right(contact_id::text, 1) || status || COALESCE(':' || skip_reason, ''), ',' ORDER BY contact_id)
    INTO v_got FROM meta_lead_reports;
  IF v_got IS DISTINCT FROM '1waiting,2skipped:no_ad_click,3skipped:test_number,4skipped:junk,5waiting' THEN
    RAISE EXCEPTION 'wrong reports queued: %', v_got;
  END IF;

  BEGIN
    UPDATE meta_lead_reports SET status = 'sent';
    RAISE EXCEPTION 'a member changed a report';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM meta_lead_report_settings;
    RAISE EXCEPTION 'a member read the report settings';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

RESET ROLE;
UPDATE meta_lead_reports SET status = 'sent', attempts = 1 WHERE contact_id = 'c0000000-0000-4000-8000-000000000001';
UPDATE meta_lead_reports SET status = 'failed', attempts = 1 WHERE contact_id = 'c0000000-0000-4000-8000-000000000005';
SET LOCAL ROLE authenticated;
UPDATE deals SET stage_id = 'f1000000-0000-4000-8000-000000000001';
UPDATE deals SET stage_id = 'f1000000-0000-4000-8000-000000000002';

DO $$
BEGIN
  IF (SELECT status || attempts FROM meta_lead_reports WHERE contact_id = 'c0000000-0000-4000-8000-000000000001') <> 'sent1' THEN
    RAISE EXCEPTION 'a sent report was queued again';
  END IF;
  IF (SELECT status || attempts FROM meta_lead_reports WHERE contact_id = 'c0000000-0000-4000-8000-000000000005') <> 'waiting0' THEN
    RAISE EXCEPTION 'a failed report was not queued again';
  END IF;
END;
$$;

SELECT set_config('request.jwt.claims', '{"sub":"b0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM meta_lead_reports) THEN
    RAISE EXCEPTION 'another account can read reports';
  END IF;
END;
$$;

ROLLBACK;
