-- WACRM migrations chunk 8/8: 068_deals_same_account_pipeline.sql .. 074_hide_stored_secrets.sql
-- Run chunks in order, once, on fresh project abitzu-crm. Do not re-run a succeeded chunk.


-- >>> MIGRATION 068_deals_same_account_pipeline.sql
CREATE OR REPLACE FUNCTION public.enforce_deal_pipeline_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pipeline_stages s
    JOIN pipelines pl ON pl.id = s.pipeline_id
    WHERE s.id = NEW.stage_id
      AND pl.id = NEW.pipeline_id
      AND pl.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'deal stage % does not belong to pipeline % in account %',
      NEW.stage_id, NEW.pipeline_id, NEW.account_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_deal_pipeline_account() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.enforce_deal_pipeline_account() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS deals_enforce_pipeline_account ON deals;
CREATE TRIGGER deals_enforce_pipeline_account
  BEFORE INSERT OR UPDATE OF account_id, pipeline_id, stage_id ON deals
  FOR EACH ROW EXECUTE FUNCTION public.enforce_deal_pipeline_account();

CREATE OR REPLACE FUNCTION public.dashboard_overview(
  p_days INTEGER,
  p_tz TEXT DEFAULT 'UTC'
) RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account UUID;
  v_tz TEXT := 'UTC';
  v_now TIMESTAMPTZ := now();
  v_start TIMESTAMPTZ;
  v_prev_start TIMESTAMPTZ;
  v_prev_end TIMESTAMPTZ;
  v_unit TEXT;
  v_step INTERVAL;
  v_target INTEGER;
  v_attention JSONB;
  v_replies JSONB;
  v_volume JSONB;
  v_kpis JSONB;
  v_pipeline JSONB;
  v_campaigns JSONB;
  v_setup JSONB;
