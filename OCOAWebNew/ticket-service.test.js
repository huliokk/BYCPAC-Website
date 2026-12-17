'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { PNG } = require('pngjs');
const jsQR = require('jsqr');
const fs = require('node:fs');
const vm = require('node:vm');
const { TicketService, validSignature, staffCookie, isStaff } = require('./ticket-service');
const { createStoredGmailSender } = require('./gmail-oauth');
const { createServer, loadConfig } = require('./checkout-server');
const { couponError } = require('./coupon-store');

const key = '8e2c47c4-a188-4e70-958c-fb7dd9426528';
const token = 'a'.repeat(48);
const config = { environment: 'sandbox', locationId: 'location', accessToken: 'test-square-token',
    publicOrigin: 'https://tickets.example', webhookKey: 'test-webhook-key',
    staffPassword: 'test-staff-password-only', resendKey: 'test-resend-key', emailFrom: 'tickets@example.com' };
const input = { adults: 2, children: 1, donationCents: 1234, idempotencyKey: key,
    registrantName: 'QR Test', registrantEmail: 'qr@example.com' };
const json = body => new Response(JSON.stringify(body));
const payment = () => ({ id: 'payment-1', order_id: 'order-1', location_id: 'location', status: 'COMPLETED',
    amount_money: { amount: 8034, currency: 'USD' }, total_money: { amount: 8034, currency: 'USD' } });
const order = () => ({ id: 'order-1', location_id: 'location', state: 'COMPLETED', reference_id: key,
    total_money: { amount: 8034, currency: 'USD' }, metadata: { ticket_registration_id: 'registration-1' } });
const event = (type, id) => ({ type, data: { type: type.split('.')[0], id, object: {} } });

test('new Early Bird checkout validates email, fee and deadline while preserving accepted checkout amounts', async t => {
    t.mock.method(Date, 'now', () => Date.parse('2026-12-31T23:59:00Z'));
    const { store, registration } = fixture();
    let existing = false;
    let calls = 0;
    const begin = store.begin;
    store.byCheckoutKey = async () => existing ? registration : null;
    store.begin = async (value, expected) => {
        const row = await begin(value, expected);
        row.pricing_version = value.pricingVersion;
        existing = true;
        return row;
    };
    const service = new TicketService(config, store, null, async (url, options) => {
        calls++;
        const body = JSON.parse(options.body);
        assert.deepEqual(body.order.line_items.map(item => [item.name, item.base_price_money.amount]), [
            ['2027 Gala - Adult ticket', 2000], ['2027 Gala - Child ticket', 1500],
            ['Optional donation', 1234], ['Convenience fee (5%)', 337]
        ]);
        return json({ payment_link: { id: 'link-1', order_id: 'order-1', url: 'https://sandbox.square.link/u/test' },
            related_resources: { orders: [{ ...order(), total_money: { amount: 7071, currency: 'USD' } }] } });
    });
    const selected = { ...input, pricingVersion: 2, couponCode: 'Early Bird', confirmRegistrantEmail: 'qr@example.com' };
    await assert.rejects(service.checkout({ ...selected, pricingVersion: undefined }), /pricing has changed/);
    await assert.rejects(service.checkout({ ...selected, confirmRegistrantEmail: 'wrong@example.com' }), /do not match/);
    assert.equal(existing, false);
    const result = await service.checkout(selected);
    assert.equal(result.amountCents, 7071);
    assert.equal(calls, 1);
    Date.now.mock.mockImplementation(() => Date.parse('2027-01-15T05:00:00Z'));
    assert.deepEqual(await service.checkout(selected), result);
    assert.equal(calls, 1);
    existing = false;
    await assert.rejects(service.checkout(selected), /expired/);
    assert.equal(calls, 1);
});

function fixture() {
    const registration = { id: 'registration-1', checkout_key: key, booking_token: token, ...input,
        registrant_name: input.registrantName, registrant_email: input.registrantEmail,
        expected_cents: 8034, state: 'pending', order_id: null, payment_link_id: null, checkout_url: null, email_state: 'none',
        email_key: key };
    const confirmations = [];
    const tickets = [1, 2, 3].map((ordinal, index) => ({ ordinal, kind: ordinal <= 2 ? 'adult' : 'child',
        token: String(index + 1).repeat(48) }));
    const store = {
        begin: async (normalized, expected) => {
            assert.equal(normalized.idempotencyKey, key);
            Object.assign(registration, { expected_cents: expected, registrant_name: normalized.registrantName,
                registrant_email: normalized.registrantEmail });
            return registration;
        },
        byId: async () => registration,
        byOrder: async id => id === registration.order_id ? registration : null,
        byCheckoutKey: async id => id === key ? registration : null,
        attachOrder: async (id, result) => {
            assert.equal(id, registration.id);
            if (registration.order_id && registration.order_id !== result.orderId) throw new Error('Order changed.');
            registration.order_id = result.orderId;
            if (result.paymentLinkId) registration.payment_link_id = result.paymentLinkId;
            if (result.url) registration.checkout_url = result.url;
        },
        confirm: async (id, state, paymentId) => {
            if (['refund_review', 'cancelled'].includes(registration.state)) return;
            confirmations.push([id, state, paymentId]);
            registration.state = state;
            registration.email_state = 'pending';
        },
        paymentStatus: async (id, status) => { registration.payment_status = status; },
        block: async (id, state) => { registration.state = state; },
        tickets: async () => tickets,
        claimEmail: async (id, payload, provider = 'resend') => {
            if (registration.email_lease) return null;
            registration.email_payload ||= payload;
            registration.email_provider ||= provider;
            registration.email_lease = 'lease-test';
            registration.email_state = 'sending';
            return { email_payload: registration.email_payload, email_key: registration.email_key,
                email_provider: registration.email_provider, lease_token: 'lease-test' };
        },
        finishEmail: async (id, providerId, errorCode, lease, review = false) => {
            assert.equal(lease, registration.email_lease);
            registration.email_state = review ? 'review' : errorCode ? 'failed' : 'accepted';
            registration.email_id = providerId;
        }
    };
    return { store, registration, confirmations, tickets };
}

