# Meta leads into the Napnix admin CRM - Technical design

Status: Draft
Requirement doc: docs/requirements/meta-leads-admin-crm.md

## Summary
Reuse the existing central Meta Lead Ads webhook. The Napnix Page gets a `meta_page_registry` row with `tenant_slug = 'napnix-admin'`. When the webhook sees that slug it saves the lead into the master `leads` table instead of forwarding to a tenant, then fires the existing `lead_created` workflow trigger. The email alert is a Workflow row, not code.

## Approaches
- **A (picked):** Meta webhook + admin registry row; email via Workflows. Real-time, reuses signature check, Graph fetch and `send_email` action.
- B: same, email sent in code to an env address. Rejected: recipient/wording change needs a deploy.
- C: poll Graph API every 5 min. Rejected: delay, more code, same token need.

## Design
- `services/metaLeadToAdmin.js` (new): `saveAdminMetaLead(fields, lead, meta)`.
  - Map `full_name`/`email`/`phone_number` → `contactName`/`email`/`phone`; other `field_data` + `campaign_name`, `ad_name`, `platform`, `created_time`, `leadgen_id` → `notes`.
  - Dedupe: `SELECT id FROM leads WHERE email = ? OR phone = ?`; if found, add a note (`LeadModel` notes path used by `/:id/notes`) and return.
  - Else `AssignmentService.getNextAssignee('lead')`, `LeadModel.create({... leadSource: 'meta_lead_ads', status: 'new'})`, then `workflowEngine.trigger('lead_created', 'lead', id, {...lead, entity_type: 'lead'})`. No `autoEnrollService` call.
- `controllers/webhook.controller.js` `handleMetaLeadsWebhook`: after fields are built, `if (reg.tenant_slug === 'napnix-admin') { await saveAdminMetaLead(...); continue; }` before the tenant forward. Also request `ad_name,platform` in the Graph `fields`.
- `controllers/lead.controller.js` `create`: unchanged (criterion 5); Meta leads never pass through it.
- Connect: `routes/oauth.routes.js`
  - `GET /api/admin/meta-leads/connect-url` (auth + isAdmin, in a new admin router or `admin.routes.js`): returns the Facebook dialog URL with signed state `{ tenant: 'napnix-admin', target: 'admin', return_to: <admin url> }`.
  - `/facebook/leads/callback`: if `target === 'admin'`, keep only `page.id === NAPNIX_META_PAGE_ID`; refuse if that Page row exists with another `tenant_slug` (criterion 7); subscribe `leadgen`, upsert row with `tenant_api_url = ''`; skip the tenant `/api/meta-leads/register` POST. Tenant path unchanged.

## API
- `GET /api/admin/meta-leads/connect-url` — admin JWT; 200 `{ url }`; 500 if `META_APP_ID` or `NAPNIX_META_PAGE_ID` unset.
- Callback redirects to `return_to?meta_connect=success|failed&reason=...`.
- Webhook unchanged externally.

## Data
None. Uses existing `leads` and `meta_page_registry` (`tenant_api_url` NOT NULL, stored as `''`).

## Config
- `NAPNIX_META_PAGE_ID` (new, nexs-backend): Napnix Facebook Page id.
- Existing: `META_APP_ID`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, `AI_SETTINGS_SECRET` (secretStore), `API_URL`.
- Meta app: webhook `page` object subscribed to `leadgen` (already done for tenants — verify in app dashboard).

## Frontend
Nexspire-admin Leads page: "Connect Facebook Page" button (admin only) → calls connect-url, `window.location` to it. On return, toast from `meta_connect` query param. States: loading (button spinner), error toast, success toast.

## Test plan
Runner: `node:test` (built in, no new dependency), `npm test` script added. DB and axios stubbed; no real Meta calls.

| Requirement | Test |
|---|---|
| AC1 | `saveAdminMetaLead` creates lead with status `new`, source `meta_lead_ads`, name/email/phone mapped |
| AC2 | notes contain other answers, campaign, ad, platform |
| AC3 | `workflowEngine.trigger('lead_created', ...)` called once with lead data; manual: Workflow + Meta testing tool email arrives |
| AC4 | `autoEnrollService.enrollLead` not called |
| AC5 | existing `LeadController.create` still calls `enrollLead` |
| AC6 | callback with `target: admin` and 2 pages registers only `NAPNIX_META_PAGE_ID` |
| AC7 | callback leaves an existing tenant row for that page id unchanged and redirects `failed&reason=page_owned_by_tenant` |
| AC8 | webhook with tenant slug still POSTs to tenant `/api/meta-leads/incoming` |
| Missing name | contact name falls back to email, then phone; all missing → skipped, logged |
| Duplicate delivery | second call with same email adds a note, creates no lead |
| Graph fetch fails | logged, no lead, no throw |
| Email fails | lead still saved (workflow error caught) |
| Connect-url auth | non-admin → 403 |

## Risks and alternatives
- Standard access may not cover `leads_retrieval` for this Page; then live capture waits for App Review. Verify first with Meta's lead ads testing tool.
- Webhook returns 200 before processing; a crash loses that lead from the CRM (still in the Sheet). Accepted, same as tenant path.
- Dedupe by email/phone merges a returning person into the old lead; accepted.

## Rollout
1. Merge + deploy nexs-backend (auto-deploy; no migration). Set `NAPNIX_META_PAGE_ID`, restart.
2. Deploy Nexspire-admin.
3. Create the Workflow in admin Workflows.
4. Connect the Page; send a test lead from Meta's lead ads testing tool; check lead + email.
Rollback: set registry row `status = 'revoked'` (or `/api/admin/meta-leads/unregister`); revert deploy.

## Open questions
- Same as the requirement doc (Standard access; alert email address).
