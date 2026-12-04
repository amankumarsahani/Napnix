/**
 * Meta Lead Ads → Napnix admin CRM (master `leads` table).
 *
 * The central webhook routes tenant Pages to tenant CRMs; the Napnix Page is
 * registered in meta_page_registry with tenant_slug = ADMIN_SLUG and lands here.
 * Meta leads are NOT auto-enrolled into email campaigns (unlike LeadController.create).
 */

const ADMIN_SLUG = 'napnix-admin';
const PHONE_MAX = 20; // leads.phone is VARCHAR(20)
const CONTACT_FIELDS = ['full_name', 'first_name', 'last_name', 'email', 'phone_number', 'company_name'];

function buildAdminLead(fields = {}, lead = {}) {
    const name = fields.full_name
        || [fields.first_name, fields.last_name].filter(Boolean).join(' ')
        || null;
    const email = fields.email || null;
    const rawPhone = fields.phone_number || null;
    const phone = rawPhone && rawPhone.length <= PHONE_MAX ? rawPhone : null;
    const contactName = name || email || rawPhone;
    if (!contactName) return null;

    const answers = Object.entries(fields)
        .filter(([k]) => !CONTACT_FIELDS.includes(k))
        .map(([k, v]) => `${k}: ${v}`);
    if (rawPhone && !phone) answers.push(`phone_number: ${rawPhone}`);
    const meta = [
        `Meta lead ${lead.created_time || ''} (${lead.platform || 'unknown'})`,
        lead.campaign_name && `Campaign: ${lead.campaign_name}`,
        lead.ad_name && `Ad: ${lead.ad_name}`,
        lead.id && `Lead id: ${lead.id}`
    ].filter(Boolean);

    return { contactName, email, phone, company: fields.company_name || null, notes: [...meta, ...answers].join('\n') };
}

async function saveAdminMetaLead({ fields, lead }, deps = defaultDeps()) {
    const { pool, LeadModel, AssignmentService, workflowEngine } = deps;
    const data = buildAdminLead(fields, lead);
    if (!data) {
        console.warn('[meta-leads] admin lead skipped: no name, email or phone', lead && lead.id);
        return { action: 'skipped' };
    }

    // Meta re-delivering the same lead: already recorded, do nothing.
    if (lead && lead.id) {
        const [seen] = await pool.query(
            // whole id only: the id ends its line or the notes
            'SELECT id FROM leads WHERE notes LIKE ? OR notes LIKE ? LIMIT 1',
            [`%Lead id: ${lead.id}\n%`, `%Lead id: ${lead.id}`]
        );
        if (seen.length) return { action: 'skipped', id: seen[0].id };
    }

    // Same person again (new submission): add a note, don't duplicate.
    const [existing] = await pool.query(
        'SELECT id FROM leads WHERE (email IS NOT NULL AND email = ?) OR (phone IS NOT NULL AND phone = ?) LIMIT 1',
        [data.email, data.phone]
    );
    if (existing.length) {
        const id = existing[0].id;
        await pool.query(
            "UPDATE leads SET notes = CONCAT(COALESCE(notes, ''), '\\n\\n', ?) WHERE id = ?",
            [data.notes, id]
        );
        return { action: 'merged', id };
    }

    const assignedTo = await AssignmentService.getNextAssignee('lead');
    const id = await LeadModel.create({ ...data, leadSource: 'meta_lead_ads', status: 'new', assignedTo });
    const created = await LeadModel.findById(id);
    workflowEngine.trigger('lead_created', 'lead', id, { ...created, entity_type: 'lead' })
        .catch(err => console.error('[meta-leads] workflow trigger failed:', err.message));
    return { action: 'created', id };
}

function pickAdminPage(pages, pageId) {
    if (!pageId) return null;
    return (pages || []).find(p => String(p.id) === String(pageId)) || null;
}

function defaultDeps() {
    return {
        pool: require('../config/database').pool,
        LeadModel: require('../models/lead.model'),
        AssignmentService: require('./assignment.service'),
        workflowEngine: require('./workflowEngine')
    };
}

module.exports = { ADMIN_SLUG, buildAdminLead, saveAdminMetaLead, pickAdminPage };