function decoded(png) {
    const image = PNG.sync.read(png);
    assert.equal(image.width, 320);
    assert.equal(image.height, 320);
    const qr = jsQR(new Uint8ClampedArray(image.data), image.width, image.height);
    assert.ok(qr, 'The generated PNG must be independently readable as a QR code.');
    return qr.data;
}

test('checkout persists contact and redirect, but creating a paid link never confirms tickets', async () => {
    const { store, registration, confirmations } = fixture();
    let calls = 0;
    const service = new TicketService(config, store, null, async (url, options) => {
        calls++;
        const body = JSON.parse(options.body);
        assert.equal(body.order.reference_id, key);
        assert.equal(body.order.metadata.registrant_name, 'QR Test');
        assert.equal(body.order.metadata.ticket_registration_id, registration.id);
        assert.equal(body.checkout_options.redirect_url, `${config.publicOrigin}/tickets/${token}`);
        assert.deepEqual(body.order.line_items.map(item => [item.quantity, item.base_price_money.amount]),
            [['2', 2600], ['1', 1600], ['1', 1234]]);
        return json({ payment_link: { id: 'link-1', order_id: 'order-1', url: 'https://sandbox.square.link/u/test' },
            related_resources: { orders: [order()] } });
    });
    await assert.rejects(service.checkout({ ...input, registrantEmail: '' }), /valid email/);
    assert.equal(calls, 0);
    const result = await service.checkout({ ...input, idempotencyKey: key.toUpperCase(), registrantName: ' QR Test ' });
    assert.equal(result.ticketStatus, 'pending');
    assert.equal(result.registrationPath, `/tickets/${token}`);
    assert.equal(typeof result.cancelToken, 'string');
    assert.equal(registration.registrant_name, 'QR Test');
    assert.equal(confirmations.length, 0);
    assert.deepEqual(await service.checkout(input), result);
    assert.equal(calls, 1);
});

test('a verified zero-total coupon order confirms free tickets and retry reuses its registration', async () => {
    const { store, registration, confirmations } = fixture();
    let saved;
    const couponStore = { reserve: async () => saved || null, save: async (campaign, id, result) => { saved = result; } };
    let calls = 0;
    const service = new TicketService(config, store, couponStore, async (url, options) => {
        calls++;
        const body = JSON.parse(options.body);
        if (url.endsWith('/pay')) assert.deepEqual(body.payment_ids, []);
        else assert.deepEqual(body.order.line_items.map(item => item.base_price_money.amount), [0, 0]);
        return json({ order: { ...order(), total_money: { amount: 0, currency: 'USD' } } });
    });
    const free = { ...input, donationCents: 0, couponCode: 'GalaFreeAdmission' };
    const result = await service.checkout(free);
    assert.equal(result.registered, true);
    assert.equal(result.ticketStatus, 'free');
    assert.equal(result.amountCents, 0);
    assert.equal(registration.email_state, 'pending');
    assert.equal(confirmations.length, 1);
    assert.deepEqual(await service.checkout(free), result);
    assert.equal(calls, 2);
});

test('individual codes create free orders or charge only the donation and fee', async () => {
    for (const donation of [0, 1234]) {
        const { store, confirmations } = fixture();
        store.byCheckoutKey = async () => null;
        const begin = store.begin;
        store.begin = async (value, expected) => {
            const row = await begin(value, expected);
            row.pricing_version = value.pricingVersion;
            return row;
        };
        let calls = 0;
        const service = new TicketService(config, store, null, async (url, options) => {
            calls++;
            const body = JSON.parse(options.body);
            if (url.endsWith('/pay')) {
                assert.deepEqual(body.payment_ids, []);
                return json({ order: { ...order(), total_money: { amount: 0, currency: 'USD' } } });
            }
            assert.deepEqual(body.order.line_items.map(item => item.base_price_money.amount),
                donation ? [0, 0, 1234, 62] : [0, 0]);
            assert.ok(!JSON.stringify(body).includes('OCOA-ABCDEF0123456789ABCDEF01'));
            if (!donation) return json({ order: { ...order(), total_money: { amount: 0, currency: 'USD' } } });
            return json({ payment_link: { id: 'link-1', order_id: 'order-1', url: 'https://sandbox.square.link/u/test' },
                related_resources: { orders: [{ ...order(), total_money: { amount: 1296, currency: 'USD' } }] } });
        });
        const result = await service.checkout({ ...input, donationCents: donation, pricingVersion: 2,
            confirmRegistrantEmail: input.registrantEmail, couponCode: 'OCOA-ABCDEF0123456789ABCDEF01' });
        assert.equal(result.amountCents, donation ? 1296 : 0);
        assert.equal(result.ticketStatus, donation ? 'pending' : 'free');
        assert.equal(confirmations.length, donation ? 0 : 1);
        assert.equal(calls, donation ? 1 : 2);
    }
});

test('payment events re-fetch Square data and issue only for an exact completed payment and matching order', async () => {
    for (const mutate of [
        p => { p.status = 'PENDING'; }, p => { p.status = 'FAILED'; },
        p => { p.location_id = 'other'; }, p => { p.amount_money.amount--; },
        p => { p.amount_money.currency = 'CAD'; }, p => { p.total_money.amount++; },
        p => { p.tip_money = { amount: 1, currency: 'USD' }; }
    ]) {
        const { store, registration, confirmations } = fixture();
        registration.order_id = 'order-1';
        const p = payment();
        mutate(p);
        const service = new TicketService(config, store, null, async () => json({ payment: p }));
        if (['PENDING', 'FAILED'].includes(p.status)) await service.event(event('payment.updated', p.id));
        else await assert.rejects(service.event(event('payment.updated', p.id)));
        assert.equal(confirmations.length, 0);
        assert.equal(registration.state, 'pending');
    }
    for (const mutate of [
        o => { o.state = 'DRAFT'; }, o => { o.state = 'CANCELED'; }, o => { delete o.state; },
        o => { o.reference_id = 'other'; }, o => { delete o.metadata; },
        o => { o.metadata.ticket_registration_id = 'other'; }
    ]) {
        const { store, registration, confirmations } = fixture();
        registration.order_id = 'order-1';
        const o = order();
        mutate(o);
        const service = new TicketService(config, store, null, async url =>
            json(url.includes('/payments/') ? { payment: payment() } : { order: o }));
        await assert.rejects(service.verifyPayment('payment-1'));
        assert.equal(confirmations.length, 0);
    }
    const { store, registration, confirmations } = fixture();
    const service = new TicketService(config, store, null, async (url, options) => {
        assert.equal(options.headers.Authorization, 'Bearer test-square-token');
        return json(url.includes('/payments/') ? { payment: payment() } : { order: order() });
    });
    // A payment notification can arrive before the checkout request saves its Square order ID.
    await service.event(event('payment.created', 'payment-1'));
    assert.equal(registration.order_id, 'order-1');
    assert.deepEqual(confirmations, [[registration.id, 'paid', 'payment-1']]);
});

