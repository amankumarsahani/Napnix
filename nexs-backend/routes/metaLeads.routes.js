/**
 * Meta Lead Ads — control-plane internal endpoints.  /api/admin/meta-leads
 *
 * Called server-to-server by a tenant's nexcrm-backend (metaLeadAds adapter),
 * authenticated by the shared INTERNAL_OAUTH_KEY — NOT admin auth, since the
 * caller is another service, not a logged-in admin. The consent + subscription
 * side of the flow lives in routes/oauth.routes.js; this only handles teardown.
 */

const express = require('express');
const router = express.Router();
const axios = require('axios');
const { pool } = require('../config/database');
const { decryptSecret } = require('../services/secretStore');

const INTERNAL_OAUTH_KEY = process.env.INTERNAL_OAUTH_KEY;
const { auth, isAdmin } = require('../middleware/auth');
const oauthState = require('../services/oauthState');
const { ADMIN_SLUG } = require('../services/metaLeadToAdmin');

// GET /api/admin/meta-leads/connect-url — admin JWT, not the internal key, so it
// is registered BEFORE the internal-key guard below. Returns the Facebook consent
// URL that connects the Napnix Page (NAPNIX_META_PAGE_ID) to the admin CRM.
router.get('/connect-url', auth, isAdmin, (req, res) => {
    const appId = process.env.META_APP_ID || process.env.FACEBOOK_APP_ID;
    const hasSecret = process.env.META_APP_SECRET || process.env.FACEBOOK_APP_SECRET;
    if (!appId || !hasSecret || !process.env.NAPNIX_META_PAGE_ID) {
        return res.status(503).json({ error: 'Meta Lead Ads not configured (META_APP_ID, META_APP_SECRET, NAPNIX_META_PAGE_ID)' });
    }
    const adminUrl = (process.env.ADMIN_PANEL_URL || 'https://admin.napnix.in').replace(/\/$/, '');
    const state = oauthState.sign(
        { tenant: ADMIN_SLUG, target: 'admin', return_to: `${adminUrl}/leads` },
        { expiresIn: '10m' }
    );
    const apiUrl = (process.env.API_URL || 'https://api.napnix.in').replace(/\/$/, '');
    res.json({ url: `${apiUrl}/oauth/facebook/leads/admin-start?state=${encodeURIComponent(state)}` });
});

router.use((req, res, next) => {
    if (!INTERNAL_OAUTH_KEY || req.headers['x-internal-key'] !== INTERNAL_OAUTH_KEY) {
        return res.status(403).json({ error: 'Invalid internal key' });
    }
    next();
});

// POST /api/admin/meta-leads/unregister  { pageId }
// Tenant disconnected the Page: stop delivering its leads. Unsubscribe the app
// from the Page's leadgen field (best-effort) and mark the registry row revoked.
router.post('/unregister', async (req, res) => {
    const { pageId } = req.body || {};
    if (!pageId) return res.status(400).json({ error: 'pageId required' });

    try {
        const [rows] = await pool.query(
            // the admin CRM's Page is never disconnected by a tenant call
            `SELECT page_token_encrypted FROM meta_page_registry WHERE page_id = ? AND tenant_slug <> ?`,
            [String(pageId), ADMIN_SLUG]
        );

        if (rows.length) {
            const pageToken = decryptSecret(rows[0].page_token_encrypted);
            if (pageToken) {
                await axios.delete(`https://graph.facebook.com/v21.0/${pageId}/subscribed_apps`, {
                    params: { access_token: pageToken },
                    timeout: 10000
                }).catch(e => console.error('[meta-leads] unsubscribe failed:', e.response?.data?.error?.message || e.message));
            }
        }

        await pool.query(
            `UPDATE meta_page_registry SET status = 'revoked' WHERE page_id = ? AND tenant_slug <> ?`,
            [String(pageId), ADMIN_SLUG]
        );
        res.json({ success: true });
    } catch (err) {
        console.error('[meta-leads] unregister failed:', err.message);
        res.status(500).json({ error: 'Failed to unregister page' });
    }
});

module.exports = router;
