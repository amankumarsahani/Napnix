/**
 * Central WhatsApp hub: turns one Meta webhook into per-tenant envelopes and
 * forwards them to each tenant's nexcrm-backend /api/whatsapp/incoming.
 *
 * Envelope = { metaPhoneId, messages[], statuses[], raw }, the shape
 * nexcrm-backend services/whatsapp/inbound.js handleEnvelope() expects.
 * `raw` carries only that one change, so the tenant can read media ids and
 * interactive payloads without seeing another tenant's traffic.
 */

const axios = require('axios');
const { pool } = require('../config/database');

// Meta already got its 200, so these retries are our only cover for a tenant
// process that is restarting. The tenant dedupes on message id, so a repeat is safe.
const RETRY_DELAYS_MS = [2000, 8000, 30000];

function messageText(msg) {
    return msg.text?.body
        || msg.button?.text
        || msg.interactive?.button_reply?.title
        || msg.interactive?.list_reply?.title
        || msg.image?.caption
        || msg.video?.caption
        || msg.document?.caption
        || '';
}

function buildEnvelopes(payload) {
    const envelopes = [];
    for (const entry of payload?.entry || []) {
        for (const change of entry.changes || []) {
            const value = change.value || {};
            const phoneNumberId = value.metadata?.phone_number_id;
            const rawMessages = value.messages || [];
            const rawStatuses = value.statuses || [];
            if (!phoneNumberId || (!rawMessages.length && !rawStatuses.length)) continue;

            const nameByWaId = {};
            for (const c of value.contacts || []) nameByWaId[c.wa_id] = c.profile?.name || null;

            envelopes.push({
                phoneNumberId,
                body: {
                    metaPhoneId: phoneNumberId,
                    messages: rawMessages.map((msg) => ({
                        messageId: msg.id,
                        from: msg.from,
                        fromName: nameByWaId[msg.from] || null,
                        text: messageText(msg),
                        mediaType: msg.type && msg.type !== 'text' ? msg.type : 'text',
                        timestamp: Number(msg.timestamp) || Math.floor(Date.now() / 1000)
                    })),
                    statuses: rawStatuses.map((s) => ({
                        messageId: s.id,
                        status: s.status,
                        recipient: s.recipient_id || null,
                        timestamp: Number(s.timestamp) || null,
                        errors: s.errors || null
                    })),
                    raw: { object: payload.object, entry: [{ id: entry.id, changes: [change] }] }
                }
            });
        }
    }
    return envelopes;
}

const defaultDeps = {
    lookupTenant: async (phoneNumberId) => {
        const [rows] = await pool.query(
            'SELECT tenant_api_url FROM whatsapp_phone_registry WHERE meta_phone_id = ?',
            [phoneNumberId]
        );
        return rows[0]?.tenant_api_url || null;
    },
    post: (url, body) => axios.post(url, body, {
        timeout: 10000,
        headers: { 'X-Internal-Key': process.env.INTERNAL_OAUTH_KEY }
    }),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: console
};

async function deliver(url, body, deps) {
    for (let attempt = 0; ; attempt++) {
        try {
            await deps.post(url, body);
            return true;
        } catch (err) {
            const status = err.response?.status;
            // A 4xx (bad internal key, malformed body) will not improve on retry.
            if (status && status < 500) {
                deps.log.error(`[WhatsAppHub] ${url} rejected the payload (${status}): ${err.message}`);
                return false;
            }
            if (attempt >= RETRY_DELAYS_MS.length) {
                deps.log.error(`[WhatsAppHub] gave up forwarding to ${url} after ${attempt + 1} attempts: ${err.message}`);
                return false;
            }
            deps.log.warn(`[WhatsAppHub] forward to ${url} failed (attempt ${attempt + 1}): ${err.message}`);
            await deps.sleep(RETRY_DELAYS_MS[attempt]);
        }
    }
}

// shortcut: retries live in memory only; a hub restart mid-retry or a tenant down >40s
// loses the event. Upgrade to a DB-backed outbox if that shows up in the logs.
async function forwardPayload(payload, deps = defaultDeps) {
    const result = { delivered: 0, unrouted: 0, failed: 0 };
    await Promise.all(buildEnvelopes(payload).map(async ({ phoneNumberId, body }) => {
        let tenantApiUrl;
        try {
            tenantApiUrl = await deps.lookupTenant(phoneNumberId);
        } catch (err) {
            deps.log.error(`[WhatsAppHub] registry lookup failed for ${phoneNumberId}: ${err.message}`);
            result.failed += 1;
            return;
        }
        if (!tenantApiUrl) {
            deps.log.warn(`[WhatsAppHub] no tenant registered for phone_number_id ${phoneNumberId}`);
            result.unrouted += 1;
            return;
        }
        const ok = await deliver(`${tenantApiUrl}/api/whatsapp/incoming`, body, deps);
        result[ok ? 'delivered' : 'failed'] += 1;
    }));
    return result;
}

module.exports = { buildEnvelopes, forwardPayload, RETRY_DELAYS_MS };