test('a completed payment issues tickets while digital fulfillment keeps its payment-link order OPEN', async () => {
    const { store, registration, confirmations } = fixture();
    registration.order_id = 'order-1';
    const p = payment();
    const o = { ...order(), state: 'OPEN', fulfillments: [{ type: 'DIGITAL', state: 'PROPOSED' }] };
    const service = new TicketService(config, store, null, async url =>
        json(url.includes('/payments/') ? { payment: p } : { order: o }));
    p.status = 'APPROVED';
    await service.event(event('payment.updated', p.id));
    assert.equal(confirmations.length, 0);
    assert.equal(registration.email_state, 'none');
    p.status = 'COMPLETED';
    await service.event(event('payment.updated', p.id));
    assert.deepEqual(confirmations, [[registration.id, 'paid', p.id]]);
    assert.equal(registration.state, 'paid');
    assert.equal(registration.email_state, 'pending');
});

test('completed zero-dollar payment notifications preserve the complimentary confirmation identity', async () => {
    for (const state of ['pending', 'free']) {
        const { store, registration, confirmations } = fixture();
        Object.assign(registration, { order_id: 'order-1', expected_cents: 0, state });
        const p = { ...payment(), amount_money: { amount: 0, currency: 'USD' },
            total_money: { amount: 0, currency: 'USD' } };
        const o = { ...order(), total_money: { amount: 0, currency: 'USD' } };
        const service = new TicketService(config, store, null, async url =>
            json(url.includes('/payments/') ? { payment: p } : { order: o }));
        await service.event(event('payment.updated', p.id));
        assert.deepEqual(confirmations, [[registration.id, 'free', undefined]]);
        assert.equal(registration.state, 'free');
    }
});

test('staff Square status reads authoritative refunds without mutating or exposing booking identities', async () => {
    const { store, registration, confirmations } = fixture();
    Object.assign(registration, { order_id: 'order-1', payment_id: 'payment-1', state: 'paid', email_state: 'accepted' });
    store.booking = async value => value === token ? { id: registration.id } : null;
    const p = { ...payment(), refunded_money: { amount: 100, currency: 'USD' }, refund_ids: ['refund-1'] };
    const refund = { id: 'refund-1', payment_id: p.id, status: 'COMPLETED',
        amount_money: { amount: 100, currency: 'USD' } };
    let requests = 0;
    const service = new TicketService(config, store, null, async (url, options) => {
        requests++;
        assert.equal(options.method, undefined);
        return json(url.includes('/refunds/') ? { refund } : url.includes('/payments/') ? { payment: p } : { order: order() });
    });
    const before = JSON.stringify(registration);
    assert.deepEqual(await service.squareStatus(token), {
        registrationState: 'paid', paymentStatus: 'COMPLETED', paymentCents: 8034, refundedCents: 100,
        paymentMatchesRegistration: true, orderMatchesRegistration: true,
        refunds: [{ status: 'COMPLETED', amountCents: 100 }]
    });
    assert.equal(requests, 3);
    assert.equal(JSON.stringify(registration), before);
    assert.equal(confirmations.length, 0);
    p.location_id = 'other';
    refund.status = 'PENDING';
    const mismatch = await service.squareStatus(token);
    assert.equal(mismatch.paymentMatchesRegistration, false);
    assert.equal(mismatch.refunds[0].status, 'PENDING');
    assert.equal(JSON.stringify(registration), before);
    refund.amount_money.amount = 0;
    await assert.rejects(service.squareStatus(token), /Invalid Square refund/);
});

test('staff Square status rejects unknown bookings and missing payment identities before contacting Square', async () => {
    const { store, registration } = fixture();
    store.booking = async value => value === token ? { id: registration.id } : null;
    const service = new TicketService(config, store, null, async () => assert.fail('Must not query Square.'));
    await assert.rejects(service.squareStatus('b'.repeat(48)), { status: 404 });
    await assert.rejects(service.squareStatus(token), { status: 409 });
});

test('completed partial refunds and out-of-order payment events cannot restore admission', async () => {
    const { store, registration, confirmations } = fixture();
    registration.order_id = 'order-1';
    const refund = { id: 'refund-1', payment_id: 'payment-1', status: 'COMPLETED',
        amount_money: { amount: 1, currency: 'USD' } };
    const service = new TicketService(config, store, null, async url => json(url.includes('/refunds/')
        ? { refund } : url.includes('/payments/') ? { payment: payment() } : { order: order() }));
    await service.event(event('refund.updated', refund.id));
    assert.equal(registration.state, 'refund_review');
    await service.event(event('payment.updated', 'payment-1'));
    assert.equal(registration.state, 'refund_review');
    assert.equal(confirmations.length, 0);
    registration.state = 'pending';
    refund.status = 'PENDING';
    await service.event(event('refund.created', refund.id));
    assert.equal(registration.state, 'pending');
    const refundedPayment = { ...payment(), refunded_money: { amount: 1, currency: 'USD' } };
    service.squareFetch = async () => json({ payment: refundedPayment });
    await service.verifyPayment('payment-1');
    assert.equal(registration.state, 'refund_review');
});

test('unknown orders never issue tickets, and cancelled orders block matching registrations', async () => {
    const { store, registration, confirmations } = fixture();
    const service = new TicketService(config, store, null, async url => json(url.includes('/payments/')
        ? { payment: payment() } : { order: { ...order(), reference_id: 'unrelated' } }));
    await service.event(event('payment.updated', 'payment-1'));
    assert.equal(confirmations.length, 0);
    assert.equal(registration.order_id, null);
    service.squareFetch = async () => json({ order: { ...order(), metadata: {} } });
    await assert.rejects(service.registrationForOrder('order-1'), /new ticket registration/);
    assert.equal(registration.order_id, null);
    service.squareFetch = async () => json({ order: { ...order(), state: 'CANCELED' } });
    await service.event(event('order.updated', 'order-1'));
    assert.equal(registration.state, 'cancelled');
    await assert.rejects(service.event({ type: 'payment.updated', data: { id: '../bad' } }), /Invalid webhook/);
});

