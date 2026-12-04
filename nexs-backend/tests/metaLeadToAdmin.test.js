const test = require('node:test');
const assert = require('node:assert/strict');
const { buildAdminLead, saveAdminMetaLead, pickAdminPage } = require('../services/metaLeadToAdmin');

const lead = {
    id: '123', created_time: '2026-12-04T10:00:00+0000',
    campaign_name: 'NapCRM B2B', ad_name: 'Reel 01', platform: 'ig'
};
const fields = {
    full_name: 'Test Lead', email: 'test@example.com', phone_number: '+910000000000', company_name: 'Acme Test',
    'when_are_you_looking?': 'immediately'
};

function fakeDeps({ existing = [], seenLeadgen = [], triggerFails = false } = {}) {
    const calls = { queries: [], created: [], triggered: [] };
    return {
        calls,
        deps: {
            pool: { query: async (sql, params) => { calls.queries.push({ sql, params }); if (sql.includes('notes LIKE')) return [seenLeadgen]; return sql.startsWith('SELECT') ? [existing] : [{}]; } },
            LeadModel: { create: async (d) => { calls.created.push(d); return 42; }, findById: async (id) => ({ id, ...calls.created[0] }) },
            AssignmentService: { getNextAssignee: async () => 7 },
            workflowEngine: { trigger: async (...a) => { calls.triggered.push(a); if (triggerFails) throw new Error('smtp down'); } }
        }
    };
}

test('buildAdminLead maps contact fields and puts the rest in notes', () => {
    const out = buildAdminLead(fields, lead);
    assert.equal(out.contactName, 'Test Lead');
    assert.equal(out.email, 'test@example.com');
    assert.equal(out.company, 'Acme Test');
    assert.equal(out.phone, '+910000000000');
    for (const s of ['immediately', 'NapCRM B2B', 'Reel 01', 'ig', '2026-12-04T10:00:00+0000', '123']) {
        assert.ok(out.notes.includes(s), `notes missing ${s}`);
    }
    assert.ok(!out.notes.includes('test@example.com'));
    assert.ok(!out.notes.includes('Acme Test'));
});

test('contact name falls back to email, then phone; none -> null', () => {
    assert.equal(buildAdminLead({ email: 'a@b.c' }, {}).contactName, 'a@b.c');
    assert.equal(buildAdminLead({ phone_number: '+91' }, {}).contactName, '+91');
    assert.equal(buildAdminLead({ city: 'Mohali' }, {}), null);
});

test('creates a new meta lead, triggers lead_created, no auto-enroll', async () => {
    const { calls, deps } = fakeDeps();
    const res = await saveAdminMetaLead({ fields, lead }, deps);
    assert.deepEqual(res, { action: 'created', id: 42 });
    assert.equal(calls.created[0].leadSource, 'meta_lead_ads');
    assert.equal(calls.created[0].status, 'new');
    assert.equal(calls.created[0].assignedTo, 7);
    assert.equal(calls.triggered.length, 1);
    assert.equal(calls.triggered[0][0], 'lead_created');
    assert.equal(calls.triggered[0][2], 42);
});

test('dedupes by email or phone: appends note, no new lead', async () => {
    const { calls, deps } = fakeDeps({ existing: [{ id: 9 }] });
    const res = await saveAdminMetaLead({ fields, lead }, deps);
    assert.deepEqual(res, { action: 'merged', id: 9 });
    assert.equal(calls.created.length, 0);
    assert.equal(calls.triggered.length, 0);
    const update = calls.queries.find(q => q.sql.startsWith('UPDATE leads'));
    assert.ok(update && update.params.includes(9));
});

test('skips a lead with no name, email or phone', async () => {
    const { calls, deps } = fakeDeps();
    assert.deepEqual(await saveAdminMetaLead({ fields: {}, lead }, deps), { action: 'skipped' });
    assert.equal(calls.created.length, 0);
});

test('trigger failure is swallowed, lead still created', async () => {
    const { deps } = fakeDeps({ triggerFails: true });
    assert.deepEqual(await saveAdminMetaLead({ fields, lead }, deps), { action: 'created', id: 42 });
});

test('pickAdminPage returns only the configured page', () => {
    const pages = [{ id: '1', name: 'DevBhoomi' }, { id: '2', name: 'Napnix' }];
    assert.deepEqual(pickAdminPage(pages, '2'), { id: '2', name: 'Napnix' });
    assert.equal(pickAdminPage(pages, '3'), null);
    assert.equal(pickAdminPage(pages, undefined), null);
});

test('same Meta lead id delivered again is skipped (even with name only)', async () => {
    const { calls, deps } = fakeDeps({ seenLeadgen: [{ id: 5 }] });
    const res = await saveAdminMetaLead({ fields: { full_name: 'Only Name' }, lead }, deps);
    assert.deepEqual(res, { action: 'skipped', id: 5 });
    assert.equal(calls.created.length, 0);
    assert.ok(!calls.queries.some(q => q.sql.startsWith('UPDATE')));
});

test('phone longer than the 20-char column goes to notes, not the phone column', () => {
    const long = '<test lead: dummy data for phone_number>';
    const out = buildAdminLead({ full_name: 'Test Lead', phone_number: long }, {});
    assert.equal(out.phone, null);
    assert.ok(out.notes.includes(long));
    assert.equal(buildAdminLead({ full_name: 'T', phone_number: '+919810042538' }, {}).phone, '+919810042538');
});
