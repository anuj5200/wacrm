# Calendar booking

When a customer agrees a time for the 15-minute call, the AI auto-reply
checks one Google Calendar, adds the call, confirms it on WhatsApp, and
hands the chat to the team.

- **Hours:** Mon-Fri 11:00-20:00, Sat 11:00-18:00 India time, Sunday closed
  (`src/lib/booking/hours.ts`).
- **Busy time** is anything on that calendar, including events added by hand.
  Moving or deleting a call in Google Calendar frees its time.
- If the calendar cannot be reached, nothing is called booked. The customer
  is told the team will reply, and the chat goes to the team with the time
  they asked for.
- With no calendar connected, the agreed time only goes to the team.
- **Reminder:** the approved `demo_reminder` template goes out 1 hour before.
  The calendar is checked first, so a deleted call gets none and a call moved
  later is reminded at its new time. A call moved to an *earlier* time in the
  calendar can miss its reminder. There is none for calls booked less than 75
  minutes ahead, or for customers who asked for no more messages.

## Set up

1. Apply `075_calendar_booking.sql` and `076_demo_call_reminders.sql` from
   `supabase/migrations`.
2. In Google Cloud, enable the Google Calendar API. In **Google Auth
   Platform**, set the audience to **Internal** (with **External** in testing
   mode, Google ends the access after 7 days). Then create a client of type
   **Web application**, with the redirect address shown in the CRM under
   **Settings > Calendar**.
3. In **Settings > Calendar**, paste the client ID and secret, press **Sign in
   with Google**, and sign in as the calendar's owner.
4. Add your own numbers as test numbers and try it. Turn on **Book calls for
   all customers** when you are happy.

## Turn on reminders

1. Get a Utility template named `demo_reminder` approved, with `{{1}}` for the
   name and `{{2}}` for the call time.
2. Enable `pg_cron` and `pg_net` in Supabase, then run this with your own
   address. The database creates and keeps the secret itself.

   ```sql
   select cron.schedule('booking-reminders', '*/5 * * * *', $$
     select net.http_get(
       url := 'https://YOUR-CRM/api/bookings/cron',
       headers := jsonb_build_object('x-cron-secret',
         (select secret from public.booking_cron_secret)),
       timeout_milliseconds := 30000)
   $$);
   ```
3. Only the numbers in `google_calendar_connections.test_phones` are reminded
   until `reminders_live` is true. Failures are in
   `demo_bookings.reminder_error`.

The app asks Google for `calendar.events.owned` and
`calendar.events.freebusy`. Google has no narrower permission for a main
calendar; the app only uses the main calendar of whoever signed in. The secret
and the access are stored encrypted, and **Disconnect** withdraws the access.
