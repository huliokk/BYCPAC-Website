'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createServer } = require('./sandbox-server');

const key = '8e2c47c4-a188-4e70-958c-fb7dd9426528';
const purchase = { adults: 2, children: 3, donationCents: 525, idempotencyKey: key };

async function withServer(squareFetch, run) {
    const server = createServer({ locationId: 'location', accessToken: 'secret' }, squareFetch);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        await run(base);
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
}

function post(base, body, origin = base) {
    return fetch(`${base}/api/sandbox-payment-link`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify(body)
    });
}

test('creates a Square sandbox order with server-priced ticket and donation line items', async () => {
    let order;
    await withServer(async (url, options) => {
        assert.equal(url, 'https://connect.squareupsandbox.com/v2/online-checkout/payment-links');
        assert.equal(options.headers.Authorization, 'Bearer secret');
        order = JSON.parse(options.body);
        return new Response(JSON.stringify({
            payment_link: { id: 'link-123', url: 'https://sandbox.square.link/u/example', order_id: 'order-123' },
            related_resources: { orders: [{ id: 'order-123', location_id: 'location',
                reference_id: order.order.reference_id,
                total_money: { amount: order.order.line_items.reduce((sum, item) => sum + Number(item.quantity) * item.base_price_money.amount, 0), currency: 'USD' } }] }
        }));
    }, async base => {
        const response = await post(base, { ...purchase, amount: 1 });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).url, 'https://sandbox.square.link/u/example');
        assert.equal(order.idempotency_key, key);
        assert.equal(order.order.location_id, 'location');
        assert.deepEqual(order.checkout_options, { allow_tipping: false, ask_for_shipping_address: false, enable_coupon: false,
            accepted_payment_methods: { bank_account: false } });
        assert.deepEqual(order.order.line_items.map(item => [item.name, item.quantity, item.base_price_money]), [
            ['2027 Gala - Adult ticket', '2', { amount: 2500, currency: 'USD' }],
            ['2027 Gala - Child ticket', '3', { amount: 1500, currency: 'USD' }],
            ['Optional donation', '1', { amount: 525, currency: 'USD' }]
        ]);
        assert.equal(order.order.line_items.reduce((sum, item) => sum + Number(item.quantity) * item.base_price_money.amount, 0), 10025);
        await post(base, { ...purchase, adults: 0, children: 1, donationCents: 0 });
        assert.deepEqual(order.order.line_items.map(item => item.name), ['2027 Gala - Child ticket']);
    });
});

test('rejects invalid selections and unsafe checkout URLs', async () => {
    let calls = 0;
    await withServer(async () => {
        calls++;
        return new Response(JSON.stringify({ payment_link: { url: 'https://square.link/u/live' } }));
    }, async base => {
        for (const invalid of [
            { ...purchase, adults: 0, children: 0 }, { ...purchase, adults: 10, children: 1 },
            { ...purchase, adults: -1 }, { ...purchase, adults: 1.5 },
            { ...purchase, donationCents: 50001 }, { ...purchase, donationCents: -1 },
            { ...purchase, donationCents: '5' }, { ...purchase, idempotencyKey: 'bad' }
        ]) assert.equal((await post(base, invalid)).status, 400);
        assert.equal((await post(base, purchase, 'https://other.example')).status, 403);
        assert.equal(calls, 0);
        const response = await post(base, purchase);
        assert.equal(response.status, 502);
        assert.equal((await response.json()).rejected, false);
    });
});

test('shows total, validates input and retries uncertain creation with the same selection and key', async () => {
    const input = value => ({ value, disabled: false, addEventListener(event, handler) { this.change = handler; } });
    const adults = input('2');
    const children = input('3');
    const donation = input('5.25');
    const form = { addEventListener(event, handler) { this.submit = handler; }, reset() {
        adults.value = '2'; children.value = '3'; donation.value = '5.25';
    } };
    const button = {};
    const status = {};
    const error = {};
    const total = {};
    const elements = { hostedTicketForm: form, hostedPayButton: button, hostedStatus: status,
        hostedAdults: adults, hostedChildren: children, hostedDonation: donation, hostedError: error, hostedTotal: total };
    const requests = [];
    let redirected;
    const stored = new Map();
    const context = {
        document: { getElementById: id => elements[id] },
        window: { addEventListener() {}, location: { assign: url => { redirected = url; } } },
        crypto: { randomUUID: () => key }, URL, console, AbortSignal,
        sessionStorage: { getItem: name => stored.get(name) || null,
            setItem: (name, value) => stored.set(name, value), removeItem: name => stored.delete(name) },
        fetch: async (url, options) => {
            if (url === '/api/sandbox-hosted-config') return { ok: true, json: async () => ({
                ticketPricingVersion: 1, adultCents: 2500, childCents: 1500, maxTickets: 10, maxDonationCents: 50000, environment: 'sandbox'
            }) };
            requests.push(JSON.parse(options.body));
            if (requests.length === 1) return { ok: false, json: async () => ({ rejected: false }) };
            return { ok: true, json: async () => ({ url: 'https://sandbox.square.link/u/example',
                amountCents: 10025, orderId: 'order-123', environment: 'sandbox' }) };
        }
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('./ticket-checkout.js'), 'utf8'), context);
    vm.runInNewContext(fs.readFileSync(require.resolve('./sandbox-hosted.js'), 'utf8'), context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(total.textContent, '$100.25');
    donation.value = '5.255';
    donation.change();
    assert.equal(button.disabled, true);
    donation.value = '5.25';
    donation.change();
    await form.submit({ preventDefault() {} });
    assert.equal(adults.disabled, true);
    assert.match(status.textContent, /could not be confirmed/);
    await form.submit({ preventDefault() {} });
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(redirected, 'https://sandbox.square.link/u/example');
});
