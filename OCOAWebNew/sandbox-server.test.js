'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('./sandbox-server');

const config = { applicationId: 'sandbox-app', locationId: 'sandbox-location', accessToken: 'secret', gmailAddress: 'sender@example.test' };
const payment = { sourceId: 'test-token', idempotencyKey: '8e2c47c4-a188-4e70-958c-fb7dd9426528', adults: 2, children: 1, donationCents: 0, amount: 1 };

async function withServer(squareFetch, run, mailer = null) {
    const server = createServer(config, squareFetch, mailer);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        await run(base);
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
}

function post(base, body = payment, origin = base, endpoint = 'sandbox-payment') {
    return fetch(`${base}/api/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify(body)
    });
}

test('exposes only public config and serves the checkout', async () => {
    await withServer(() => { throw new Error('unexpected Square call'); }, async base => {
        const configResult = await (await fetch(`${base}/api/sandbox-config`)).json();
        assert.deepEqual(configResult, { applicationId: 'sandbox-app', locationId: 'sandbox-location', ticketPricingVersion: 5, emailEnabled: false, emailAuthAvailable: false });
        assert.equal((await fetch(`${base}/sandbox-ticket.html`)).status, 200);
        assert.equal((await fetch(`${base}/sandbox-server.js`)).status, 404);
    });
});

test('starts Google sign-in only from the local origin and handles its callback', async () => {
    let connected = false;
    const mailer = {
        ready: () => connected,
        start: async () => 'https://accounts.google.com/example',
        complete: async (state, code) => {
            if (state !== 'state' || code !== 'code') throw new Error('Invalid state');
            connected = true;
        }
    };
    await withServer(() => { throw new Error('unexpected Square call'); }, async base => {
        assert.equal((await post(base, {}, 'https://other.example', 'gmail-connect')).status, 403);
        const start = await post(base, {}, base, 'gmail-connect');
        assert.equal((await start.json()).authorizationUrl, 'https://accounts.google.com/example');
        assert.equal((await fetch(`${base}/api/sandbox-config`).then(r => r.json())).emailEnabled, false);
        const callback = await fetch(`${base}/api/gmail-callback?state=state&code=code`, { redirect: 'manual' });
        assert.equal(callback.status, 303);
        assert.equal((await fetch(`${base}/api/sandbox-config`).then(r => r.json())).emailEnabled, true);
    }, mailer);
});

test('emails only verified completed Square sandbox payments', async () => {
        let message;
        let verifiedPayment = {
            id: 'payment-123', status: 'COMPLETED', location_id: config.locationId,
            note: 'Sandbox: 2027 Chinese New Year Gala, 2 adult and 1 child tickets (test only)',
            amount_money: { amount: 7500, currency: 'USD' }
        };
        const mailer = { ready: () => true, sendMail: async input => { message = input; return { accepted: [input.to], rejected: [] }; } };
        await withServer(async (url, options) => {
            assert.equal(url, 'https://connect.squareupsandbox.com/v2/payments/payment-123');
            assert.equal(options.headers.Authorization, 'Bearer secret');
            return new Response(JSON.stringify({ payment: verifiedPayment }));
        }, async base => {
            const request = { paymentId: 'payment-123', email: 'buyer@example.test', amountCents: 1 };
            const response = await post(base, request, base, 'sandbox-receipt-email');
            assert.deepEqual(await response.json(), { sent: true });
            assert.equal(message.to, 'buyer@example.test');
            assert.equal(message.from, config.gmailAddress);
            assert.match(message.text, /Total: \$75\.00/);
            assert.match(message.text, /No ticket or tax receipt was issued/);
            assert.match(message.text, /Donation: \$0\.00/);
            verifiedPayment = { ...verifiedPayment, note: 'Sandbox: 2027 Chinese New Year Gala, 2 adult and 1 child tickets, donation 125 cents (test only)',
                amount_money: { amount: 7625, currency: 'USD' } };
            const donationResponse = await post(base, request, base, 'sandbox-receipt-email');
            assert.deepEqual(await donationResponse.json(), { sent: true });
            assert.match(message.text, /Donation: \$1\.25/);
            assert.match(message.text, /Total: \$76\.25/);
            message = undefined;
            verifiedPayment = { ...verifiedPayment, status: 'PENDING' };
            assert.equal((await post(base, request, base, 'sandbox-receipt-email')).status, 400);
            assert.equal(message, undefined);
            verifiedPayment = { ...verifiedPayment, status: 'COMPLETED', amount_money: { amount: 1, currency: 'USD' } };
            assert.equal((await post(base, request, base, 'sandbox-receipt-email')).status, 400);
            assert.equal(message, undefined);
            assert.equal((await post(base, { ...request, email: 'buyer@example.test,other@example.test' }, base, 'sandbox-receipt-email')).status, 400);
            assert.equal((await post(base, request, 'https://other.example', 'sandbox-receipt-email')).status, 403);
        }, mailer);
});

test('reports unconfigured or failed email delivery', async () => {
        const request = { paymentId: 'payment-123', email: 'buyer@example.test' };
        await withServer(() => { throw new Error('unexpected Square call'); }, async base => {
            assert.equal((await post(base, request, base, 'sandbox-receipt-email')).status, 503);
        });
        const squarePayment = { id: 'payment-123', status: 'COMPLETED', location_id: config.locationId,
            note: 'Sandbox: 2027 Chinese New Year Gala, 1 adult and 0 child tickets (test only)',
            amount_money: { amount: 3000, currency: 'USD' } };
        const mailer = { ready: () => true, sendMail: async () => ({ accepted: [], rejected: ['buyer@example.test'] }) };
        await withServer(async () => new Response(JSON.stringify({ payment: squarePayment })), async base => {
            const response = await post(base, request, base, 'sandbox-receipt-email');
            assert.equal(response.status, 502);
            assert.equal((await response.json()).sent, undefined);
        }, mailer);
});

test('uses the sandbox endpoint and server-calculated total', async () => {
    let request;
    await withServer(async (url, options) => {
        request = { url, options };
        return new Response(JSON.stringify({ payment: { id: 'payment-123', status: 'COMPLETED' } }));
    }, async base => {
        const response = await post(base);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
            status: 'COMPLETED',
            receipt: { paymentId: 'payment-123', adults: 2, children: 1, donationCents: 0, amountCents: 7500 }
        });
        assert.equal(request.url, 'https://connect.squareupsandbox.com/v2/payments');
        const body = JSON.parse(request.options.body);
        assert.deepEqual(body.amount_money, { amount: 7500, currency: 'USD' });
        assert.equal(body.location_id, config.locationId);
        assert.equal(body.source_id, payment.sourceId);
        assert.equal(body.idempotency_key, payment.idempotencyKey);
        assert.match(body.note, /2 adult and 1 child/);
    });
});

test('adds donation cents to the server-calculated total and receipt', async () => {
    let requestBody;
    await withServer(async (url, options) => {
        requestBody = JSON.parse(options.body);
        return new Response(JSON.stringify({ payment: { id: 'payment-123', status: 'COMPLETED' } }));
    }, async base => {
        const response = await post(base, { ...payment, donationCents: 1234 });
        assert.deepEqual((await response.json()).receipt, {
            paymentId: 'payment-123', adults: 2, children: 1, donationCents: 1234, amountCents: 8734
        });
        assert.equal(requestBody.amount_money.amount, 8734);
        assert.match(requestBody.note, /donation 1234 cents/);
        assert.equal((await post(base, { ...payment, donationCents: 50000 })).status, 200);
        assert.equal(requestBody.amount_money.amount, 57500);
    });
});

test('accepts adult-only or child-only maximum purchases', async () => {
    const amounts = [];
    await withServer(async (url, options) => {
        amounts.push(JSON.parse(options.body).amount_money.amount);
        return new Response(JSON.stringify({ payment: { id: 'payment-123', status: 'COMPLETED' } }));
    }, async base => {
        assert.equal((await post(base, { ...payment, adults: 10, children: 0 })).status, 200);
        assert.equal((await post(base, { ...payment, adults: 0, children: 10 })).status, 200);
        assert.deepEqual(amounts, [30000, 15000]);
    });
});

test('rejects invalid requests without calling Square', async () => {
    await withServer(() => { throw new Error('unexpected Square call'); }, async base => {
        assert.equal((await post(base, payment, 'https://other.example')).status, 403);
        assert.equal((await post(base, { ...payment, idempotencyKey: 'bad' })).status, 400);
        assert.equal((await post(base, { ...payment, sourceId: 'CASH' })).status, 400);
        for (const [adults, children] of [[0, 0], [10, 1], [-1, 2], [1.5, 1], ['1', 1], [null, 1]]) {
            assert.equal((await post(base, { ...payment, adults, children })).status, 400);
        }
        for (const donationCents of [-1, 50001, 1.5, '100', null, undefined]) {
            assert.equal((await post(base, { ...payment, donationCents })).status, 400);
        }
    });
});

test('distinguishes rejection from uncertain outcomes', async () => {
    let squareResponse = new Response('{}', { status: 400 });
    await withServer(async () => squareResponse, async base => {
        assert.equal((await (await post(base)).json()).rejected, true);
        squareResponse = new Response('{}', { status: 500 });
        assert.equal((await (await post(base)).json()).rejected, false);
        squareResponse = new Response('invalid json');
        assert.equal((await (await post(base)).json()).rejected, false);
        squareResponse = new Response(JSON.stringify({ payment: { status: 'PENDING' } }));
        assert.equal((await (await post(base)).json()).rejected, false);
        squareResponse = new Response(JSON.stringify({ payment: { status: 'COMPLETED' } }));
        assert.equal((await (await post(base)).json()).rejected, false);
    });
});
