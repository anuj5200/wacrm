# Automatic pipeline leads

The AI auto-reply adds customers to one sales pipeline.

| What happened | Stage role |
|---|---|
| The call is booked on the calendar | `new_lead` |
| The customer asks for a person, the AI cannot answer, the reply limit is reached, or an agreed call is not on the calendar | `human_needed` |

- One lead per customer. A booked call moves them from `human_needed` to
  `new_lead`. The AI never moves a lead back, and leaves alone any lead the
  team has moved further, won or lost.
- The reason is at the top of the lead's notes, which the card shows.
- Customers who ask for no more messages, and those marked as junk, are not
  added.

## Inbox, Prospects and Junk

- **Inbox:** chats without a lead.
- **Prospects:** chats move here when the customer gets a lead, whether the AI
  or a person adds it, and leave when the lead is deleted.
- **Junk:** **Mark as junk** closes the chat and hides the customer from the
  inbox, prospects, pipeline, contacts and broadcasts. **Not junk** puts all of
  it back. If the number writes again, it comes back by itself with the AI on,
  as a new customer. One that still has a lead comes back to Prospects.

The AI saves what customers say about themselves to the contact's custom fields
and name. It never changes a field that staff have edited or cleared.

## Demos

With a `demo_booked` stage and Google Calendar connected, each lead has a
**Demo time (45 minutes)** field. Saving it checks the calendar, adds the demo,
and moves the lead forward to that stage. Changing the time moves the event,
and emptying the field or deleting the lead removes it. The customer is not
messaged. Dragging a lead to that stage opens it to ask for the time.

## Set up

Apply `077_ai_pipeline_leads.sql`, then choose the stages, all in one pipeline:

```sql
update public.pipeline_stages set role = 'human_needed' where id = '...';
update public.pipeline_stages set role = 'new_lead' where id = '...';
update public.pipeline_stages set role = 'demo_booked' where id = '...';
```

Stages can be renamed and reordered in the CRM. Set `role` to null to stop
using a stage this way.
