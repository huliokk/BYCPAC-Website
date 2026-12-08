'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { registerWithCoupon } = require('./coupon-registration');
const { CouponStore, couponError } = require('./coupon-store');

const config = { environment: 'sandbox', accessToken: 'test-token', locationId: 'test-location' };
const input = { adults: 2, children: 3, donationCents: 0, couponCode: 'GalaFreeAdmission',
    registrantName: 'Test Registration', registrantEmail: 'test@example.com', idempotencyKey: randomUUID() };

function memoryStore() {
    const records = new Map();
    let remaining = 100;
    return {
        async reserve(campaign, key, fingerprint, tickets) {
            const previous = records.get(key);
            if (previous) {
                if (previous.fingerprint !== fingerprint) throw couponError('Selection changed.', 409);
                return previous.response;
            }
            if (tickets > remaining) throw couponError('Coupon limit reached.', 409);
            remaining -= tickets;
            records.set(key, { fingerprint, response: null });
            return null;
        },
        async save(campaign, key, response) { records.get(key).response = response; },
        remaining: () => remaining
    };
}

function zeroOrder(id, state = 'OPEN', amount = 0) {
    return { id, state, location_id: config.locationId, total_money: { amount, currency: 'USD' } };
}

test('coupon reservation release requires the exact canceled Square order and payment link', async () => {
    const calls = [];
    const client = {
        async query(sql, parameters) {
            calls.push({ sql, parameters });
            if (sql.startsWith('SELECT reserved')) return { rows: [{ reserved: 5 }] };
            if (sql.startsWith('SELECT tickets')) return { rows: [{ tickets: 2,
                response: { orderId: 'canceled-order', paymentLinkId: 'canceled-link' } }] };
            if (sql.startsWith('DELETE FROM')) return { rows: [{ tickets: 2 }] };
            if (sql.startsWith('UPDATE gala_coupon_capacity')) return { rowCount: 1, rows: [{ reserved: 3 }] };
            return { rowCount: 0, rows: [] };
        },
        release() {}
    };
    const store = Object.create(CouponStore.prototype);
    store.pool = { connect: async () => client };
    assert.equal(await store.release('campaign', input.idempotencyKey, 'canceled-order', 'canceled-link'), true);
    assert.ok(calls.some(call => call.sql.startsWith('DELETE FROM gala_coupon_reservations')));
    assert.ok(calls.some(call => call.sql.startsWith('UPDATE gala_coupon_capacity')));
    assert.ok(calls.some(call => call.sql === 'COMMIT'));

    calls.length = 0;
    await assert.rejects(store.release('campaign', input.idempotencyKey, 'canceled-order', 'other-link'),
        /does not match/);
    assert.ok(!calls.some(call => call.sql.startsWith('DELETE FROM gala_coupon_reservations')));
    assert.ok(calls.some(call => call.sql === 'ROLLBACK'));
});

test('free mixed admission creates and completes a zero-total Square order and replays confirmation without another order', async () => {
    const store = memoryStore();
    const requests = [];
    const square = async (url, options) => {
        const body = JSON.parse(options.body);
        requests.push({ url, body });
        return new Response(JSON.stringify({ order: zeroOrder('free-order', url.endsWith('/pay') ? 'COMPLETED' : 'OPEN') }));
    };
    const result = await registerWithCoupon(config, input, store, square);
    assert.deepEqual(result, { registered: true, orderId: 'free-order', amountCents: 0, environment: 'sandbox' });
    assert.equal(requests[0].url, 'https://connect.squareupsandbox.com/v2/orders');
    assert.deepEqual(requests[0].body.order.line_items.map(item => [item.quantity, item.base_price_money.amount]), [['2', 0], ['3', 0]]);
    assert.equal(requests[0].body.order.metadata.registrant_email, 'test@example.com');
    assert.match(requests[0].body.order.line_items[0].note, /Test Registration/);
    assert.deepEqual(requests[1].body.payment_ids, []);
    assert.notEqual(requests[0].body.idempotency_key, requests[1].body.idempotency_key);
    assert.equal(store.remaining(), 95);
    assert.deepEqual(await registerWithCoupon(config, input, store, square), result);
    assert.equal(requests.length, 2);
    await assert.rejects(registerWithCoupon(config, { ...input, adults: 3 }, store, square), /Selection changed/);
});

test('coupon checkout adds the convenience fee to the donation and preserves zero-priced tickets', async () => {
    const result = await registerWithCoupon(config, { ...input, donationCents: 1234 }, memoryStore(), async (url, options) => {
        assert.match(url, /payment-links$/);
        const body = JSON.parse(options.body);
        assert.deepEqual(body.order.line_items.map(item => [item.quantity, item.base_price_money.amount]), [['2', 0], ['3', 0], ['1', 1234], ['1', 62]]);
        assert.equal(body.checkout_options.allow_tipping, false);
        assert.equal(body.checkout_options.enable_coupon, false);
        assert.equal(body.checkout_options.accepted_payment_methods.bank_account, false);
        return new Response(JSON.stringify({
            payment_link: { id: 'donation-link', url: 'https://sandbox.square.link/u/donation', order_id: 'donation-order' },
            related_resources: { orders: [{ ...zeroOrder('donation-order', 'OPEN', 1296),
                reference_id: body.order.reference_id }] }
        }));
    });
    assert.equal(result.amountCents, 1296);
    assert.equal(result.registered, undefined);
});

test('invalid coupons and contacts never reserve tickets; uncertain Square completion retains the same reservation and keys', async () => {
    const store = memoryStore();
    for (const changed of [{ couponCode: 'wrong' }, { registrantName: '' }, { registrantEmail: 'invalid' }]) {
        await assert.rejects(registerWithCoupon(config, { ...input, ...changed }, store), error => error.rejected === true);
    }
    assert.equal(store.remaining(), 100);
    const keys = [];
    let fail = true;
    const square = async (url, options) => {
        keys.push(JSON.parse(options.body).idempotency_key);
        if (url.endsWith('/pay') && fail) throw new Error('Timed out');
        return new Response(JSON.stringify({ order: zeroOrder('free-order', url.endsWith('/pay') ? 'COMPLETED' : 'OPEN') }));
    };
    await assert.rejects(registerWithCoupon(config, input, store, square), error => error.rejected === false);
    assert.equal(store.remaining(), 95);
    fail = false;
    await registerWithCoupon(config, { ...input, idempotencyKey: input.idempotencyKey.toUpperCase() }, store, square);
    assert.deepEqual(keys.slice(0, 2), keys.slice(2));
    assert.equal(store.remaining(), 95);
});

test('does not confirm an incorrect Square total or incomplete free order', async () => {
    for (const incorrect of ['total', 'state']) {
        await assert.rejects(registerWithCoupon(config, input, memoryStore(), async url =>
            new Response(JSON.stringify({ order: zeroOrder('order', url.endsWith('/pay') ? 'OPEN' : 'OPEN', incorrect === 'total' ? 1 : 0) }))
        ));
    }
});
