const test = require('node:test');
const assert = require('node:assert/strict');
const { buildEnvelopes, forwardPayload } = require('../services/whatsappHub');

function change(phoneNumberId, value) {
    return { field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, ...value } };
}

const textMsg = { from: '919800000001', id: 'wamid.T1', timestamp: '1766000000', type: 'text', text: { body: 'hi' } };
const imageMsg = { from: '919800000001', id: 'wamid.I1', timestamp: '1766000001', type: 'image', image: { id: 'MEDIA1', mime_type: 'image/jpeg' } };
const buttonMsg = { from: '919800000001', id: 'wamid.B1', timestamp: '1766000002', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'yes', title: 'Yes' } } };
const readStatus = { id: 'wamid.OUT1', status: 'read', timestamp: '1766000003', recipient_id: '919800000001' };
const failedStatus = { id: 'wamid.OUT2', status: 'failed', timestamp: '1766000004', recipient_id: '919800000002', errors: [{ code: 131047, title: 'Re-engagement message' }] };

const payload = {
    object: 'whatsapp_business_account',
    entry: [
        { id: 'WABA_A', changes: [change('PN_A', { contacts: [{ wa_id: '919800000001', profile: { name: 'Ravi' } }], messages: [textMsg, imageMsg, buttonMsg] })] },
        { id: 'WABA_A', changes: [change('PN_A', { statuses: [readStatus, failedStatus] })] },
        { id: 'WABA_B', changes: [change('PN_B', { statuses: [readStatus] })] },
        { id: 'WABA_C', changes: [{ field: 'account_update', value: { event: 'VERIFIED' } }] }
    ]
};

test('one envelope per change that carries messages or statuses; other changes skipped', () => {
    const envs = buildEnvelopes(payload);
    assert.equal(envs.length, 3);
    assert.deepEqual(envs.map((e) => e.phoneNumberId), ['PN_A', 'PN_A', 'PN_B']);
});

test('messages keep text, contact name, media type and interactive title', () => {
    const [first] = buildEnvelopes(payload);
    assert.equal(first.body.metaPhoneId, 'PN_A');
    assert.deepEqual(first.body.messages.map((m) => [m.messageId, m.text, m.mediaType, m.fromName]), [
        ['wamid.T1', 'hi', 'text', 'Ravi'],
        ['wamid.I1', '', 'image', 'Ravi'],
        ['wamid.B1', 'Yes', 'interactive', 'Ravi']
    ]);
    assert.equal(first.body.messages[0].timestamp, 1766000000);
});

test('statuses are forwarded even when the change has no messages', () => {
    const second = buildEnvelopes(payload)[1];
    assert.deepEqual(second.body.messages, []);
    assert.deepEqual(second.body.statuses.map((s) => [s.messageId, s.status, s.recipient]), [
        ['wamid.OUT1', 'read', '919800000001'],
        ['wamid.OUT2', 'failed', '919800000002']
    ]);
    assert.equal(second.body.statuses[1].errors[0].code, 131047);
});

test('raw holds only the one change for that number, so media ids reach the tenant and no other tenant data leaks', () => {
    const envs = buildEnvelopes(payload);
    const raw = envs[0].body.raw;
    assert.equal(raw.entry.length, 1);
    assert.equal(raw.entry[0].changes.length, 1);
    assert.equal(raw.entry[0].changes[0].value.messages[1].image.id, 'MEDIA1');
    assert.ok(!JSON.stringify(envs[2].body.raw).includes('PN_A'));
});

test('malformed payloads yield nothing', () => {
    assert.deepEqual(buildEnvelopes(null), []);
    assert.deepEqual(buildEnvelopes({ entry: [{ changes: [{ value: { messages: [textMsg] } }] }] }), []);
});

function fakeDeps({ registry = { PN_A: 'https://a.test', PN_B: 'https://b.test' }, failures = {} } = {}) {
    const posts = [];
    const attemptsByUrl = {};
    return {
        posts,
        deps: {
            lookupTenant: async (id) => registry[id] || null,
            post: async (url, body) => {
                attemptsByUrl[url] = (attemptsByUrl[url] || 0) + 1;
                posts.push({ url, body });
                if (attemptsByUrl[url] <= (failures[url] || 0)) throw new Error('ECONNREFUSED');
            },
            sleep: async () => {},
            log: { warn: () => {}, error: () => {} }
        }
    };
}

test('forwards each envelope to the owning tenant incoming endpoint', async () => {
    const { posts, deps } = fakeDeps();
    const result = await forwardPayload(payload, deps);
    assert.deepEqual(posts.map((p) => p.url), [
        'https://a.test/api/whatsapp/incoming',
        'https://a.test/api/whatsapp/incoming',
        'https://b.test/api/whatsapp/incoming'
    ]);
    assert.deepEqual(result, { delivered: 3, unrouted: 0, failed: 0 });
});

test('retries a tenant that is briefly down, then succeeds', async () => {
    const { posts, deps } = fakeDeps({ failures: { 'https://b.test/api/whatsapp/incoming': 2 } });
    const result = await forwardPayload(payload, deps);
    assert.equal(posts.filter((p) => p.url.startsWith('https://b.test')).length, 3);
    assert.deepEqual(result, { delivered: 3, unrouted: 0, failed: 0 });
});

test('gives up after the last attempt and reports the failure', async () => {
    const { posts, deps } = fakeDeps({ failures: { 'https://b.test/api/whatsapp/incoming': 99 } });
    const result = await forwardPayload(payload, deps);
    assert.equal(posts.filter((p) => p.url.startsWith('https://b.test')).length, 4);
    assert.deepEqual(result, { delivered: 2, unrouted: 0, failed: 1 });
});

test('unregistered number is counted, not posted', async () => {
    const { posts, deps } = fakeDeps({ registry: { PN_A: 'https://a.test' } });
    const result = await forwardPayload(payload, deps);
    assert.ok(posts.every((p) => p.url.startsWith('https://a.test')));
    assert.deepEqual(result, { delivered: 2, unrouted: 1, failed: 0 });
});

test('a 4xx from the tenant is not retried', async () => {
    const { posts, deps } = fakeDeps();
    deps.post = async (url, body) => {
        posts.push({ url, body });
        if (url.startsWith('https://b.test')) throw Object.assign(new Error('forbidden'), { response: { status: 403 } });
    };
    const result = await forwardPayload(payload, deps);
    assert.equal(posts.filter((p) => p.url.startsWith('https://b.test')).length, 1);
    assert.deepEqual(result, { delivered: 2, unrouted: 0, failed: 1 });
});

test('a registry lookup error fails only that envelope', async () => {
    const { deps } = fakeDeps();
    const lookup = deps.lookupTenant;
    deps.lookupTenant = async (id) => { if (id === 'PN_B') throw new Error('db down'); return lookup(id); };
    const result = await forwardPayload(payload, deps);
    assert.deepEqual(result, { delivered: 2, unrouted: 0, failed: 1 });
});
