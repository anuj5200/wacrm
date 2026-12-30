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

## Set up

1. Apply `supabase/migrations/075_calendar_booking.sql`.
2. In Google Cloud, enable the Google Calendar API. In **Google Auth
   Platform**, set the audience to **Internal** (with **External** in testing
   mode, Google ends the access after 7 days). Then create a client of type
   **Web application**, with the redirect address shown in the CRM under
   **Settings > Calendar**.
3. In **Settings > Calendar**, paste the client ID and secret, press **Sign in
   with Google**, and sign in as the calendar's owner.
4. Add your own numbers as test numbers and try it. Turn on **Book calls for
   all customers** when you are happy.

The app asks Google for `calendar.events.owned` and
`calendar.events.freebusy`. Google has no narrower permission for a main
calendar; the app only uses the main calendar of whoever signed in. The secret
and the access are stored encrypted, and **Disconnect** withdraws the access.