test('QR PNGs independently decode to the precise per-ticket URL', async () => {
    const service = new TicketService(config, {}, null);
    for (const kind of ['adult', 'child']) {
        for (const sample of [token, '0123456789abcdef'.repeat(3), 'fedcba9876543210'.repeat(3)]) {
            const png = await service.qr(sample, kind);
            assert.equal(decoded(png), `${config.publicOrigin}/ticket/${sample}`);
            const image = PNG.sync.read(png);
            let bluePixels = 0;
            for (let y = 140; y < 180; y++) {
                for (let x = 110; x < 210; x++) {
                    const index = (y * image.width + x) * 4;
                    if (image.data[index] === 0 && image.data[index + 1] === 70 && image.data[index + 2] === 180) bluePixels++;
                }
            }
            assert.ok(bluePixels > 0, 'Ticket kind must be blue in the QR center.');
        }
    }
    assert.notDeepEqual(await service.qr(token, 'adult'), await service.qr(token, 'child'));
    assert.throws(() => service.qr('../bad', 'adult'), /Invalid ticket/);
    assert.throws(() => service.qr(token, 'other'), /Invalid ticket kind/);
});

test('production ticket emails use live URLs and omit sandbox-only admission warnings', async () => {
    const { store, registration, tickets } = fixture();
    const production = { ...config, environment: 'production', publicOrigin: 'https://live-tickets.example' };
    const service = new TicketService(production, store, null);
    const payload = await service.emailPayload(registration);
    assert.equal(payload.subject, '2027 Gala ticket QR codes');
    assert.ok(payload.text.startsWith(`Hello ${registration.registrant_name},\n\nThank you for purchasing tickets to our event! We look forward to seeing you there!\n`));
    assert.deepEqual(payload.bcc, ['ocoatickets@gmail.com', 'ocoa45069@gmail.com']);
    assert.ok(!/sandbox|do not grant real admission/i.test(payload.text));
    assert.ok(payload.text.includes(`${production.publicOrigin}/tickets/${registration.booking_token}`));
    assert.equal(payload.attachments.length, registration.adults + registration.children);
    for (let index = 0; index < tickets.length; index++) {
        const attachment = Buffer.from(payload.attachments[index].content, 'base64');
        assert.deepEqual(attachment, await service.qr(tickets[index].token, tickets[index].kind));
        assert.equal(decoded(attachment),
            `${production.publicOrigin}/ticket/${tickets[index].token}`);
    }
});

test('ticket emails thank donors only when the registration includes a donation', async () => {
    const { store, registration } = fixture();
    const service = new TicketService(config, store, null);
    const gratitude = 'Thank you for your generous donation! Your support means a great deal to us and helps make our event possible.';
    registration.donation_cents = 1;
    const donorEmail = await service.emailPayload(registration);
    assert.ok(donorEmail.text.includes(`We look forward to seeing you there!\n${gratitude}\n`));
    registration.donation_cents = 0;
    const nonDonorEmail = await service.emailPayload(registration);
    assert.ok(!nonDonorEmail.text.includes(gratitude));
});

test('ticket email preserves payload and provider idempotency across failures and stops after acceptance', async () => {
    const { store, registration, tickets } = fixture();
    Object.assign(registration, { state: 'free', order_id: 'order-1', email_state: 'pending' });
    const requests = [];
    const service = new TicketService(config, store, null, undefined, async (url, options) => {
        assert.equal(url, 'https://api.resend.com/emails');
        requests.push(options);
        return requests.length === 1 ? new Response('{}', { status: 503 }) : json({ id: 'email-accepted' });
    });
    await service.deliverEmail(registration.id);
    assert.equal(registration.email_state, 'failed');
    registration.email_lease = null;
    service.config = { ...config, emailFrom: 'changed@example.com' };
    await service.deliverEmail(registration.id);
    await service.deliverEmail(registration.id);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key']);
    assert.equal(requests[0].body, requests[1].body);
    assert.equal(registration.email_state, 'accepted');
    const payload = JSON.parse(requests[0].body);
    assert.equal(payload.subject, 'SANDBOX TEST - 2027 Gala ticket QR codes');
    assert.ok(payload.text.startsWith(`Hello ${registration.registrant_name},\n\nThank you for purchasing tickets to our event! We look forward to seeing you there!\n`));
    assert.ok(payload.text.includes('SANDBOX TEST ONLY. These tickets do not grant real admission.'));
    assert.deepEqual(payload.to, [input.registrantEmail]);
    assert.deepEqual(payload.bcc, ['ocoatickets@gmail.com', 'ocoa45069@gmail.com']);
    assert.equal(payload.attachments.length, 3);
    for (let index = 0; index < tickets.length; index++) {
        assert.equal(decoded(Buffer.from(payload.attachments[index].content, 'base64')),
            `${config.publicOrigin}/ticket/${tickets[index].token}`);
    }
});

test('email correction requires a private booking token, valid recipient and explicit provider-log review', async () => {
    const calls = [];
    const service = new TicketService(config, {
        correctRejectedEmail: async (...args) => { calls.push(args); return { emailState: 'pending' }; }
    }, null);
    for (const body of [null, {}, { email: 'corrected@example.com' },
        { email: 'corrected@example.com', previousAttemptsRejected: 'true' },
        { email: 'bad', previousAttemptsRejected: true },
        { email: 'a<b>@example.com', previousAttemptsRejected: true },
        { email: 'a\u0000b@example.com', previousAttemptsRejected: true }]) {
        await assert.rejects(service.correctRejectedEmail(token, body), /valid recipient/);
    }
    const body = { email: ' corrected@example.com ', previousAttemptsRejected: true };
    await assert.rejects(service.correctRejectedEmail('../invalid', body), /valid recipient/);
    assert.equal(calls.length, 0);
    assert.deepEqual(await service.correctRejectedEmail(token, body), { emailState: 'pending' });
    assert.deepEqual(calls, [[token, 'corrected@example.com', config.emailFrom, 'resend',
        ['ocoatickets@gmail.com', 'ocoa45069@gmail.com']]]);
});

