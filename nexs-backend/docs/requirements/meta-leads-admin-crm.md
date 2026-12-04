# Meta leads into the Napnix admin CRM - Requirements

Status: Draft
Technical doc: docs/superpowers/specs/meta-leads-admin-crm.md
Repos: nexs-backend, Nexspire-admin
Ticket: none

## Problem
Leads from Napnix's own Meta lead ads (instant forms) reach the Google Sheet through Meta's Sheets integration, but not the admin CRM (admin.napnix.in). Today Anu copies them in by hand with Import CSV, so new leads wait hours or days and some get missed.

## Users
Napnix admin (role `admin`) in Nexspire-admin. One Facebook Page: the Napnix Page. Tenants are not affected.

## Scope
- A new lead submitted on a Napnix Page lead form appears in admin Leads within a minute, status `new`, source `meta_lead_ads`.
- The lead has name, email and phone from the form; the form's other answers, the campaign, ad and platform go into notes.
- Anu gets an email for each new Meta lead, sent by a Workflow (trigger `lead_created`, condition source contains `meta`, action `send_email`) configured in admin Workflows.
- Meta leads are not auto-enrolled into email campaigns.
- Admin can connect the Napnix Page once from the admin panel (Facebook consent).
- The Google Sheet keeps working as now (Meta fills it); nothing in this feature writes to it.

## Out of scope
- Writing to the Google Sheet.
- Backfilling leads submitted before the connection (they are already imported).
- Other Pages, and tenant Pages (the existing tenant flow stays as is).
- Lead assignment rules beyond what admin lead creation already does.

## Acceptance criteria
1. Given the Napnix Page is connected, when a person submits its lead form, then a lead with status `new`, source `meta_lead_ads`, their name, email and phone shows in admin Leads.
2. Given acceptance criterion 1, then the lead's notes hold the other form answers, campaign name, ad name and platform.
3. Given an active Workflow "lead_created, source contains meta, send_email to Anu", when a Meta lead is created, then Anu receives one email with the lead's name, phone and email.
4. Given a Meta lead is created, then it is not enrolled into any email campaign.
5. Given a lead created by hand or by CSV import, then auto-enroll behaves as before.
6. Given an admin clicks "Connect Facebook Page" and approves, then only the Page with id `NAPNIX_META_PAGE_ID` is registered to the admin CRM; other Pages they manage are not registered or changed.
7. Given a tenant's Page is already registered, when the admin connects, then that Page's registry row is unchanged.
8. Given a lead from a tenant Page, then it is still forwarded to that tenant as before.

## Edge cases
- Empty, missing or very long input: form without email or phone still creates the lead (name required; if name missing, use email or phone as contact name; if all three missing, skip and log). Long answers are kept in notes.
- No permission, or another tenant's/project's data: connect endpoint is admin-only; webhook keeps the Meta signature check; tenant Pages never route to the admin CRM (criterion 7, 8).
- Dates and times across time zones: lead `createdAt` is server insert time; Meta `created_time` (ISO with offset) is copied as-is into notes.
- External service down or slow: if the Graph API fetch fails, log and skip (same as tenant path); Meta does not retry a 200, so the lead stays only in the Sheet; Anu imports it by hand. If email fails, the lead is still saved.
- Same action twice, or two users at once: Meta can deliver the same `leadgen_id` twice; the second delivery does not create a duplicate. A lead whose email or phone already exists in admin Leads is not created again (same rule as CSV import); a note is added to the existing lead instead.

## Open questions
- Does basic (Standard) access to `leads_retrieval` work for the Napnix Page without Meta App Review? Check with Meta's lead ads testing tool after connecting; if not, this waits for App Review.
- Which email should get the alert? (Set in the Workflow, so no code depends on it.)