BEGIN
  SELECT p.account_id INTO v_account
  FROM profiles p
  WHERE p.user_id = auth.uid();

  IF v_account IS NULL THEN
    RAISE EXCEPTION 'caller is not a member of an account' USING ERRCODE = '42501';
  END IF;

  IF p_days IS NULL OR p_days NOT IN (1, 7, 30, 90) THEN
    RAISE EXCEPTION 'p_days must be one of 1, 7, 30, 90' USING ERRCODE = '22023';
  END IF;

  IF p_tz IS NOT NULL THEN
    BEGIN
      PERFORM v_now AT TIME ZONE p_tz;
      v_tz := p_tz;
    EXCEPTION WHEN invalid_parameter_value THEN
      v_tz := 'UTC';
    END;
  END IF;

  v_start := (date_trunc('day', v_now AT TIME ZONE v_tz) - make_interval(days => p_days - 1)) AT TIME ZONE v_tz;
  v_prev_start := v_start - make_interval(days => p_days);
  v_prev_end := v_now - make_interval(days => p_days);
  v_unit := CASE WHEN p_days = 1 THEN 'hour' ELSE 'day' END;
  v_step := CASE WHEN p_days = 1 THEN interval '1 hour' ELSE interval '1 day' END;

  SELECT a.reply_target_minutes INTO v_target FROM accounts a WHERE a.id = v_account;
  v_target := COALESCE(v_target, 5);

  WITH awaiting AS (
    SELECT
      c.id,
      c.contact_id,
      c.assigned_agent_id,
      c.last_message_text,
      c.last_inbound_at,
      (c.ai_autoreply_disabled AND c.ai_handoff_summary IS NOT NULL) AS handed_off,
      COALESCE((
        SELECT min(m.created_at)
        FROM messages m
        WHERE m.conversation_id = c.id
          AND m.sender_type = 'customer'
          AND m.created_at > COALESCE(c.last_reply_at, '-infinity'::timestamptz)
      ), c.last_inbound_at) AS waiting_since
    FROM conversations c
    WHERE c.account_id = v_account
      AND c.status <> 'closed'
      AND c.last_inbound_at IS NOT NULL
      AND (c.last_reply_at IS NULL OR c.last_reply_at < c.last_inbound_at)
  ),
  failed AS (
    SELECT m.id, m.conversation_id, m.content_text, m.error_code, m.error_title, m.created_at,
           ct.name AS contact_name, ct.phone AS contact_phone
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    LEFT JOIN contacts ct ON ct.id = c.contact_id
    WHERE c.account_id = v_account
      AND m.sender_type <> 'customer'
      AND m.status = 'failed'
      AND m.created_at >= v_now - interval '24 hours'
  )
  SELECT jsonb_build_object(
    'waiting', (SELECT count(*) FROM awaiting),
    'oldestWaitingSince', (SELECT min(waiting_since) FROM awaiting),
    'waitingOverTarget', (SELECT count(*) FROM awaiting WHERE waiting_since < v_now - make_interval(mins => v_target)),
    'unassigned', (
      SELECT count(*) FROM conversations c
      WHERE c.account_id = v_account AND c.status = 'open' AND c.assigned_agent_id IS NULL
    ),
    'windowsClosing', (
      SELECT count(*) FROM awaiting
      WHERE last_inbound_at > v_now - interval '24 hours'
        AND last_inbound_at <= v_now - interval '22 hours'
    ),
    'failed', (SELECT count(*) FROM failed),
    'failedMessages', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', f.id,
        'conversationId', f.conversation_id,
        'contactName', f.contact_name,
        'contactPhone', f.contact_phone,
        'preview', left(f.content_text, 120),
        'errorCode', f.error_code,
        'errorTitle', f.error_title,
        'at', f.created_at
      ) ORDER BY f.created_at DESC)
      FROM (SELECT * FROM failed ORDER BY created_at DESC LIMIT 10) f
    ), '[]'::jsonb),
    'queue', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'conversationId', q.id,
        'contactName', ct.name,
        'contactPhone', ct.phone,
        'avatarUrl', ct.avatar_url,
        'preview', left(q.last_message_text, 120),
        'waitingSince', q.waiting_since,
        'windowClosesAt', q.last_inbound_at + interval '24 hours',
        'assignedAgentId', q.assigned_agent_id,
        'handedOff', COALESCE(q.handed_off, false)
      ) ORDER BY q.waiting_since)
      FROM (SELECT * FROM awaiting ORDER BY waiting_since LIMIT 6) q
      LEFT JOIN contacts ct ON ct.id = q.contact_id
    ), '[]'::jsonb)
  ) INTO v_attention;

  WITH msgs AS (
    SELECT m.id, m.conversation_id, m.sender_type, m.ai_generated, m.status, m.created_at
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.account_id = v_account
      AND m.created_at >= v_prev_start - interval '1 day'
  ),
  streams AS (
    SELECT
      'human'::text AS kind,
      conversation_id,
      created_at,
      sender_type = 'customer' AS is_customer,
      lag(sender_type = 'customer') OVER (PARTITION BY conversation_id ORDER BY created_at, id) AS prev_customer
    FROM msgs
    WHERE sender_type = 'customer' OR (sender_type = 'agent' AND status <> 'failed')
    UNION ALL
    SELECT
      'ai'::text,
      conversation_id,
      created_at,
      sender_type = 'customer',
      lag(sender_type = 'customer') OVER (PARTITION BY conversation_id ORDER BY created_at, id)
    FROM msgs
    WHERE sender_type = 'customer' OR (ai_generated AND status <> 'failed')
  ),
  turns AS (
    SELECT
      s.kind,
      s.created_at AS asked_at,
      r.sender_id AS reply_agent,
      extract(epoch FROM r.created_at - s.created_at) / 60.0 AS minutes
    FROM streams s
    CROSS JOIN LATERAL (
      SELECT m2.sender_id, m2.created_at
      FROM messages m2
      WHERE m2.conversation_id = s.conversation_id
        AND m2.created_at > s.created_at
        AND m2.status <> 'failed'
        AND CASE WHEN s.kind = 'human' THEN m2.sender_type = 'agent' ELSE m2.ai_generated END
      ORDER BY m2.created_at, m2.id
      LIMIT 1
    ) r
    WHERE s.is_customer
      AND s.prev_customer IS NOT TRUE
      AND s.created_at >= v_prev_start
  ),
  members AS (
    SELECT p.user_id, p.full_name, p.avatar_url, p.account_role
    FROM profiles p
    WHERE p.account_id = v_account
  )
  SELECT jsonb_build_object(
    'medianHuman', (
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes)
      FROM turns WHERE kind = 'human' AND asked_at >= v_start
    ),
    'medianHumanPrevious', (
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes)
      FROM turns WHERE kind = 'human' AND asked_at >= v_prev_start AND asked_at < v_prev_end
    ),
    'team', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'userId', mb.user_id,
        'name', mb.full_name,
        'avatarUrl', mb.avatar_url,
        'role', mb.account_role,
        'presence', mp.status,
        'lastSeenAt', mp.last_seen_at,
        'open', (
          SELECT count(*) FROM conversations c
          WHERE c.account_id = v_account AND c.status <> 'closed' AND c.assigned_agent_id = mb.user_id
        ),
        'replies', (
          SELECT count(*) FROM turns
          WHERE kind = 'human' AND reply_agent = mb.user_id AND asked_at >= v_start
        ),
        'medianMinutes', (
          SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes)
          FROM turns
          WHERE kind = 'human' AND reply_agent = mb.user_id AND asked_at >= v_start
        )
      ) ORDER BY mb.full_name NULLS LAST)
      FROM members mb
      LEFT JOIN member_presence mp ON mp.user_id = mb.user_id AND mp.account_id = v_account
    ), '[]'::jsonb),
    'ai', jsonb_build_object(
      'replies', (
        SELECT count(*)
        FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        WHERE c.account_id = v_account AND m.ai_generated AND m.created_at >= v_start
      ),
      'medianMinutes', (
        SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes)
        FROM turns WHERE kind = 'ai' AND asked_at >= v_start
      )
    )
  ) INTO v_replies;

  WITH buckets AS (
    SELECT b
    FROM generate_series(
      date_trunc(v_unit, v_start AT TIME ZONE v_tz),
      date_trunc(v_unit, v_now AT TIME ZONE v_tz),
      v_step
    ) AS b
  ),
  period_msgs AS (
    SELECT m.sender_type, m.created_at AT TIME ZONE v_tz AS local_at
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.account_id = v_account
      AND m.created_at >= v_start
  ),
  msg_counts AS (
    SELECT date_trunc(v_unit, local_at) AS b,
           count(*) FILTER (WHERE sender_type = 'customer') AS incoming,
           count(*) FILTER (WHERE sender_type <> 'customer') AS outgoing
    FROM period_msgs
    GROUP BY 1
  ),
  conv_counts AS (
    SELECT date_trunc(v_unit, created_at AT TIME ZONE v_tz) AS b, count(*) AS n
    FROM conversations
    WHERE account_id = v_account AND created_at >= v_start
    GROUP BY 1
  ),
  resolved_counts AS (
    SELECT date_trunc(v_unit, closed_at AT TIME ZONE v_tz) AS b, count(*) AS n
    FROM conversations
    WHERE account_id = v_account AND status = 'closed' AND closed_at >= v_start
    GROUP BY 1
  ),
  won_counts AS (
    SELECT date_trunc(v_unit, closed_at AT TIME ZONE v_tz) AS b, count(*) AS n
    FROM deals
    WHERE account_id = v_account AND status = 'won' AND closed_at >= v_start
    GROUP BY 1
  )
  SELECT jsonb_build_object(
    'series', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        't', to_char(bk.b, 'YYYY-MM-DD"T"HH24:MI'),
        'incoming', COALESCE(mc.incoming, 0),
        'outgoing', COALESCE(mc.outgoing, 0),
        'newConversations', COALESCE(cc.n, 0),
        'resolved', COALESCE(rc.n, 0),
        'dealsWon', COALESCE(wc.n, 0)
      ) ORDER BY bk.b)
      FROM buckets bk
      LEFT JOIN msg_counts mc ON mc.b = bk.b
      LEFT JOIN conv_counts cc ON cc.b = bk.b
      LEFT JOIN resolved_counts rc ON rc.b = bk.b
      LEFT JOIN won_counts wc ON wc.b = bk.b
    ), '[]'::jsonb),
    'hourly', (
      SELECT jsonb_agg(COALESCE(h.n, 0) ORDER BY hr.hour)
      FROM generate_series(0, 23) AS hr(hour)
      LEFT JOIN (
        SELECT extract(hour FROM local_at)::int AS hour, count(*) AS n
        FROM period_msgs
        WHERE sender_type = 'customer'
        GROUP BY 1
      ) h ON h.hour = hr.hour
    )
  ) INTO v_volume;

  SELECT jsonb_build_object(
    'newConversations', (
      SELECT count(*) FROM conversations
      WHERE account_id = v_account AND created_at >= v_start
    ),
    'newConversationsPrevious', (
      SELECT count(*) FROM conversations
      WHERE account_id = v_account AND created_at >= v_prev_start AND created_at < v_prev_end
    ),
    'resolved', (
      SELECT count(*) FROM conversations
      WHERE account_id = v_account AND status = 'closed' AND closed_at >= v_start
    ),
    'resolvedPrevious', (
      SELECT count(*) FROM conversations
      WHERE account_id = v_account AND status = 'closed' AND closed_at >= v_prev_start AND closed_at < v_prev_end
    ),
    'dealsWon', (
      SELECT count(*) FROM deals
      WHERE account_id = v_account AND status = 'won' AND closed_at >= v_start
    ),
    'dealsWonPrevious', (
      SELECT count(*) FROM deals
      WHERE account_id = v_account AND status = 'won' AND closed_at >= v_prev_start AND closed_at < v_prev_end
    ),
    'dealsWonValue', (
      SELECT COALESCE(sum(value), 0) FROM deals
      WHERE account_id = v_account AND status = 'won' AND closed_at >= v_start
    ),
    'broadcastDelivered', (
      SELECT COALESCE(sum(delivered_count), 0) FROM broadcasts
      WHERE account_id = v_account AND status IN ('sending', 'sent')
        AND COALESCE(scheduled_at, created_at) >= v_start
    ),
    'broadcastRead', (
      SELECT COALESCE(sum(read_count), 0) FROM broadcasts
      WHERE account_id = v_account AND status IN ('sending', 'sent')
        AND COALESCE(scheduled_at, created_at) >= v_start
    ),
    'broadcastDeliveredPrevious', (
      SELECT COALESCE(sum(delivered_count), 0) FROM broadcasts
      WHERE account_id = v_account AND status IN ('sending', 'sent')
        AND COALESCE(scheduled_at, created_at) >= v_prev_start
        AND COALESCE(scheduled_at, created_at) < v_prev_end
    ),
    'broadcastReadPrevious', (
      SELECT COALESCE(sum(read_count), 0) FROM broadcasts
      WHERE account_id = v_account AND status IN ('sending', 'sent')
        AND COALESCE(scheduled_at, created_at) >= v_prev_start
        AND COALESCE(scheduled_at, created_at) < v_prev_end
    )
  ) INTO v_kpis;

  SELECT jsonb_build_object(
    'pipelines', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', pl.id, 'name', pl.name) ORDER BY pl.created_at, pl.id)
      FROM pipelines pl
      WHERE pl.account_id = v_account
    ), '[]'::jsonb),
    'stages', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', s.id,
        'pipelineId', s.pipeline_id,
        'name', s.name,
        'color', s.color,
        'dealCount', (SELECT count(*) FROM deals d WHERE d.account_id = v_account AND d.stage_id = s.id AND d.status = 'open'),
        'totalValue', (SELECT COALESCE(sum(d.value), 0) FROM deals d WHERE d.account_id = v_account AND d.stage_id = s.id AND d.status = 'open')
      ) ORDER BY s.position, s.created_at)
      FROM pipeline_stages s
      JOIN pipelines pl ON pl.id = s.pipeline_id
      WHERE pl.account_id = v_account
    ), '[]'::jsonb),
    'stats', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'pipelineId', pl.id,
        'won', (
          SELECT count(*) FROM deals d
          WHERE d.account_id = v_account AND d.pipeline_id = pl.id AND d.status = 'won' AND d.closed_at >= v_start
        ),
        'lost', (
          SELECT count(*) FROM deals d
          WHERE d.account_id = v_account AND d.pipeline_id = pl.id AND d.status = 'lost' AND d.closed_at >= v_start
        ),
        'avgDaysToWin', (
          SELECT avg(extract(epoch FROM d.closed_at - d.created_at) / 86400.0) FROM deals d
          WHERE d.account_id = v_account AND d.pipeline_id = pl.id AND d.status = 'won' AND d.closed_at >= v_start
        ),
        'idleDeals', (
          SELECT count(*) FROM deals d
          WHERE d.account_id = v_account AND d.pipeline_id = pl.id AND d.status = 'open' AND d.updated_at < v_now - interval '7 days'
        )
      ))
      FROM pipelines pl
      WHERE pl.account_id = v_account
    ), '[]'::jsonb)
  ) INTO v_pipeline;

  SELECT jsonb_build_object(
    'latestBroadcast', (
      SELECT jsonb_build_object(
        'id', b.id,
        'name', b.name,
        'status', b.status,
        'at', COALESCE(b.scheduled_at, b.created_at),
        'recipients', b.total_recipients,
        'delivered', b.delivered_count,
        'read', b.read_count,
        'replied', b.replied_count,
        'failed', b.failed_count
      )
      FROM broadcasts b
      WHERE b.account_id = v_account AND b.status IN ('sending', 'sent', 'failed')
      ORDER BY COALESCE(b.scheduled_at, b.created_at) DESC
      LIMIT 1
    ),
    'automationRuns', (
      SELECT count(*) FROM automation_logs
      WHERE account_id = v_account AND created_at >= v_start
    ),
    'automationFailed', (
      SELECT count(*) FROM automation_logs
      WHERE account_id = v_account AND created_at >= v_start AND status = 'failed'
    ),
    'flowFailed', (
      SELECT count(*) FROM flow_runs
      WHERE account_id = v_account AND status = 'failed' AND ended_at >= v_start
    ),
    'topFailingFlow', (
      SELECT jsonb_build_object('id', f.id, 'name', f.name, 'failed', count(*))
      FROM flow_runs r
      JOIN flows f ON f.id = r.flow_id
      WHERE r.account_id = v_account AND r.status = 'failed' AND r.ended_at >= v_start
      GROUP BY f.id, f.name
      ORDER BY count(*) DESC, f.name
      LIMIT 1
    ),
    'templatesApproved', (
      SELECT count(*) FROM message_templates
      WHERE account_id = v_account AND status = 'APPROVED'
    ),
    'templatesRejected', (
      SELECT count(*) FROM message_templates
      WHERE account_id = v_account AND status = 'REJECTED'
    )
  ) INTO v_campaigns;

  SELECT jsonb_build_object(
    'whatsappConnected', EXISTS (
      SELECT 1 FROM whatsapp_config WHERE account_id = v_account AND status = 'connected'
    ),
    'hasContacts', EXISTS (SELECT 1 FROM contacts WHERE account_id = v_account),
    'hasApprovedTemplate', EXISTS (
      SELECT 1 FROM message_templates WHERE account_id = v_account AND status = 'APPROVED'
    ),
    'memberCount', (SELECT count(*) FROM profiles WHERE account_id = v_account),
    'hasConversations', EXISTS (SELECT 1 FROM conversations WHERE account_id = v_account)
  ) INTO v_setup;

  RETURN jsonb_build_object(
    'generatedAt', v_now,
    'timeZone', v_tz,
    'days', p_days,
    'unit', v_unit,
    'periodStart', v_start,
    'previousStart', v_prev_start,
    'previousEnd', v_prev_end,
    'replyTargetMinutes', v_target,
    'attention', v_attention,
    'replies', v_replies,
    'volume', v_volume,
    'kpis', v_kpis,
    'pipeline', v_pipeline,
    'campaigns', v_campaigns,
    'setup', v_setup
  );