test('Gmail sends existing QR attachments, preserves provider ownership and stops after ambiguous delivery', async () => {
    for (const uncertain of [false, true]) {
        const { store, registration, tickets } = fixture();
        Object.assign(registration, { state: 'paid', order_id: 'order-1', email_state: 'pending' });
        let sends = 0;
        const service = new TicketService({ ...config, emailProvider: 'gmail' }, store, null, undefined,
            async () => { throw new Error('Gmail must not use Resend.'); }, {
                sendMail: async (payload, key) => {
                    sends++;
                    assert.equal(key, registration.email_key);
                    assert.deepEqual(payload.to, [input.registrantEmail]);
                    assert.deepEqual(payload.bcc, ['ocoatickets@gmail.com', 'ocoa45069@gmail.com']);
                    assert.equal(payload.attachments.length, tickets.length);
                    for (let index = 0; index < tickets.length; index++) {
                        assert.equal(decoded(Buffer.from(payload.attachments[index].content, 'base64')),
                            `${config.publicOrigin}/ticket/${tickets[index].token}`);
                    }
                    if (uncertain) {
                        const error = new Error('Unconfirmed Gmail delivery.');
                        error.code = 'GMAIL_DELIVERY_UNCERTAIN';
                        error.deliveryUncertain = true;
                        throw error;
                    }
                    return 'gmail-ticket-accepted';
                }
            });
        await service.deliverEmail(registration.id);
        await service.deliverEmail(registration.id);
        assert.equal(registration.email_provider, 'gmail');
        assert.equal(registration.email_state, uncertain ? 'review' : 'accepted');
        assert.equal(sends, 1);
    }
    const { store, registration } = fixture();
    Object.assign(registration, { state: 'free', order_id: 'order-1', email_state: 'failed',
        email_provider: 'resend', email_payload: { from: config.emailFrom, to: [input.registrantEmail] } });
    let resendCalls = 0;
    const service = new TicketService({ ...config, emailProvider: 'gmail' }, store, null, undefined,
        async () => { resendCalls++; return json({ id: 'legacy-resend' }); },
        { sendMail: async () => { throw new Error('Never migrate an attempted Resend delivery automatically.'); } });
    await service.deliverEmail(registration.id);
    assert.equal(resendCalls, 1);
    assert.equal(registration.email_provider, 'resend');
});

test('the Gmail API MIME message contains every independently readable ticket QR', async () => {
    const { store, registration, tickets } = fixture();
    Object.assign(registration, { state: 'free', order_id: 'order-1', email_state: 'pending' });
    let mime;
    const gmailSender = createStoredGmailSender({ ...config, gmailAddress: config.emailFrom, gmailRefreshToken: 'test-refresh' }, {
        makeClient: () => ({ setCredentials: () => {}, getAccessToken: async () => ({ token: 'test-access' }) }),
        fetch: async (url, options) => {
            if (url.includes('userinfo')) return json({ email: config.emailFrom, email_verified: true });
            mime = Buffer.from(JSON.parse(options.body).raw, 'base64url').toString();
            return json({ id: 'gmail-mime-accepted' });
        }
    });
    const service = new TicketService({ ...config, emailProvider: 'gmail' }, store, null, undefined, undefined, gmailSender);
    await service.deliverEmail(registration.id);
    assert.equal(registration.email_state, 'accepted');
    assert.match(mime, /^Bcc: ocoatickets@gmail\.com, ocoa45069@gmail\.com\r?$/m);
    const boundary = /boundary="([^"]+)"/.exec(mime)[1];
    const parts = mime.split(`--${boundary}`).filter(part => /Content-Disposition: attachment;/.test(part));
    assert.equal(parts.length, tickets.length);
    for (let index = 0; index < parts.length; index++) {
        const body = parts[index].split('\r\n\r\n').slice(1).join('\r\n\r\n').trim();
        assert.equal(decoded(Buffer.from(body, 'base64')), `${config.publicOrigin}/ticket/${tickets[index].token}`);
    }
});

async function singleTicketPage(result, checkInStatus = 200, speechSynthesis) {
    const elements = {};
    const get = id => elements[id] ||= { hidden: true, value: '', children: [], handlers: {},
        addEventListener(name, handler) { this.handlers[name] = handler; },
        replaceChildren(...items) { this.children = items; } };
    const context = {
        document: { getElementById: get }, location: { pathname: `/ticket/${token}` }, AbortSignal, console,
        setTimeout: () => 1, clearTimeout: () => {},
        window: { speechSynthesis, SpeechSynthesisUtterance: class {
            constructor(text) { this.text = text; }
        } },
        fetch: async path => {
            if (path === '/api/staff/session') return json({ authenticated: true });
            if (path.endsWith('/check-in')) {
                result.checked_in_at = '2027-01-30T19:00:00Z';
                return checkInStatus === 200 ? json({ checkedInAt: result.checked_in_at })
                    : new Response(JSON.stringify({ error: 'Ticket has already been checked in.' }), { status: checkInStatus });
            }
            return result instanceof Response ? result.clone() : json(result);
        }
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('./tickets.js'), 'utf8'), context);
    await new Promise(resolve => setImmediate(resolve));
    return { get, setResult(value) { result = value; } };
}

test('used, blocked, and missing single tickets show only the prominent invalid warning', async () => {
    for (const result of [
        { state: 'paid', environment: 'production', checked_in_at: '2027-01-30T19:00:00Z' },
        { state: 'refund_review', environment: 'production', checked_in_at: null },
        { state: 'cancelled', environment: 'production', checked_in_at: null },
        new Response(JSON.stringify({ error: 'Ticket or registration not found.' }), { status: 404 })
    ]) {
        const { get } = await singleTicketPage(result);
        assert.equal(get('ticketPage').className, 'warning-only');
        if (result.checked_in_at) {
            assert.equal(get('status').textContent, 'Has been checked in\nor invalid ticket\n\n\n已登记入场\n或门票无效');
            assert.equal(get('status').className, 'error checked-warning');
        } else {
            assert.match(get('status').textContent, /Invalid ticket/);
        }
        assert.equal(get('staffSection').hidden, true);
        assert.equal(get('checkIn').hidden, true);
        assert.equal(get('warningIcon').hidden, false);
        assert.equal(get('warningAudio').hidden, false);
        assert.equal(get('warningAudio').disabled, true);
        assert.match(get('warningAudioStatus').textContent, /not supported/);
    }
});

