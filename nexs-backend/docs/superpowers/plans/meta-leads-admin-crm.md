# Meta leads into the admin CRM Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Leads from the Napnix Facebook Page land in master `leads` (status `new`, source `meta_lead_ads`) and fire `lead_created`.
**Architecture:** Branch in the existing central webhook on `tenant_slug === 'napnix-admin'`; a new service saves the lead; the FB OAuth callback gets an admin mode limited to `NAPNIX_META_PAGE_ID`.
**Tech Stack:** Express, mysql2 pool, axios, `node:test`.
**Spec:** docs/superpowers/specs/meta-leads-admin-crm.md

## Global Constraints
- Registry slug for the admin CRM: `napnix-admin`. Lead source: `meta_lead_ads`. Status: `new`.
- No `autoEnrollService` call for Meta leads. No new npm dependency. No migration.
- `models/note.model.js` uses Postgres syntax (`$1`, `RETURNING`) and fails on MariaDB: do not use it; append to `leads.notes` instead.

## Review Focus
- Duplicate delivery of the same lead: no second row (Task 1 test `dedupes by email or phone`).
- Form missing name: contact name falls back to email, then phone; none → skipped (Task 1 tests).
- Admin connect when the user manages several Pages (DevBhoomi too): only `NAPNIX_META_PAGE_ID` touched (Task 2 test).
- Page already owned by a tenant: refused, row untouched (Task 2 test).
- Workflow/email failure must not lose the lead (Task 1 test `trigger failure is swallowed`).

---

### Task 1: `services/metaLeadToAdmin.js` + webhook branch

**Files:** Create `services/metaLeadToAdmin.js`, `tests/metaLeadToAdmin.test.js`; Modify `controllers/webhook.controller.js` (`handleMetaLeadsWebhook`), `package.json` (`"test": "node --test tests/"`).

**Interfaces — Produces:**
- `ADMIN_SLUG = 'napnix-admin'`
- `buildAdminLead(fields, lead) -> { contactName, email, phone, notes } | null`
- `saveAdminMetaLead({ fields, lead }, deps?) -> Promise<{ action: 'created'|'merged'|'skipped', id? }>`; `deps = { pool, LeadModel, workflowEngine, AssignmentService }` defaulting to real modules.

- [ ] Tests: maps `full_name`/`email`/`phone_number`; notes contain other answers + `campaign_name`, `ad_name`, `platform`, `created_time`, `id`; name fallback email→phone; all missing → `null`/`skipped`; creates with `leadSource: 'meta_lead_ads'`, `status: 'new'`; triggers `lead_created` once; existing email/phone → `merged`, notes appended, no create; trigger rejection swallowed.
- [ ] Run `npm test` → FAIL (module missing).
- [ ] Implement; webhook: request `fields: 'field_data,form_id,ad_id,ad_name,campaign_name,platform,created_time'`, and `if (reg.tenant_slug === ADMIN_SLUG)` save + update `last_lead_at` + `continue` before the tenant forward.
- [ ] `npm test` → PASS.

### Task 2: Admin connect (backend)

**Files:** Modify `routes/metaLeads.routes.js` (add `GET /connect-url` with `auth, isAdmin` above the internal-key guard), `routes/oauth.routes.js` (callback admin mode), `services/metaLeadToAdmin.js` (`pickAdminPage`), tests.

**Interfaces — Produces:**
- `pickAdminPage(pages, pageId) -> page | null`
- `GET /api/admin/meta-leads/connect-url` → `{ url }` (facebook dialog, state `{ tenant: 'napnix-admin', target: 'admin', return_to: ADMIN_PANEL_URL + '/leads' }`); 503 if `META_APP_ID`/`META_APP_SECRET`/`NAPNIX_META_PAGE_ID` unset.
- Callback with `target === 'admin'`: only `pickAdminPage`; existing row with other `tenant_slug` → redirect `?meta_connect=failed&reason=page_owned_by_tenant`; upsert row with `tenant_api_url = ''`; no tenant register POST; success → `?meta_connect=success`.

- [ ] Tests for `pickAdminPage` (2 pages → only matching; no match → null).
- [ ] Implement, `npm test` → PASS; `node -e "require('./routes/oauth.routes');require('./routes/metaLeads.routes')"` loads.

### Task 3: Admin button (Nexspire-admin)

**Files:** `src/api/` leads or admin API file (`metaLeadsConnectUrl()`), `src/pages/leads/LeadsList.jsx` (admin-only "Connect Facebook Page" button; toast on `meta_connect` param).

- [ ] Implement; `npm run lint` and `npm run build` pass.

### Task 4: Docs + review
- [ ] Add `NAPNIX_META_PAGE_ID` to `.env.example`; `/code-review` medium; fix real findings.