END;
$$;

ALTER FUNCTION public.dashboard_overview(INTEGER, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.dashboard_overview(INTEGER, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dashboard_overview(INTEGER, TEXT) TO authenticated;

-- >>> MIGRATION 069_private_storage_buckets.sql
UPDATE storage.buckets
SET public = FALSE
WHERE id IN ('avatars', 'flow-media', 'chat-media');

CREATE OR REPLACE FUNCTION public.storage_media_proxy_url(url TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT regexp_replace(
    url,
    '^https?://[^/?#]+/storage/v1/object/public/(avatars|flow-media|chat-media)/((?:account-)?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/[^?#]+)([?#].*)?$',
    '/api/media/\1/\2'
  );
$$;

CREATE OR REPLACE FUNCTION public.normalize_storage_media_urls()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_TABLE_NAME = 'messages' THEN
    NEW.media_url := public.storage_media_proxy_url(NEW.media_url);
  ELSIF TG_TABLE_NAME = 'profiles' THEN
    NEW.avatar_url := public.storage_media_proxy_url(NEW.avatar_url);
  ELSIF TG_TABLE_NAME = 'message_templates' THEN
    NEW.header_media_url := public.storage_media_proxy_url(NEW.header_media_url);
  ELSIF TG_TABLE_NAME = 'flow_nodes'
        AND jsonb_typeof(NEW.config -> 'media_url') = 'string' THEN
    NEW.config := jsonb_set(
      NEW.config,
      '{media_url}',
      to_jsonb(public.storage_media_proxy_url(NEW.config ->> 'media_url'))
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS normalize_storage_media_urls ON public.messages;
CREATE TRIGGER normalize_storage_media_urls
  BEFORE INSERT OR UPDATE OF media_url ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.normalize_storage_media_urls();

DROP TRIGGER IF EXISTS normalize_storage_media_urls ON public.profiles;
CREATE TRIGGER normalize_storage_media_urls
  BEFORE INSERT OR UPDATE OF avatar_url ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.normalize_storage_media_urls();

DROP TRIGGER IF EXISTS normalize_storage_media_urls ON public.message_templates;
CREATE TRIGGER normalize_storage_media_urls
  BEFORE INSERT OR UPDATE OF header_media_url ON public.message_templates
  FOR EACH ROW EXECUTE FUNCTION public.normalize_storage_media_urls();

DROP TRIGGER IF EXISTS normalize_storage_media_urls ON public.flow_nodes;
CREATE TRIGGER normalize_storage_media_urls
  BEFORE INSERT OR UPDATE OF config ON public.flow_nodes
  FOR EACH ROW EXECUTE FUNCTION public.normalize_storage_media_urls();

UPDATE public.messages
SET media_url = public.storage_media_proxy_url(media_url)
WHERE media_url LIKE '%/storage/v1/object/public/%'
  AND media_url IS DISTINCT FROM public.storage_media_proxy_url(media_url);

UPDATE public.profiles
SET avatar_url = public.storage_media_proxy_url(avatar_url)
WHERE avatar_url LIKE '%/storage/v1/object/public/%'
  AND avatar_url IS DISTINCT FROM public.storage_media_proxy_url(avatar_url);

UPDATE public.message_templates
SET header_media_url = public.storage_media_proxy_url(header_media_url)
WHERE header_media_url LIKE '%/storage/v1/object/public/%'
  AND header_media_url IS DISTINCT FROM public.storage_media_proxy_url(header_media_url);

UPDATE public.flow_nodes
SET config = jsonb_set(
  config,
  '{media_url}',
  to_jsonb(public.storage_media_proxy_url(config ->> 'media_url'))
)
WHERE jsonb_typeof(config -> 'media_url') = 'string'
  AND config ->> 'media_url' LIKE '%/storage/v1/object/public/%'
  AND config ->> 'media_url' IS DISTINCT FROM public.storage_media_proxy_url(config ->> 'media_url');

-- >>> MIGRATION 070_whatsapp_config_app_secret_binding.sql
ALTER TABLE whatsapp_config ADD COLUMN IF NOT EXISTS app_secret_binding TEXT;

-- >>> MIGRATION 071_guard_automation_loops.sql
CREATE OR REPLACE FUNCTION public.automation_steps_check_parent()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_parent_automation UUID;
  v_cursor UUID;
  v_steps INTEGER := 0;
BEGIN
  IF NEW.parent_step_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.parent_step_id = NEW.id THEN
    RAISE EXCEPTION 'automation step % cannot be its own parent', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT automation_id INTO v_parent_automation
  FROM automation_steps
  WHERE id = NEW.parent_step_id;

  IF v_parent_automation IS NULL THEN
    RAISE EXCEPTION 'parent step % does not exist', NEW.parent_step_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_parent_automation <> NEW.automation_id THEN
    RAISE EXCEPTION 'parent step % belongs to a different automation', NEW.parent_step_id
      USING ERRCODE = 'check_violation';
  END IF;

  v_cursor := NEW.parent_step_id;
  WHILE v_cursor IS NOT NULL LOOP
    IF v_cursor = NEW.id THEN
      RAISE EXCEPTION 'automation step % would create a parent cycle', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
    v_steps := v_steps + 1;
    IF v_steps > 10000 THEN
      RAISE EXCEPTION 'automation step parent chain is too deep'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT parent_step_id INTO v_cursor
    FROM automation_steps
    WHERE id = v_cursor;
  END LOOP;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.automation_steps_check_parent() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS automation_steps_check_parent ON public.automation_steps;
CREATE TRIGGER automation_steps_check_parent
  BEFORE INSERT OR UPDATE ON public.automation_steps
  FOR EACH ROW
  EXECUTE FUNCTION public.automation_steps_check_parent();

CREATE OR REPLACE FUNCTION public.claimable_automation_executions(
  p_now TIMESTAMPTZ,
  p_total_limit INTEGER,
  p_per_account_limit INTEGER
)
RETURNS SETOF automation_pending_executions
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH ranked AS (
    SELECT id,
      ROW_NUMBER() OVER (PARTITION BY account_id ORDER BY run_at, id) AS rn
    FROM automation_pending_executions
    WHERE status = 'pending'
      AND run_at <= p_now
  )
  SELECT pe.*
  FROM automation_pending_executions pe
  JOIN ranked r ON r.id = pe.id
  WHERE r.rn <= GREATEST(p_per_account_limit, 1)
  ORDER BY r.rn, pe.run_at, pe.id
  LIMIT GREATEST(p_total_limit, 0);
$$;

REVOKE ALL ON FUNCTION public.claimable_automation_executions(TIMESTAMPTZ, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claimable_automation_executions(TIMESTAMPTZ, INTEGER, INTEGER) TO service_role;

-- >>> MIGRATION 072_same_account_row_links.sql
DO $$
DECLARE
  v_mismatched INTEGER;
BEGIN
  SELECT count(*) INTO v_mismatched
  FROM public.conversations c
  JOIN public.contacts ct ON ct.id = c.contact_id
  WHERE ct.account_id <> c.account_id;

  IF v_mismatched > 0 THEN
    RAISE EXCEPTION '% conversation(s) point to a contact of another account, so nothing was changed', v_mismatched
      USING ERRCODE = 'check_violation',
        HINT = 'List them with: SELECT c.id, c.account_id, c.contact_id FROM conversations c JOIN contacts ct ON ct.id = c.contact_id WHERE ct.account_id <> c.account_id; then point each one to a contact of its own account, or delete it together with its messages, and run this migration again.';
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_id_account
  ON public.contacts(id, account_id);

ALTER TABLE public.conversations
  DROP CONSTRAINT IF EXISTS conversations_contact_id_fkey;
ALTER TABLE public.conversations
  ADD CONSTRAINT conversations_contact_id_fkey
  FOREIGN KEY (contact_id, account_id)
  REFERENCES public.contacts(id, account_id) ON DELETE CASCADE;

UPDATE public.deals d
SET contact_id = NULL
FROM public.contacts ct
WHERE d.contact_id = ct.id
  AND ct.account_id <> d.account_id;

ALTER TABLE public.deals
  DROP CONSTRAINT IF EXISTS deals_contact_id_fkey;
ALTER TABLE public.deals
  ADD CONSTRAINT deals_contact_id_fkey
  FOREIGN KEY (contact_id, account_id)
  REFERENCES public.contacts(id, account_id) ON DELETE SET NULL (contact_id);

DELETE FROM public.contact_tags xt
USING public.contacts c, public.tags tg
WHERE xt.contact_id = c.id
  AND xt.tag_id = tg.id
  AND c.account_id <> tg.account_id;

CREATE OR REPLACE FUNCTION public.contact_tags_same_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_contact_account UUID;
  v_tag_account UUID;
BEGIN
  SELECT account_id INTO v_contact_account FROM contacts WHERE id = NEW.contact_id;
  SELECT account_id INTO v_tag_account FROM tags WHERE id = NEW.tag_id;
  IF v_contact_account IS NULL OR v_tag_account IS NULL OR v_contact_account <> v_tag_account THEN
    RAISE EXCEPTION 'contact % and tag % belong to different accounts', NEW.contact_id, NEW.tag_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.contact_tags_same_account() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS contact_tags_same_account ON public.contact_tags;
CREATE TRIGGER contact_tags_same_account
  BEFORE INSERT OR UPDATE ON public.contact_tags
  FOR EACH ROW
  EXECUTE FUNCTION public.contact_tags_same_account();

DELETE FROM public.contact_custom_values ccv
USING public.contacts c, public.custom_fields cf
WHERE ccv.contact_id = c.id
  AND ccv.custom_field_id = cf.id
  AND c.account_id <> cf.account_id;

CREATE OR REPLACE FUNCTION public.contact_custom_values_same_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_contact_account UUID;
  v_field_account UUID;
BEGIN
  SELECT account_id INTO v_contact_account FROM contacts WHERE id = NEW.contact_id;
  SELECT account_id INTO v_field_account FROM custom_fields WHERE id = NEW.custom_field_id;
  IF v_contact_account IS NULL OR v_field_account IS NULL OR v_contact_account <> v_field_account THEN
    RAISE EXCEPTION 'contact % and custom field % belong to different accounts', NEW.contact_id, NEW.custom_field_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.contact_custom_values_same_account() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS contact_custom_values_same_account ON public.contact_custom_values;
CREATE TRIGGER contact_custom_values_same_account
  BEFORE INSERT OR UPDATE ON public.contact_custom_values
  FOR EACH ROW
  EXECUTE FUNCTION public.contact_custom_values_same_account();

UPDATE public.messages m
SET reply_to_message_id = NULL
FROM public.messages r
WHERE m.reply_to_message_id = r.id
  AND r.conversation_id <> m.conversation_id;

CREATE OR REPLACE FUNCTION public.messages_reply_same_conversation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_conversation UUID;
BEGIN
  IF NEW.reply_to_message_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT conversation_id INTO v_conversation FROM messages WHERE id = NEW.reply_to_message_id;
  IF v_conversation IS NULL OR v_conversation <> NEW.conversation_id THEN
    RAISE EXCEPTION 'reply target % is not in this conversation', NEW.reply_to_message_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.messages_reply_same_conversation() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS messages_reply_same_conversation ON public.messages;
CREATE TRIGGER messages_reply_same_conversation
  BEFORE INSERT OR UPDATE ON public.messages
  FOR EACH ROW
  EXECUTE FUNCTION public.messages_reply_same_conversation();

-- >>> MIGRATION 073_former_admin_access.sql
CREATE OR REPLACE FUNCTION public.stop_access_of_former_admin()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.account_invitations
  WHERE account_id = OLD.account_id
    AND created_by_user_id = OLD.user_id
    AND accepted_at IS NULL;

  UPDATE public.webhook_endpoints
  SET is_active = false
  WHERE account_id = OLD.account_id
    AND created_by = OLD.user_id
    AND is_active;

  UPDATE public.api_keys
  SET revoked_at = NOW()
  WHERE account_id = OLD.account_id
    AND created_by = OLD.user_id
    AND revoked_at IS NULL;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.stop_access_of_former_admin() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS stop_access_of_former_admin ON public.profiles;
CREATE TRIGGER stop_access_of_former_admin
  AFTER UPDATE OF account_id, account_role ON public.profiles
  FOR EACH ROW
  WHEN (
    OLD.account_role IN ('owner', 'admin')
    AND (
      NEW.account_id IS DISTINCT FROM OLD.account_id
      OR NEW.account_role NOT IN ('owner', 'admin')
    )
  )
  EXECUTE FUNCTION public.stop_access_of_former_admin();

REVOKE UPDATE ON TABLE public.account_invitations FROM anon, authenticated;

REVOKE SELECT ON TABLE public.account_invitations FROM anon, authenticated;
GRANT SELECT (
  id, account_id, role, created_by_user_id, label,
  created_at, expires_at, accepted_at, accepted_by_user_id
) ON TABLE public.account_invitations TO authenticated;

CREATE OR REPLACE FUNCTION public.require_invitation_maker()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF (SELECT auth.role()) = 'authenticated'
     AND NEW.created_by_user_id IS DISTINCT FROM (SELECT auth.uid())
  THEN
    RAISE EXCEPTION 'an invitation can only be created in your own name'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.accepted_at IS NOT NULL OR NEW.accepted_by_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'a new invitation cannot start out accepted'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.expires_at > NOW() + INTERVAL '366 days' THEN
    RAISE EXCEPTION 'an invitation cannot last longer than a year'
      USING ERRCODE = 'check_violation';
  END IF;

  PERFORM 1
  FROM public.profiles
  WHERE user_id = NEW.created_by_user_id
    AND account_id = NEW.account_id
    AND account_role IN ('owner', 'admin')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'an invitation must be created by an owner or admin of the account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.require_invitation_maker() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS require_invitation_maker ON public.account_invitations;
CREATE TRIGGER require_invitation_maker
  BEFORE INSERT ON public.account_invitations
  FOR EACH ROW
  EXECUTE FUNCTION public.require_invitation_maker();

CREATE OR REPLACE FUNCTION public.require_api_key_maker()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF (SELECT auth.role()) = 'authenticated'
     AND NEW.created_by IS DISTINCT FROM (SELECT auth.uid())
  THEN
    RAISE EXCEPTION 'an API key can only be created in your own name'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  PERFORM 1
  FROM public.profiles
  WHERE user_id = NEW.created_by
    AND account_id = NEW.account_id
    AND account_role IN ('owner', 'admin')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'an API key must be created by an owner or admin of the account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.require_api_key_maker() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS require_api_key_maker ON public.api_keys;
CREATE TRIGGER require_api_key_maker
  BEFORE INSERT ON public.api_keys
  FOR EACH ROW
  EXECUTE FUNCTION public.require_api_key_maker();

CREATE OR REPLACE FUNCTION public.keep_api_key_stopped()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL THEN
    RAISE EXCEPTION 'a stopped API key cannot be used again; create a new one'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.created_by IS NULL AND OLD.created_by IS NOT NULL AND NEW.revoked_at IS NULL THEN
    NEW.revoked_at := NOW();
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.keep_api_key_stopped() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS keep_api_key_stopped ON public.api_keys;
CREATE TRIGGER keep_api_key_stopped
  BEFORE UPDATE ON public.api_keys
  FOR EACH ROW
  EXECUTE FUNCTION public.keep_api_key_stopped();

REVOKE UPDATE ON TABLE public.api_keys FROM anon, authenticated;
GRANT UPDATE (revoked_at) ON TABLE public.api_keys TO authenticated;

DELETE FROM public.account_invitations inv
WHERE inv.accepted_at IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.user_id = inv.created_by_user_id
      AND p.account_id = inv.account_id
      AND p.account_role IN ('owner', 'admin')
  );

UPDATE public.webhook_endpoints w
SET is_active = false
WHERE w.is_active
  AND w.created_by IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.user_id = w.created_by
      AND p.account_id = w.account_id
  );

DO $$
DECLARE
  v_names TEXT;
BEGIN
  SELECT string_agg(format('%s (%s, account %s)', k.name, k.key_prefix, k.account_id), '; ')
  INTO v_names
  FROM public.api_keys k
  WHERE k.revoked_at IS NULL
    AND (k.expires_at IS NULL OR k.expires_at > NOW())
    AND NOT EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE p.user_id = k.created_by
        AND p.account_id = k.account_id
        AND p.account_role IN ('owner', 'admin')
    );

  IF v_names IS NOT NULL THEN
    RAISE WARNING 'these API keys were made by someone who is no longer an admin and still work, revoke the ones you do not need: %', v_names;
  END IF;
END;
$$;

-- >>> MIGRATION 074_hide_stored_secrets.sql
REVOKE SELECT ON TABLE public.whatsapp_config FROM anon, authenticated;
GRANT SELECT (
  id, user_id, phone_number_id, waba_id, status, connected_at, created_at,
  updated_at, registered_at, subscribed_apps_at, last_registration_error,
  account_id, mirror_inbound_media
) ON TABLE public.whatsapp_config TO authenticated;

REVOKE SELECT, INSERT, UPDATE ON TABLE public.ai_configs FROM anon, authenticated;
GRANT SELECT (
  id, account_id, created_by, provider, model, system_prompt, is_active,
  auto_reply_enabled, auto_reply_max_per_conversation, created_at, updated_at,
  handoff_agent_id, base_url
) ON TABLE public.ai_configs TO authenticated;

REVOKE SELECT, INSERT, UPDATE ON TABLE public.webhook_endpoints FROM anon, authenticated;
GRANT SELECT (
  id, account_id, created_by, url, events, is_active, last_delivery_at,
  failure_count, created_at
) ON TABLE public.webhook_endpoints TO authenticated;