test('invalid tickets attempt spoken warnings and offer a retry when autoplay fails', async () => {
    const utterances = [];
    let cancellations = 0;
    const speech = { cancel: () => { cancellations++; }, speak: utterance => { utterances.push(utterance); } };
    const { get } = await singleTicketPage(
        { state: 'paid', environment: 'production', checked_in_at: '2027-01-30T19:00:00Z' }, 200, speech);
    assert.equal(utterances.length, 1);
    assert.equal(utterances[0].text, 'This ticket has been used or invalid');
    assert.equal(utterances[0].lang, 'en-US');
    utterances[0].onerror();
    assert.match(get('warningAudioStatus').textContent, /Tap Play warning/);
    get('warningAudio').handlers.click();
    assert.equal(utterances.length, 2);
    assert.equal(cancellations, 2);
    utterances[1].onstart();
    assert.equal(get('warningAudioStatus').textContent, '');
    utterances[0].onerror();
    assert.equal(get('warningAudioStatus').textContent, '');
});

test('successful admission and duplicate admission races replace valid staff controls with the warning', async () => {
    for (const code of [200, 409]) {
        const { get, setResult } = await singleTicketPage(
            { state: 'free', environment: 'production', kind: 'adult', ordinal: 1, checked_in_at: null }, code);
        assert.equal(get('checkIn').hidden, false);
        await get('checkIn').handlers.click();
        assert.equal(get('ticketPage').className, 'warning-only');
        assert.equal(get('status').textContent, 'Has been checked in\nor invalid ticket\n\n\n已登记入场\n或门票无效');
        assert.equal(get('staffSection').hidden, true);
        setResult(new Response(JSON.stringify({ error: 'Status temporarily unavailable.' }), { status: 503 }));
        await get('refresh').handlers.click();
        assert.equal(get('ticketPage').className, '');
        assert.match(get('status').textContent, /temporarily unavailable/);
        assert.equal(get('warningIcon').hidden, true);
        assert.equal(get('warningAudio').hidden, true);
        assert.equal(get('checkIn').hidden, true);
        assert.equal(get('staffSection').hidden, true);
    }
});

test('booking email correction stays staff-only, preserves QR cards on session failure and clears submitted contact', async () => {
    function element() {
        return { hidden: true, value: '', checked: false, children: [], handlers: {},
            addEventListener(name, handler) { this.handlers[name] = handler; },
            append(...items) { this.children.push(...items); },
            replaceChildren(...items) { this.children = items; } };
    }
    const elements = {};
    const get = id => elements[id] ||= element();
    let signedIn = false;
    let sessionFails = true;
    let emailState = 'failed';
    let bookingState = 'pending';
    let bookingFails = false;
    let scheduledLoad;
    let submitted;
    const context = {
        document: { getElementById: get, createElement: element },
        location: { pathname: `/tickets/${token}` }, AbortSignal, console,
        setTimeout: callback => { scheduledLoad = callback; return 1; }, clearTimeout: () => {},
        fetch: async (path, options) => {
            if (path === '/api/staff/session') return sessionFails
                ? new Response(JSON.stringify({ error: 'Staff session temporarily unavailable.' }), { status: 503 })
                : json({ authenticated: signedIn });
            if (path === '/api/staff/login') { signedIn = true; sessionFails = false; return json({ authenticated: true }); }
            if (path.endsWith('/email-correction')) {
                submitted = JSON.parse(options.body);
                emailState = 'accepted';
                return json({ emailState: 'pending' });
            }
            if (bookingFails) return new Response(JSON.stringify({ error: 'Registration temporarily unavailable.' }), { status: 503 });
            return json({ state: bookingState, environment: 'sandbox', adults: 1, children: 1,
                expected_cents: 0, order_id: 'test-order', email_state: emailState,
                tickets: bookingState === 'pending' ? [] :
                    [{ token, ordinal: 1, kind: 'adult' }, { token: 'b'.repeat(48), ordinal: 2, kind: 'child' }] });
        }
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('./tickets.js'), 'utf8'), context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(get('refresh').hidden, false);
    bookingState = 'free';
    await get('refresh').handlers.click();
    assert.equal(get('ticketList').children.length, 2);
    assert.equal(get('refresh').hidden, true);
    for (const card of get('ticketList').children) {
        assert.ok(card.children.some(child => child.src && child.src.endsWith('/qr.png')));
        assert.ok(card.children.some(child => child.download && child.href.endsWith('/qr.png')));
        assert.equal(card.children.some(child => child.href && child.href.startsWith('/ticket/')), false);
    }
    bookingFails = true;
    await scheduledLoad();
    assert.equal(get('ticketList').children.length, 2);
    assert.equal(get('refresh').hidden, true);
    assert.match(get('status').textContent, /temporarily unavailable/);
    bookingFails = false;
    assert.equal(get('emailCorrection').hidden, true);
    assert.match(get('staffStatus').textContent, /temporarily unavailable/);
    get('staffPassword').value = config.staffPassword;
    await get('staffLogin').handlers.submit({ preventDefault() {} });
    assert.equal(get('staffPassword').value, '');
    assert.equal(get('emailCorrection').hidden, false);
    assert.equal(get('checkIn').hidden, true);
    get('ticketEmail').value = 'corrected@example.com';
    get('previousAttemptsRejected').checked = true;
    await get('emailCorrection').handlers.submit({ preventDefault() {} });
    assert.deepEqual(submitted, { email: 'corrected@example.com', previousAttemptsRejected: true });
    assert.equal(get('ticketEmail').value, '');
    assert.equal(get('previousAttemptsRejected').checked, false);
    assert.equal(get('emailCorrection').hidden, true);
    assert.equal(get('ticketList').children.length, 2);
    assert.match(get('emailStatus').textContent, /accepted/);
});

