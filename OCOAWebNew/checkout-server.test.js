'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createServer, loadConfig } = require('./checkout-server');

const key = '8e2c47c4-a188-4e70-958c-fb7dd9426528';
const selection = { adults: 2, children: 3, donationCents: 1234, idempotencyKey: key };
const pricing = { ticketPricingVersion: 1, adultCents: 2600, childCents: 1600,
    maxTickets: 10, maxDonationCents: 50000, environment: 'production' };

async function withServer(squareFetch, run, couponStore) {
    const config = { environment: 'production', accessToken: 'private-token', locationId: 'location', publicOrigin: 'https://ocoa.example' };
    const server = createServer(config, squareFetch, couponStore);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        await run(base, config);
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
}

function post(base, input = selection, origin = 'https://ocoa.example') {
    return fetch(`${base}/api/payment-link`, {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(input &&
            { ...input, pricingVersion: 2, ...(input.registrantEmail ? { confirmRegistrantEmail: input.registrantEmail } : {}) })
    });
}

function squareResponse(body, changes = {}) {
    const total = body.order.line_items.reduce((sum, item) => sum + Number(item.quantity) * item.base_price_money.amount, 0);
    return new Response(JSON.stringify({
        payment_link: { id: 'link-123', url: 'https://square.link/u/example', order_id: 'order-123' },
        related_resources: { orders: [{ id: 'order-123', location_id: 'location',
            reference_id: body.order.reference_id, total_money: { amount: total, currency: 'USD' } }] },
        ...changes
    }));
}

test('creates production checkout with exact adult, child and donation total and never exposes credentials', async () => {
    let request;
    await withServer(async (url, options) => {
        assert.equal(url, 'https://connect.squareup.com/v2/online-checkout/payment-links');
        assert.equal(options.headers.Authorization, 'Bearer private-token');
        request = JSON.parse(options.body);
        return squareResponse(request);
    }, async base => {
        const config = await (await fetch(`${base}/api/checkout-config`)).json();
        assert.deepEqual(config, { ...pricing, adultCents: 2500, childCents: 2000, ticketPricingVersion: 2,
            earlyBirdAdultCents: 2000, earlyBirdChildCents: 1500, earlyBirdCode: 'Early Bird',
            earlyBirdDeadline: Date.parse('2027-01-15T05:00:00Z'), feePercent: 5 });
        const response = await post(base, { ...selection, amount: 1, adultCents: 1 });
        const { cancelToken, ...result } = await response.json();
        assert.equal(typeof cancelToken, 'string');
        assert.deepEqual(result, {
            url: 'https://square.link/u/example', orderId: 'order-123', amountCents: 12846, environment: 'production'
        });
        assert.deepEqual(request.order.line_items.map(item => [item.quantity, item.base_price_money]), [
            ['2', { amount: 2500, currency: 'USD' }], ['3', { amount: 2000, currency: 'USD' }],
            ['1', { amount: 1234, currency: 'USD' }], ['1', { amount: 612, currency: 'USD' }]
        ]);
        assert.equal(request.idempotency_key, key);
        assert.equal(request.checkout_options.allow_tipping, false);
        assert.equal(request.checkout_options.enable_coupon, false);
        assert.equal(request.checkout_options.accepted_payment_methods.bank_account, false);
        assert.match(request.payment_note, /2 adult, 3 child, donation \$12\.34/);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        for (const name of ['checkout-server.js', 'ticket-order.js', 'coupon-store.js', 'coupon-registration.js', '.env', 'SANDBOX-SETUP.md', 'sandbox-hosted.js', 'sandbox-server.js']) {
            assert.equal((await fetch(`${base}/${name}`)).status, 404);
        }
        const html = await (await fetch(base)).text();
        assert.ok(html.includes('ticketForm'));
        assert.ok(!html.includes('https://square.link/u/sFBmQhGu'));
        assert.equal((await fetch(`${base}/assets/donation-qr-code.png`)).status, 200);
        for (const name of ['ticket-valid.png', 'ticket-invalid.png']) {
            const image = await fetch(`${base}/assets/${name}`);
            assert.equal(image.status, 200);
            assert.equal(image.headers.get('content-type'), 'image/png');
        }
    });
});

test('accepts the exact quantity/donation limits and rejects invalid or cross-origin requests without calling Square', async () => {
    let calls = 0;
    await withServer(async (url, options) => {
        calls++;
        return squareResponse(JSON.parse(options.body));
    }, async base => {
        for (const input of [
            { ...selection, adults: 10, children: 0, donationCents: 50000 },
            { ...selection, adults: 0, children: 10, donationCents: 0 }
        ]) assert.equal((await post(base, input)).status, 200);
        assert.equal(calls, 2);
        for (const input of [
            { ...selection, adults: 0, children: 0 }, { ...selection, adults: 10, children: 1 },
            { ...selection, adults: -1 }, { ...selection, adults: '2' }, { ...selection, children: 1.5 },
            { ...selection, donationCents: 50001 }, { ...selection, donationCents: -1 },
            { ...selection, donationCents: 1.5 }, { ...selection, idempotencyKey: 'bad' }, null
        ]) assert.equal((await post(base, input)).status, 400);
        assert.equal((await post(base, selection, 'https://other.example')).status, 403);
        assert.equal(calls, 2);
        const malformed = await fetch(`${base}/api/payment-link`, {
            method: 'POST', headers: { Origin: 'https://ocoa.example', 'Content-Type': 'application/json' }, body: '{'
        });
        assert.equal(malformed.status, 400);
        assert.equal((await post(base, { ...selection, padding: 'x'.repeat(3000) })).status, 413);
    });
});

