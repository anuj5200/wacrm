-- The WhatsApp reminder sent 1 hour before a booked call.
ALTER TABLE public.demo_bookings
  ADD COLUMN IF NOT EXISTS reminder_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (reminder_status IN ('pending', 'sending', 'sent', 'skipped', 'failed')),
  ADD COLUMN IF NOT EXISTS reminder_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reminder_error TEXT;

CREATE INDEX IF NOT EXISTS idx_demo_bookings_reminder_due
  ON public.demo_bookings (starts_at)
  WHERE status = 'confirmed' AND reminder_status = 'pending';

-- Until this is on, only test_phones are reminded.
ALTER TABLE public.google_calendar_connections
  ADD COLUMN IF NOT EXISTS reminders_live BOOLEAN NOT NULL DEFAULT false;

-- Shared by the database's own scheduler and the app, so nobody has to
-- handle it. One row, readable only by the server.
CREATE TABLE IF NOT EXISTS public.booking_cron_secret (
  only_row BOOLEAN PRIMARY KEY DEFAULT true CHECK (only_row),
  secret TEXT NOT NULL DEFAULT (gen_random_uuid()::TEXT || gen_random_uuid()::TEXT)
);
ALTER TABLE public.booking_cron_secret ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.booking_cron_secret FROM anon, authenticated;
GRANT SELECT ON TABLE public.booking_cron_secret TO service_role;
INSERT INTO public.booking_cron_secret DEFAULT VALUES ON CONFLICT DO NOTHING;