test('webhook signatures cover the exact raw body and URL; staff cookies expire and reject tampering', () => {
    const url = config.publicOrigin + '/api/square-webhook';
    const body = Buffer.from('{ "type": "payment.updated" }\n');
    const signature = createHmac('sha256', config.webhookKey).update(url).update(body).digest('base64');
    assert.equal(validSignature(config.webhookKey, url, body, signature), true);
    assert.equal(validSignature(config.webhookKey, url + '/', body, signature), false);
    assert.equal(validSignature(config.webhookKey, url, Buffer.from(body.toString().trim()), signature), false);
    assert.equal(validSignature(config.webhookKey, url, body, 'invalid'), false);
    const now = Date.now();
    assert.equal(staffCookie(config, 'wrong password', now), null);
    const cookie = staffCookie(config, config.staffPassword, now);
    assert.ok(cookie.includes('HttpOnly; SameSite=Strict'));
    assert.ok(cookie.includes('; Secure'));
    assert.equal(isStaff(config, cookie, now), true);
    assert.equal(isStaff(config, cookie, now + 14400001), false);
    assert.equal(isStaff(config, cookie.replace(/gala_staff=(\d)/, 'gala_staff=9'), now), false);
    assert.equal(isStaff({ ...config, publicOrigin: 'https://other.example' }, cookie, now), false);
});

