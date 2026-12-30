# Reporting qualified leads to Meta

When someone on the team moves a lead that came from a click-to-WhatsApp ad to
the chosen stage, the CRM tells Meta, through the Conversions API for business
messaging. It is off until an account is switched on below.

- **Only a person counts.** Leads moved by the AI or an automation are not
  reported.
- **Once per customer**, about 10 minutes after the move. Moving the lead back,
  marking it lost or deleting it before then cancels the report.
- **Not reported:** test numbers, junk, and leads without an ad click.
- **What is sent:** the event name and time, the WhatsApp account ID, the ad
  click ID and an event ID made from the CRM's own contact ID. No name, number
  or message.
- The lead shows whether Meta was told. A failed report is tried again when
  the lead is moved out of the stage and back.
- Meta links a chat to the ad for 7 days after the click, so qualify leads
  within that time.

## Switch on

Needs a WhatsApp token with `whatsapp_business_manage_events`, and migrations
`076_demo_call_reminders.sql` and `079_meta_lead_reports.sql`.

1. Enable `pg_cron` and `pg_net` in Supabase and run, with your own address:

   ```sql
   select cron.schedule('meta-lead-reports', '*/5 * * * *', $$
     select net.http_get(
       url := 'https://YOUR-CRM/api/meta-events/cron',
       headers := jsonb_build_object('x-cron-secret',
         (select secret from public.booking_cron_secret)),
       timeout_milliseconds := 30000)
   $$);
   ```
2. Switch the account on. The next report asks Meta for the WhatsApp account's
   dataset, which Meta creates if there is none.

   ```sql
   insert into public.meta_lead_report_settings (account_id, stage_id, test_phones, enabled)
   values ('ACCOUNT', 'QUALIFIED STAGE', '{919999999999}', true);
   ```

Set `enabled` to false to stop at once. Leads qualified while it is off are not
reported later.

`event_name` is `QualifiedLead`. Meta's help pages do not say whether that event
or `LeadSubmitted` feeds the "Maximize number of leads" ad goal; change it to
`LeadSubmitted` if the goal does not appear after the first reports.