test('does not redirect to an unverified total, location, or sandbox URL and handles Square failures explicitly', async () => {
    let mode;
    await withServer(async (url, options) => {
        if (mode === 'rejected') return new Response('{}', { status: 401 });
        if (mode === 'uncertain') return new Response('{}', { status: 500 });
        if (mode === 'timeout') throw new Error('Timed out');
        const changes = mode === 'url'
            ? { payment_link: { url: 'https://sandbox.square.link/u/example', order_id: 'order-123' } }
            : { related_resources: { orders: [{ id: 'order-123', location_id: mode === 'location' ? 'other' : 'location',
                total_money: { amount: 1, currency: 'USD' } }] } };
        return squareResponse(JSON.parse(options.body), changes);
    }, async base => {
        for (mode of ['total', 'location', 'url', 'rejected', 'uncertain', 'timeout']) {
            const response = await post(base);
            assert.equal(response.status, 502);
            const result = await response.json();
            assert.equal(result.url, undefined);
            assert.equal(result.rejected, mode === 'rejected');
        }
    });
});

test('cancellation tokens disable only their Square link and retries verify the canceled order', async () => {
    let deleteCalls = 0;
    let verifyCalls = 0;
    await withServer(async (url, options) => {
        if (options.method === 'POST') return squareResponse(JSON.parse(options.body));
        if (options.method === 'DELETE') {
            deleteCalls++;
            if (deleteCalls === 1) return new Response(JSON.stringify({
                id: 'link-123', cancelled_order_id: 'order-123'
            }));
            return new Response('{}', { status: 404 });
        }
        verifyCalls++;
        return new Response(JSON.stringify({ order: { id: 'order-123', location_id: 'location',
            reference_id: key, state: 'CANCELED' } }));
    }, async base => {
        const created = await (await post(base)).json();
        assert.equal(typeof created.cancelToken, 'string');
        assert.equal(created.paymentLinkId, undefined);
        const cancel = async cancelToken => fetch(`${base}/api/payment-link/cancel`, {
            method: 'POST', headers: { Origin: 'https://ocoa.example', 'Content-Type': 'application/json' },
            body: JSON.stringify({ cancelToken })
        });
        const first = await cancel(created.cancelToken);
        assert.equal(first.status, 200);
        assert.deepEqual(await first.json(), { cancelled: true });
        const retry = await cancel(created.cancelToken);
        assert.equal(retry.status, 200);
        assert.deepEqual(await retry.json(), { cancelled: true });
        assert.equal(deleteCalls, 2);
        assert.equal(verifyCalls, 1);
        const [payload, signature] = created.cancelToken.split('.');
        const altered = `${payload}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
        assert.equal((await cancel(altered)).status, 400);
        assert.equal(deleteCalls, 2);
    });
});

test('does not unlock checkout when Square cannot confirm a canceled order', async () => {
    for (const state of ['OPEN', 'COMPLETED']) {
        await withServer(async (url, options) => {
            if (options.method === 'POST') return squareResponse(JSON.parse(options.body));
            if (options.method === 'DELETE') return new Response('{}', { status: 404 });
            return new Response(JSON.stringify({ order: { id: 'order-123', location_id: 'location',
                reference_id: key, state } }));
        }, async base => {
            const created = await (await post(base)).json();
            const response = await fetch(`${base}/api/payment-link/cancel`, {
                method: 'POST', headers: { Origin: 'https://ocoa.example', 'Content-Type': 'application/json' },
                body: JSON.stringify({ cancelToken: created.cancelToken })
            });
            assert.equal(response.status, 409);
            assert.match((await response.json()).error, state === 'COMPLETED' ? /was paid/ : /could not disable/);
        });
    }
});

test('releases a complimentary ticket reservation only after Square cancellation', async () => {
    let released;
    const couponStore = {
        reserve: async () => null,
        save: async () => {},
        release: async (...args) => { released = args; }
    };
    await withServer(async (url, options) => {
        if (options.method === 'POST') return squareResponse(JSON.parse(options.body));
        return new Response(JSON.stringify({ id: 'link-123', cancelled_order_id: 'order-123' }));
    }, async base => {
        const input = { ...selection, couponCode: 'GalaFreeAdmission',
            registrantName: 'Test Registration', registrantEmail: 'test@example.com' };
        const created = await (await post(base, input)).json();
        assert.equal(created.amountCents, 1296);
        assert.equal((await fetch(`${base}/api/payment-link/cancel`, {
            method: 'POST', headers: { Origin: 'https://ocoa.example', 'Content-Type': 'application/json' },
            body: JSON.stringify({ cancelToken: created.cancelToken })
        })).status, 200);
        assert.deepEqual(released, ['production:location:2027-gala', key, 'order-123', 'link-123']);
    }, couponStore);
});

test('throttles checkout creation rather than flooding Square', async () => {
    let calls = 0;
    await withServer(async (url, options) => {
        calls++;
        return squareResponse(JSON.parse(options.body));
    }, async base => {
        for (let i = 0; i < 60; i++) assert.equal((await post(base)).status, 200);
        const response = await post(base);
        assert.equal(response.status, 429);
        assert.equal(response.headers.get('retry-after'), '60');
        assert.equal(calls, 60);
    });
});

test('requires explicit production configuration and HTTPS', () => {
    const env = { SQUARE_ENVIRONMENT: 'production', SQUARE_ACCESS_TOKEN: 'private', SQUARE_LOCATION_ID: 'location',
        PUBLIC_BASE_URL: 'https://ocoa.example', PORT: '10000' };
    assert.equal(loadConfig(env).publicOrigin, 'https://ocoa.example');
    assert.throws(() => loadConfig({ ...env, SQUARE_ENVIRONMENT: undefined }));
    assert.throws(() => loadConfig({ ...env, SQUARE_ACCESS_TOKEN: '' }));
    assert.throws(() => loadConfig({ ...env, PUBLIC_BASE_URL: 'http://localhost:4000' }));
    assert.throws(() => loadConfig({ ...env, PUBLIC_BASE_URL: 'https://ocoa.example/events' }));
    assert.throws(() => loadConfig({ ...env, PORT: 'bad' }));
    assert.equal(loadConfig({ ...env, SQUARE_ENVIRONMENT: 'sandbox', PUBLIC_BASE_URL: 'http://localhost:4000' }).port, 10000);
    assert.equal(loadConfig({ ...env, SQUARE_ENVIRONMENT: 'sandbox', PUBLIC_BASE_URL: 'http://localhost:4000' }).listenHost, '127.0.0.1');
    assert.equal(loadConfig({ ...env, SQUARE_ENVIRONMENT: 'sandbox' }).listenHost, '0.0.0.0');
    assert.equal(loadConfig(env).listenHost, '0.0.0.0');
});

test('coupon preview does not reserve tickets and insufficient allowance rejects checkout before Square', async () => {
    let calls = 0;
    const store = {
        remaining: async () => 3,
        reserve: async () => {
            const error = new Error('Only 3 complimentary tickets remain.');
            error.status = 409;
            error.rejected = true;
            throw error;
        }
    };
    await withServer(async () => { calls++; }, async base => {
        const settings = await (await fetch(`${base}/api/checkout-config`)).json();
        assert.equal(settings.couponEnabled, true);
        assert.equal(settings.couponCode, undefined);
        const preview = await fetch(`${base}/api/coupon-check`, {
            method: 'POST', headers: { Origin: 'https://ocoa.example', 'Content-Type': 'application/json' },
            body: JSON.stringify({ couponCode: 'GalaFreeAdmission' })
        });
        assert.deepEqual(await preview.json(), { valid: true, remainingTickets: 3 });
        const response = await post(base, { ...selection, couponCode: 'GalaFreeAdmission',
            registrantName: 'Test Registration', registrantEmail: 'test@example.com' });
        assert.equal(response.status, 409);
        assert.equal((await response.json()).rejected, true);
        assert.equal(calls, 0);
    }, store);
    await withServer(async () => { calls++; }, async base => {
        const preview = await fetch(`${base}/api/coupon-check`, {
            method: 'POST', headers: { Origin: 'https://ocoa.example', 'Content-Type': 'application/json' },
            body: JSON.stringify({ couponCode: 'wrong' })
        });
        assert.equal(preview.status, 400);
        assert.equal((await preview.json()).code, 'INVALID_COUPON');
        const response = await post(base, { ...selection, couponCode: 'GalaFreeAdmission',
            registrantName: 'Test Registration', registrantEmail: 'test@example.com' });
        assert.equal(response.status, 503);
        assert.equal(calls, 0);
    });
});

test('Early Bird preview and new checkout expire at midnight Eastern on January 15', async t => {
    t.mock.method(Date, 'now', () => Date.parse('2027-01-15T04:59:59.999Z'));
    let calls = 0;
    await withServer(async (url, options) => {
        calls++;
        const body = JSON.parse(options.body);
        assert.deepEqual(body.order.line_items.map(item => [item.name, item.base_price_money.amount]), [
            ['2027 Gala - Adult ticket', 2000], ['2027 Gala - Child ticket', 1500],
            ['Optional donation', 1234], ['Convenience fee (5%)', 487]
        ]);
        return squareResponse(body);
    }, async base => {
        const preview = () => fetch(`${base}/api/coupon-check`, {
            method: 'POST', headers: { Origin: 'https://ocoa.example', 'Content-Type': 'application/json' },
            body: JSON.stringify({ couponCode: 'Early Bird' })
        });
        assert.deepEqual(await (await preview()).json(), { valid: true, kind: 'earlyBird' });
        const paid = await post(base, { ...selection, couponCode: 'Early Bird' });
        assert.equal((await paid.json()).amountCents, 10221);
        Date.now.mock.mockImplementation(() => Date.parse('2027-01-15T05:00:00Z'));
        assert.equal((await preview()).status, 400);
        assert.equal((await post(base, { ...selection, couponCode: 'Early Bird' })).status, 400);
        assert.equal(calls, 1);
    });
});

async function setupPage(responses, storage = new Map(), settings = pricing) {
    const input = value => ({ value, disabled: false, addEventListener(event, handler) { this.change = handler; } });
    const form = { addEventListener(event, handler) { this.submit = handler; },
        reset() {
            adults.value = '2';
            children.value = '3';
            donation.value = '12.34';
            coupon.value = name.value = email.value = '';
            if (confirmEmail) confirmEmail.value = '';
        } };
    const adults = input('2');
    const children = input('3');
    const donation = input('12.34');
    const total = {};
    const status = {};
    const button = {};
    const payArea = {};
    const payHint = { hidden: true };
    const coupon = input('');
    const name = input('');
    const email = input('');
    const confirmEmail = settings.ticketPricingVersion === 2 ? input('') : undefined;
    const apply = { addEventListener(event, handler) { this.click = handler; } };
    const confirmation = { hidden: true };
    const booking = { hidden: true };
    const error = {};
    const registrantHelp = { hidden: true };
    const elements = { ticketForm: form, ticketAdults: adults, ticketChildren: children, ticketDonation: donation,
        ticketTotal: total, ticketStatus: status, ticketPayButton: button, ticketPayArea: payArea, ticketPayHint: payHint, ticketError: error,
        ticketCoupon: coupon, ticketApplyCoupon: apply, ticketCouponFields: {}, ticketCouponStatus: { textContent: '' },
        ticketRegistrantFields: {}, ticketRegistrantName: name, ticketRegistrantEmail: email,
        ticketConfirmRegistrantEmail: confirmEmail, ticketRegistrantHelp: registrantHelp,
        ticketFee: {}, ticketConfirmation: confirmation,
        ticketBooking: booking, ticketRecordHelp: {} };
    const requests = [];
    const cancelRequests = [];
    const lookups = [];
    const alerts = [];
    let redirected;
    let pageshow;
    const context = { document: { getElementById: id => elements[id] }, window: {
        addEventListener(event, handler) { if (event === 'pageshow') pageshow = handler; },
        alert(message) { alerts.push(message); },
        location: { assign(url) { redirected = url; } } },
        URL, AbortSignal, crypto: { randomUUID: () => key }, console,
        sessionStorage: { getItem: name => storage.get(name) || null, setItem: (name, value) => storage.set(name, value),
            removeItem: name => storage.delete(name) },
        fetch: async (url, options) => {
            if (url === '/api/checkout-config') return { ok: true, json: async () => ({ ...settings }) };
            if (url === '/api/payment-link/cancel') {
                cancelRequests.push(JSON.parse(options.body));
                const next = responses.shift();
                return { ok: next.ok, json: async () => next.body };
            }
            if (url.startsWith('/api/registrations/')) lookups.push(url);
            else requests.push(JSON.parse(options.body));
            const next = responses.shift();
            return { ok: next.ok, json: async () => next.body };
        } };
    vm.runInNewContext(fs.readFileSync(require.resolve('./ticket-checkout.js'), 'utf8'), context);
    await context.window.initializeTicketCheckout({ prefix: 'ticket', formId: 'ticketForm',
        configEndpoint: '/api/checkout-config', paymentEndpoint: '/api/payment-link', couponEndpoint: '/api/coupon-check',
        cancelEndpoint: '/api/payment-link/cancel',
        adultCents: settings.adultCents, childCents: settings.childCents, storageKey: 'checkout-test' });
    return { form, adults, children, donation, total, button, payArea, payHint, status, error, alerts, requests, cancelRequests, lookups, storage, coupon, name, email, confirmEmail, registrantHelp, apply, confirmation, booking, pageshow,
        fee: elements.ticketFee,
        couponStatus: elements.ticketCouponStatus, redirect: () => redirected,
        setEnvironment: environment => { settings = { ...settings, environment }; },
        setTicketsEnabled: ticketsEnabled => { settings = { ...settings, ticketsEnabled }; } };
}

test('disabled checkout explains when registration is incomplete', async () => {
    const settings = { ...pricing, adultCents: 2500, childCents: 2000, ticketPricingVersion: 2,
        feePercent: 5, earlyBirdCode: 'Early Bird', earlyBirdDeadline: Date.parse('2027-01-15T05:00:00Z'),
        earlyBirdAdultCents: 2000, earlyBirdChildCents: 1500, couponEnabled: true, ticketsEnabled: true };
    const page = await setupPage([], new Map(), settings);
    assert.equal(page.button.disabled, true);
    assert.equal(page.payHint.hidden, false);
    assert.match(page.payArea.title, /Complete registration above/);
    page.adults.value = '0';
    page.children.value = '0';
    page.adults.change();
    assert.equal(page.payHint.hidden, true);
    assert.equal(page.payArea.title, '');
    page.adults.value = '1';
    page.adults.change();
    page.name.value = 'Test';
    page.email.value = 'test@example.com';
    page.confirmEmail.value = 'test@example.com';
    page.confirmEmail.change();
    assert.equal(page.button.disabled, false);
    assert.equal(page.payHint.hidden, true);
    assert.equal(page.payArea.title, '');
});

test('new checkout displays the fee, requires matching email, and applies Early Bird only on request', async () => {
    const settings = { ...pricing, adultCents: 2500, childCents: 2000, ticketPricingVersion: 2,
        feePercent: 5, earlyBirdCode: 'Early Bird', earlyBirdDeadline: Date.parse('2027-01-15T05:00:00Z'),
        earlyBirdAdultCents: 2000, earlyBirdChildCents: 1500, couponEnabled: true, ticketsEnabled: true };
    const page = await setupPage([{ ok: true, body: { valid: true, kind: 'earlyBird' } }], new Map(), settings);
    assert.equal(page.total.textContent, '$128.46');
    assert.equal(page.fee.textContent, '$6.12');
    assert.equal(page.registrantHelp.hidden, false);
    page.name.value = 'Test';
    page.email.value = 'test@example.com';
    page.confirmEmail.value = 'wrong@example.com';
    page.confirmEmail.change();
    assert.equal(page.button.disabled, false);
    await page.form.submit({ preventDefault() {} });
    assert.match(page.alerts.pop(), /do not match/);
    assert.equal(page.requests.length, 0);
    page.confirmEmail.value = 'invalid-email';
    page.confirmEmail.change();
    await page.form.submit({ preventDefault() {} });
    assert.match(page.alerts.pop(), /valid confirmation email/);
    assert.equal(page.requests.length, 0);
    page.confirmEmail.value = 'test@example.com';
    page.confirmEmail.change();
    assert.equal(page.button.disabled, false);
    page.email.value = 'invalid-email';
    page.email.change();
    await page.form.submit({ preventDefault() {} });
    assert.match(page.alerts.pop(), /valid registration email/);
    assert.equal(page.requests.length, 0);
    page.email.value = 'test@example.com';
    page.email.change();
    assert.equal(page.button.disabled, false);
    page.coupon.value = 'Early Bird';
    await page.apply.click();
    assert.match(page.alerts.pop(), /The coupon successfully applied/);
    assert.match(page.couponStatus.textContent, /Coupon successfully applied! Complete the steps below to finish your purchase\./);
    assert.equal(page.couponStatus.className, 'ticket-validation');
    assert.equal(page.total.textContent, '$102.21');
    assert.equal(page.fee.textContent, '$4.87');
    page.coupon.value = 'different';
    page.coupon.change();
    assert.equal(page.total.textContent, '$128.46');
    assert.equal(page.couponStatus.textContent, '');
});

test('invalid codes produce a popup even when complimentary coupons are disabled', async () => {
    const settings = { ...pricing, adultCents: 2500, childCents: 2000, ticketPricingVersion: 2,
        feePercent: 5, earlyBirdCode: 'Early Bird', earlyBirdDeadline: Date.parse('2027-01-15T05:00:00Z'),
        earlyBirdAdultCents: 2000, earlyBirdChildCents: 1500, couponEnabled: false };
    const page = await setupPage([{ ok: false, body: { code: 'INVALID_COUPON' } }], new Map(), settings);
    page.coupon.value = 'wrong';
    await page.apply.click();
    assert.match(page.alerts[0], /Invalid coupon/);
    assert.equal(page.total.textContent, '$128.46');
});

test('individual coupons discount all tickets but not donation or its fee', async () => {
    const settings = { ...pricing, adultCents: 2500, childCents: 2000, ticketPricingVersion: 2,
        feePercent: 5, earlyBirdCode: 'Early Bird', earlyBirdDeadline: Date.parse('2027-01-15T05:00:00Z'),
        earlyBirdAdultCents: 2000, earlyBirdChildCents: 1500, couponEnabled: true, ticketsEnabled: true };
    const page = await setupPage([{ ok: true, body: { valid: true, kind: 'individual' } }], new Map(), settings);
    page.coupon.value = 'OCOA-ABCDEF0123456789ABCDEF01';
    await page.apply.click();
    assert.match(page.alerts[0], /successfully applied/);
    assert.equal(page.total.textContent, '$12.96');
    assert.equal(page.fee.textContent, '$0.62');
    assert.match(page.couponStatus.textContent, /Coupon successfully applied! Complete the steps below to finish your purchase\./);
    page.donation.value = '0';
    page.donation.change();
    assert.equal(page.total.textContent, '$0.00');
    assert.match(page.button.innerHTML, /Confirm free registration/);
    assert.match(page.couponStatus.textContent, /Coupon successfully applied! Complete the steps below to finish your purchase\./);
    page.donation.value = '1';
    page.donation.change();
    assert.match(page.couponStatus.textContent, /Coupon successfully applied! Complete the steps below to finish your purchase\./);
});

test('a legacy pending checkout without a cancellation token stays locked', async () => {
    const settings = { ...pricing, adultCents: 2500, childCents: 2000, ticketPricingVersion: 2,
        feePercent: 5, earlyBirdCode: 'Early Bird', earlyBirdDeadline: Date.parse('2027-01-15T05:00:00Z'),
        earlyBirdAdultCents: 2000, earlyBirdChildCents: 1500, couponEnabled: true, ticketsEnabled: true };
    const registrationPath = `/tickets/${'a'.repeat(48)}`;
    const previous = { ...selection, registrantName: 'Existing', registrantEmail: 'old@example.com' };
    const storage = new Map([['checkout-test', JSON.stringify({
        request: previous, config: { ...pricing, couponEnabled: true, ticketsEnabled: true }, registrationPath
    })]]);
    const page = await setupPage([
        { ok: true, body: { state: 'pending', environment: 'production' } },
    ], storage, settings);
    assert.equal(page.total.textContent, '$128.46');
    assert.equal(page.adults.disabled, true);
    assert.equal(page.button.disabled, true);
    assert.match(page.status.textContent, /cannot be canceled automatically/);
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.requests.length, 0);
    assert.equal(page.redirect(), undefined);
});

test('registration shows exact live total, rejects invalid amounts, and preserves retry key across reloads', async () => {
    const page = await setupPage([{ ok: false, body: { rejected: false } }]);
    assert.equal(page.total.textContent, '$112.34');
    page.donation.value = '12.345';
    page.donation.change();
    assert.equal(page.button.disabled, true);
    page.donation.value = '12.34';
    page.donation.change();
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.adults.disabled, true);
    const reload = await setupPage([{ ok: true, body: { url: 'https://square.link/u/example',
        orderId: 'order-123', amountCents: 11234, environment: 'production', cancelToken: 'signed-token' } }], page.storage);
    await reload.form.submit({ preventDefault() {} });
    assert.deepEqual(page.requests[0], reload.requests[0]);
    assert.equal(reload.redirect(), 'https://square.link/u/example');
    assert.equal(reload.adults.disabled, true);
    assert.equal(reload.storage.size, 1);
});

test('buyers can edit their selection only after the previous Square link is canceled', async () => {
    const previous = { ...selection, idempotencyKey: '11111111-1111-4111-8111-111111111111' };
    const storage = new Map([['checkout-test', JSON.stringify({ request: previous, config: pricing, cancelToken: 'signed-token' })]]);
    const page = await setupPage([
        { ok: true, body: { cancelled: true } },
        { ok: true, body: { url: 'https://square.link/u/new', orderId: 'new-order',
            amountCents: 4200, environment: 'production', cancelToken: 'new-signed-token' } }
    ], storage);
    assert.equal(page.cancelRequests.length, 1);
    assert.deepEqual(page.cancelRequests[0], { cancelToken: 'signed-token' });
    assert.equal(storage.size, 0);
    assert.equal(page.adults.disabled, false);
    assert.match(page.status.textContent, /checkout canceled/);
    page.adults.value = '1';
    page.children.value = '1';
    page.donation.value = '0';
    page.adults.change();
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.requests[0].adults, 1);
    assert.equal(page.requests[0].children, 1);
    assert.notEqual(page.requests[0].idempotencyKey, previous.idempotencyKey);
    assert.equal(page.redirect(), 'https://square.link/u/new');
});

test('canceled individual coupon checkout informs the buyer that the code remains reserved', async () => {
    const settings = { ...pricing, adultCents: 2500, childCents: 2000, ticketPricingVersion: 2,
        feePercent: 5, earlyBirdCode: 'Early Bird', earlyBirdDeadline: Date.parse('2027-01-15T05:00:00Z'),
        earlyBirdAdultCents: 2000, earlyBirdChildCents: 1500, couponEnabled: true, ticketsEnabled: true };
    const previous = { ...selection, couponCode: 'OCOA-ABCDEF0123456789ABCDEF01',
        registrantName: 'Test', registrantEmail: 'test@example.com' };
    const storage = new Map([['checkout-test', JSON.stringify({ request: previous, config: settings, cancelToken: 'signed-token' })]]);
    const page = await setupPage([{ ok: true, body: { cancelled: true, individualCouponHeld: true } }], storage, settings);
    assert.equal(page.coupon.value, '');
    assert.equal(page.total.textContent, '$128.46');
    assert.match(page.status.textContent, /remains reserved for organizer review/);
    assert.equal(page.adults.disabled, false);
});

test('a failed Square cancellation keeps the fields locked and does not create another checkout', async () => {
    const previous = { ...selection, idempotencyKey: '11111111-1111-4111-8111-111111111111' };
    const storage = new Map([['checkout-test', JSON.stringify({ request: previous, config: pricing, cancelToken: 'signed-token' })]]);
    const page = await setupPage([{ ok: false, body: { error: 'Square reports the previous checkout was paid.' } }], storage);
    assert.equal(page.adults.disabled, true);
    assert.equal(page.button.disabled, true);
    assert.match(page.status.textContent, /previous checkout was paid/);
    assert.equal(page.requests.length, 0);
    assert.equal(storage.size, 1);
});

test('coupon UI keeps donation payable, requires contact and confirms a free order without redirecting', async () => {
    const page = await setupPage([
        { ok: true, body: { valid: true, remainingTickets: 100 } },
        { ok: true, body: { registered: true, orderId: 'free-order', amountCents: 0, environment: 'production' } }
    ], new Map(), { ...pricing, couponEnabled: true });
    page.coupon.value = 'GalaFreeAdmission';
    await page.apply.click();
    assert.match(page.alerts[0], /The coupon successfully applied/);
    assert.match(page.couponStatus.textContent, /Coupon successfully applied! Complete the steps below to finish your purchase\./);
    assert.equal(page.total.textContent, '$12.34');
    assert.equal(page.button.disabled, true);
    page.name.value = 'Test Registration';
    page.email.value = 'test@example.com';
    page.name.change();
    assert.equal(page.button.disabled, false);
    page.donation.value = '0';
    page.donation.change();
    assert.equal(page.total.textContent, '$0.00');
    assert.match(page.button.innerHTML, /Confirm free registration/);
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.requests[1].couponCode, 'GalaFreeAdmission');
    assert.equal(page.confirmation.hidden, false);
    assert.equal(page.couponStatus.textContent, '');
    assert.match(page.confirmation.textContent, /free-order/);
    assert.equal(page.redirect(), undefined);
    assert.equal(page.button.disabled, true);
    assert.equal(page.coupon.disabled, true);
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.requests.length, 2);
    const reload = await setupPage([], page.storage, { ...pricing, couponEnabled: true });
    assert.equal(reload.couponStatus.textContent, '');
    assert.equal(reload.coupon.value, '');
    assert.equal(reload.total.textContent, '$112.34');
    assert.equal(reload.requests.length, 0);
});

test('editing the applied coupon restores ticket prices and invalid coupons never apply a discount', async () => {
    const page = await setupPage([
        { ok: true, body: { valid: true, remainingTickets: 5 } },
        { ok: false, body: { error: 'This coupon code is not valid.', code: 'INVALID_COUPON' } },
        { ok: true, body: { valid: true, remainingTickets: 101 } },
        { ok: false, body: { error: 'Unable to check coupon availability. Please retry.' } },
        { ok: true, body: { valid: true, remainingTickets: 5 } }
    ], new Map(), { ...pricing, couponEnabled: true });
    page.coupon.value = 'GalaFreeAdmission';
    await page.apply.click();
    assert.equal(page.total.textContent, '$12.34');
    page.coupon.value = 'wrong';
    page.coupon.change();
    assert.equal(page.total.textContent, '$112.34');
    await page.apply.click();
    assert.equal(page.total.textContent, '$112.34');
    assert.match(page.alerts[1], /Invalid coupon/);
    assert.match(page.couponStatus.textContent, /Invalid coupon/);
    assert.equal(page.couponStatus.className, 'ticket-validation');
    page.coupon.value = 'GalaFreeAdmission';
    page.coupon.change();
    assert.equal(page.couponStatus.className, '');
    await page.apply.click();
    assert.equal(page.total.textContent, '$112.34');
    assert.match(page.couponStatus.textContent, /Invalid coupon response/);
    assert.match(page.alerts[2], /Invalid coupon response/);
    await page.apply.click();
    assert.match(page.alerts[3], /Unable to check coupon availability/);
    assert.equal(page.total.textContent, '$112.34');
    await page.apply.click();
    assert.equal(page.couponStatus.className, 'ticket-validation');
    assert.match(page.couponStatus.textContent, /Coupon successfully applied!/);
});

test('registration rejects wrong totals/URLs and allows a fresh selection after a definitive rejection', async () => {
    for (const body of [
        { url: 'https://square.link/u/example', amountCents: 1, orderId: 'order-123', environment: 'production' },
        { url: 'https://other.example/', amountCents: 11234, orderId: 'order-123', environment: 'production' }
    ]) {
        const page = await setupPage([{ ok: true, body }]);
        await page.form.submit({ preventDefault() {} });
        assert.equal(page.redirect(), undefined);
        assert.equal(page.adults.disabled, true);
    }
    const page = await setupPage([{ ok: false, body: { rejected: true } }]);
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.adults.disabled, false);
    assert.equal(page.storage.size, 0);
    assert.match(page.status.textContent, /rejected/);
});

test('an older sandbox tab requires review before sending a live checkout request', async () => {
    const page = await setupPage([{ ok: true, body: { url: 'https://square.link/u/example',
        orderId: 'order-123', amountCents: 11234, environment: 'production', cancelToken: 'signed-token' } }],
    new Map(), { ...pricing, environment: 'sandbox' });
    page.setEnvironment('production');
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.requests.length, 0);
    assert.equal(page.redirect(), undefined);
    assert.match(page.status.textContent, /now accepts real payments/);
    assert.equal(page.adults.disabled, false);
    assert.equal(page.total.textContent, '$112.34');
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.requests.length, 1);
    assert.equal(page.redirect(), 'https://square.link/u/example');
});

test('a checkout from another payment environment remains locked', async () => {
    const previousKey = '8e2c47c4-a188-4e70-958c-fb7dd9426529';
    const storage = new Map([['checkout-test', JSON.stringify({
        request: { ...selection, idempotencyKey: previousKey }, config: { ...pricing, environment: 'sandbox' }
    })]]);
    const page = await setupPage([], storage);
    assert.equal(page.button.disabled, true);
    assert.equal(page.adults.disabled, true);
    assert.equal(page.total.textContent, '$112.34');
    assert.equal(storage.size, 1);
    assert.match(page.status.textContent, /Payment environment changed/);
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.requests.length, 0);
    assert.equal(page.redirect(), undefined);
});

test('QR registrations require contact for paid orders, retain the booking link and restore contact on retry', async () => {
    const settings = { ...pricing, environment: 'sandbox', couponEnabled: true, ticketsEnabled: true };
    const registrationPath = `/tickets/${'a'.repeat(48)}`;
    const body = { url: 'https://sandbox.square.link/u/example', orderId: 'order-123', amountCents: 11234,
        environment: 'sandbox', registrationPath, ticketStatus: 'pending', cancelToken: 'signed-token' };
    const page = await setupPage([{ ok: true, body }], new Map(), settings);
    assert.equal(page.button.disabled, true);
    page.name.value = 'QR Test Registration';
    page.email.value = 'qr@example.com';
    page.name.change();
    assert.equal(page.button.disabled, false);
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.requests[0].registrantName, 'QR Test Registration');
    assert.equal(page.requests[0].registrantEmail, 'qr@example.com');
    assert.equal(page.booking.href, registrationPath);
    assert.equal(page.redirect(), body.url);
    const reload = await setupPage([
        { ok: true, body: { state: 'pending', environment: 'sandbox' } },
        { ok: true, body: { cancelled: true } }
    ], page.storage, settings);
    assert.equal(reload.name.value, 'QR Test Registration');
    assert.equal(reload.email.value, 'qr@example.com');
    assert.equal(reload.booking.hidden, true);
    assert.equal(reload.adults.disabled, false);
    assert.equal(reload.cancelRequests[0].cancelToken, 'signed-token');
});

test('a ticket checkout without a cancellation token stays locked for organizer review', async () => {
    const settings = { ...pricing, ticketsEnabled: true };
    const registrationPath = `/tickets/${'e'.repeat(48)}`;
    const page = await setupPage([{ ok: true, body: { url: 'https://square.link/u/legacy',
        orderId: 'legacy-order', amountCents: 11234, environment: 'production',
        registrationPath, ticketStatus: 'pending' } }], new Map(), settings);
    page.name.value = 'Legacy Registration';
    page.email.value = 'legacy@example.com';
    page.name.change();
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.redirect(), undefined);
    assert.equal(page.adults.disabled, true);
    assert.equal(page.button.disabled, true);
    assert.match(page.status.textContent, /cannot be canceled automatically/);
    const saved = JSON.parse(page.storage.get('checkout-test'));
    assert.equal(saved.cancelToken, undefined);
    assert.equal(saved.awaitingResponse, false);
});

test('confirmed registrations return to a fresh form, including browser back, without creating another purchase', async () => {
    const settings = { ...pricing, couponEnabled: true, ticketsEnabled: true };
    const registrationPath = `/tickets/${'c'.repeat(48)}`;
    for (const state of ['free', 'paid']) {
        const storage = new Map([['checkout-test', JSON.stringify({
            request: { ...selection, couponCode: 'GalaFreeAdmission', donationCents: 0,
                registrantName: 'Completed Registration', registrantEmail: 'completed@example.com' },
            config: settings, registrationPath
        })]]);
        const responses = [
            { ok: true, body: { state: 'pending', environment: 'production' } },
            { ok: true, body: { state, environment: 'production' } }
        ];
        const page = await setupPage(responses, storage, settings);
        assert.equal(page.adults.disabled, true);
        assert.equal(page.booking.hidden, false);
        await page.pageshow({ persisted: true });
        assert.equal(page.adults.disabled, false);
        assert.equal(page.coupon.disabled, false);
        assert.equal(page.coupon.value, '');
        assert.equal(page.name.value, '');
        assert.equal(page.email.value, '');
        assert.equal(page.total.textContent, '$112.34');
        assert.equal(page.button.disabled, true);
        assert.equal(page.booking.hidden, true);
        assert.equal(page.storage.size, 0);
        assert.equal(page.requests.length, 0);
        assert.equal(page.lookups.length, 2);
    }
});

test('unconfirmed registration lookups preserve recovery and never enable a new purchase on verification failure', async () => {
    const settings = { ...pricing, couponEnabled: true, ticketsEnabled: true };
    const registrationPath = `/tickets/${'d'.repeat(48)}`;
    for (const response of [
        { ok: false, body: { error: 'Temporary failure' } },
        { ok: true, body: { state: 'paid', environment: 'sandbox' } }
    ]) {
        const storage = new Map([['checkout-test', JSON.stringify({
            request: { ...selection, registrantName: 'Pending Registration', registrantEmail: 'pending@example.com' },
            config: settings, registrationPath
        })]]);
        const page = await setupPage([response], storage, settings);
        assert.equal(page.storage.size, 1);
        assert.equal(page.button.disabled, true);
        assert.equal(page.requests.length, 0);
        assert.match(page.status.textContent, /Unable to verify previous registration|Invalid previous registration status/);
    }
});

test('free QR registration opens its ticket page and rejects unsafe booking links', async () => {
    const settings = { ...pricing, environment: 'sandbox', couponEnabled: true, ticketsEnabled: true };
    const registrationPath = `/tickets/${'b'.repeat(48)}`;
    const page = await setupPage([
        { ok: true, body: { valid: true, remainingTickets: 100 } },
        { ok: true, body: { registered: true, orderId: 'free-order', amountCents: 0,
            environment: 'sandbox', registrationPath, ticketStatus: 'free' } }
    ], new Map(), settings);
    page.coupon.value = 'GalaFreeAdmission';
    await page.apply.click();
    page.name.value = 'QR Test';
    page.email.value = 'qr@example.com';
    page.donation.value = '0';
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.redirect(), registrationPath);
    const reload = await setupPage([{ ok: true, body: { state: 'free', environment: 'sandbox' } }], page.storage, settings);
    assert.equal(reload.storage.size, 0);
    assert.equal(reload.coupon.value, '');
    assert.equal(reload.adults.disabled, false);
    assert.equal(reload.requests.length, 0);
    for (const unsafe of ['https://other.example/tickets/' + 'b'.repeat(48), '//other.example', '/tickets/short']) {
        const rejected = await setupPage([{ ok: true, body: { orderId: 'paid-order', amountCents: 11234,
            environment: 'sandbox', registrationPath: unsafe, ticketStatus: 'paid' } }], new Map(), settings);
        rejected.name.value = 'QR Test';
        rejected.email.value = 'qr@example.com';
        await rejected.form.submit({ preventDefault() {} });
        assert.equal(rejected.redirect(), undefined);
        assert.equal(rejected.booking.hidden, true);
    }
});

test('changing ticket features requires review before creating or resuming checkout', async () => {
    const settings = { ...pricing, environment: 'sandbox', couponEnabled: true };
    const page = await setupPage([], new Map(), settings);
    page.setTicketsEnabled(true);
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.requests.length, 0);
    assert.match(page.status.textContent, /registration has changed/);
    assert.equal(page.button.disabled, true);
    const storage = new Map([['checkout-test', JSON.stringify({ request: selection, config: settings })]]);
    const reload = await setupPage([], storage, { ...settings, ticketsEnabled: true });
    assert.equal(reload.requests.length, 0);
    assert.equal(storage.size, 1);
    assert.equal(reload.adults.disabled, true);
    assert.match(reload.status.textContent, /no cancellation token/);
});