test('ticket configuration is opt-in and requires complete settings in sandbox and production', () => {
    const env = { SQUARE_ENVIRONMENT: 'sandbox', SQUARE_ACCESS_TOKEN: 'test-token', SQUARE_LOCATION_ID: 'location',
        PUBLIC_BASE_URL: config.publicOrigin, COUPON_DATABASE_URL: 'test-database', ENABLE_TICKETS: 'true',
        SQUARE_WEBHOOK_SIGNATURE_KEY: config.webhookKey, TICKET_STAFF_PASSWORD: config.staffPassword,
        RESEND_API_KEY: config.resendKey, TICKET_EMAIL_FROM: config.emailFrom };
    assert.equal(loadConfig(env).ticketsEnabled, true);
    const production = { ...env, SQUARE_ENVIRONMENT: 'production' };
    assert.equal(loadConfig(production).ticketsEnabled, true);
    for (const missing of ['COUPON_DATABASE_URL', 'SQUARE_WEBHOOK_SIGNATURE_KEY', 'RESEND_API_KEY', 'TICKET_EMAIL_FROM']) {
        assert.throws(() => loadConfig({ ...env, [missing]: '' }), /require/);
        assert.throws(() => loadConfig({ ...production, [missing]: '' }), /require/);
    }
    assert.throws(() => loadConfig({ ...env, TICKET_STAFF_PASSWORD: 'short' }), /private/);
    assert.equal(loadConfig({ ...env, ENABLE_TICKETS: 'false', RESEND_API_KEY: '' }).ticketsEnabled, false);
    assert.equal(loadConfig({ ...production, ENABLE_TICKETS: undefined, RESEND_API_KEY: '' }).ticketsEnabled, false);
    const gmail = { ...env, TICKET_EMAIL_PROVIDER: 'gmail', RESEND_API_KEY: '', TICKET_EMAIL_FROM: '',
        GMAIL_ADDRESS: 'sender@gmail.com', GOOGLE_OAUTH_CLIENT_ID: 'test-client',
        GOOGLE_OAUTH_CLIENT_SECRET: 'test-secret', GMAIL_REFRESH_TOKEN: 'test-refresh' };
    assert.equal(loadConfig(gmail).emailFrom, gmail.GMAIL_ADDRESS);
    assert.equal(loadConfig(gmail).emailProvider, 'gmail');
    assert.equal(loadConfig({ ...gmail, SQUARE_ENVIRONMENT: 'production' }).ticketsEnabled, true);
    for (const missing of ['GMAIL_ADDRESS', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN']) {
        assert.throws(() => loadConfig({ ...gmail, [missing]: '' }), /Gmail ticket emails require/);
        assert.throws(() => loadConfig({ ...gmail, SQUARE_ENVIRONMENT: 'production', [missing]: '' }), /Gmail ticket emails require/);
    }
    assert.throws(() => loadConfig({ ...gmail, TICKET_EMAIL_PROVIDER: 'smtp' }), /resend or gmail/);
});

test('ticket APIs validate signatures, staff auth and origin without admitting visitors on GET', async () => {
    let admitted = 0;
    let notifications = 0;
    let corrections = 0;
    let statusChecks = 0;
    let qrKind;
    let ticketKind = 'adult';
    const statusResult = { paymentStatus: 'COMPLETED', refundedCents: 100 };
    const service = {
        store: {
            ticket: async () => ({ kind: ticketKind, ordinal: 1, state: 'paid', checked_in_at: null }),
            booking: async () => ({ id: 'private-db-id', state: 'pending', tickets: [] }),
            checkIn: async () => {
                if (admitted) throw couponError('Ticket has already been checked in.', 409);
                admitted++;
                return { checkedInAt: new Date() };
            }
        },
        qr: async (ticketToken, kind) => {
            assert.equal(ticketToken, token);
            qrKind = kind;
            return Buffer.from('test-png');
        },
        event: async body => { assert.equal(body.type, 'payment.updated'); notifications++; },
        correctRejectedEmail: async (bookingToken, body) => {
            assert.equal(bookingToken, token);
            assert.equal(body.previousAttemptsRejected, true);
            corrections++;
            return { emailState: 'pending' };
        },
        squareStatus: async bookingToken => {
            assert.equal(bookingToken, token);
            statusChecks++;
            return statusResult;
        },
        deliverPendingEmails: async () => {}
    };
    const server = createServer(config, undefined, {}, service);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (path, body = {}, headers = {}) => fetch(base + path, { method: 'POST',
        headers: { Origin: config.publicOrigin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    try {
        const response = await fetch(`${base}/ticket/${token}`);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
        assert.ok(response.headers.get('content-security-policy').includes("script-src 'self'"));
        assert.equal((await fetch(`${base}/api/tickets/${token}`)).status, 200);
        assert.equal((await fetch(`${base}/api/tickets/${token}/qr.png`)).status, 200);
        assert.equal(qrKind, 'adult');
        ticketKind = 'child';
        assert.equal((await fetch(`${base}/api/tickets/${token}/qr.png`)).status, 200);
        assert.equal(qrKind, 'child');
        assert.equal(admitted, 0);
        assert.equal((await (await fetch(`${base}/api/registrations/${token}`)).json()).id, undefined);
        assert.equal((await post(`/api/tickets/${token}/check-in`)).status, 401);
        assert.equal((await post(`/api/registrations/${token}/email-correction`)).status, 401);
        assert.equal((await post(`/api/registrations/${token}/square-status`)).status, 401);
        assert.equal((await fetch(`${base}/api/registrations/${token}/square-status`)).status, 404);
        assert.equal(statusChecks, 0);
        assert.equal((await post('/api/staff/login', { password: 'wrong' })).status, 401);
        const login = await post('/api/staff/login', { password: config.staffPassword });
        assert.equal(login.status, 200);
        const cookie = login.headers.get('set-cookie').split(';')[0];
        assert.equal((await post(`/api/registrations/${token}/square-status`, {},
            { Cookie: cookie, Origin: 'https://other.example' })).status, 403);
        assert.equal(statusChecks, 0);
        const status = await post(`/api/registrations/${token}/square-status`, {}, { Cookie: cookie });
        assert.equal(status.status, 200);
        assert.deepEqual(await status.json(), statusResult);
        assert.equal(statusChecks, 1);
        assert.equal(admitted, 0);
        const correction = { email: 'corrected@example.com', previousAttemptsRejected: true };
        assert.equal((await post(`/api/registrations/${token}/email-correction`, correction,
            { Cookie: cookie, Origin: 'https://other.example' })).status, 403);
        assert.equal(corrections, 0);
        const corrected = await post(`/api/registrations/${token}/email-correction`, correction, { Cookie: cookie });
        assert.equal(corrected.status, 202);
        assert.deepEqual(await corrected.json(), { emailState: 'pending' });
        assert.equal(corrections, 1);
        assert.equal((await post(`/api/tickets/${token}/check-in`, {}, { Cookie: cookie, Origin: 'https://other.example' })).status, 403);
        assert.equal(admitted, 0);
        assert.equal((await post(`/api/tickets/${token}/check-in`, {}, { Cookie: cookie })).status, 200);
        assert.equal((await post(`/api/tickets/${token}/check-in`, {}, { Cookie: cookie })).status, 409);
        const body = JSON.stringify(event('payment.updated', 'payment-1'));
        const signature = createHmac('sha256', config.webhookKey).update(config.publicOrigin + '/api/square-webhook')
            .update(body).digest('base64');
        const webhook = await fetch(base + '/api/square-webhook', { method: 'POST', body,
            headers: { 'x-square-hmacsha256-signature': signature } });
        assert.equal(webhook.status, 200);
        assert.equal((await post('/api/square-webhook', {}, { 'x-square-hmacsha256-signature': signature })).status, 403);
        assert.equal(notifications, 1);
        for (const name of ['ticket-store.js', 'ticket-service.js']) assert.equal((await fetch(base + '/' + name)).status, 404);
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});

test('individual coupon management requires staff authentication and same-origin writes', async () => {
    const code = 'OCOA-ABCDEF0123456789ABCDEF01';
    let generated = 0;
    let disabled = 0;
    const service = { store: {
        individualCoupons: async () => [{ code, status: 'available' }],
        individualCouponAvailable: async value => value === code,
        generateIndividualCoupons: async count => { generated++; assert.equal(count, 300); return [code]; },
        disableIndividualCoupon: async value => { disabled++; assert.equal(value, code); }
    }, deliverPendingEmails: async () => {} };
    const server = createServer(config, undefined, {}, service);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST',
        headers: { Origin: config.publicOrigin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    try {
        const preview = await post('/api/coupon-check', { couponCode: code });
        assert.deepEqual(await preview.json(), { valid: true, kind: 'individual' });
        assert.equal((await fetch(base + '/api/staff/coupons')).status, 401);
        assert.equal((await post('/api/staff/coupons', { action: 'generate', count: 300 })).status, 401);
        const login = await post('/api/staff/login', { password: config.staffPassword });
        const cookie = login.headers.get('set-cookie').split(';')[0];
        assert.equal((await post('/api/staff/coupons', { action: 'generate', count: 300 },
            { Cookie: cookie, Origin: 'https://other.example' })).status, 403);
        const list = await fetch(base + '/api/staff/coupons', { headers: { Cookie: cookie } });
        assert.equal(list.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await list.json(), { coupons: [{ code, status: 'available' }] });
        assert.deepEqual(await (await post('/api/staff/coupons', { action: 'generate', count: 300 },
            { Cookie: cookie })).json(), { codes: [code] });
        assert.equal((await post('/api/staff/coupons', { action: 'disable', code }, { Cookie: cookie })).status, 200);
        assert.equal(generated, 1);
        assert.equal(disabled, 1);
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});

test('failed signed webhooks expose allowlisted verification codes without private error details', async () => {
    let failure;
    const service = { event: async () => { throw failure; }, deliverPendingEmails: async () => {} };
    const server = createServer(config, undefined, {}, service);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const body = JSON.stringify(event('refund.updated', 'refund-1'));
    const signature = createHmac('sha256', config.webhookKey).update(config.publicOrigin + '/api/square-webhook')
        .update(body).digest('base64');
    const logged = [];
    const originalError = console.error;
    console.error = (...args) => logged.push(args);
    try {
        for (const [reason, code] of [
            [new Error('Invalid Square refund.'), 'SQUARE_TICKET_INVALID_REFUND'],
            [new Error('Square checkout total could not be verified.'), 'SQUARE_TICKET_ORDER_TOTAL_MISMATCH'],
            [couponError('Invalid webhook resource.'), 'SQUARE_TICKET_INVALID_RESOURCE'],
            [new Error('Ticket confirmation identity changed.'), 'SQUARE_TICKET_CONFIRMATION_IDENTITY_MISMATCH'],
            [new Error('private-provider-details'), 'Error']
        ]) {
            failure = reason;
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/square-webhook`,
                { method: 'POST', body, headers: { 'x-square-hmacsha256-signature': signature } });
            assert.equal(response.status, failure.status || 502);
            assert.deepEqual(logged.pop(), ['Square ticket webhook failed:', code]);
            assert.deepEqual(await response.json(), { error: 'Unable to process Square notification.' });
        }
    } finally {
        console.error = originalError;
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});
