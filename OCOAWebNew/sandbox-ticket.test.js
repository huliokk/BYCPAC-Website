'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

async function setup(paymentResponses, ticketPricingVersion = 5, emailEnabled = true, emailResult = { sent: true }) {
    const form = { addEventListener: (event, handler) => { form.submit = handler; } };
    const button = { disabled: true };
    const status = { textContent: '' };
    const input = value => ({ value, disabled: false, addEventListener(event, handler) { this.change = handler; } });
    const adult = input('1');
    const child = input('0');
    const donation = input('0');
    const selectionError = { textContent: '' };
    const total = { textContent: '' };
    const receipt = { hidden: true };
    const email = { disabled: true };
    const emailForm = { addEventListener(event, handler) { this.submit = handler; } };
    const buyerEmail = { value: 'buyer@example.test' };
    const emailStatus = { textContent: '' };
    const connect = { disabled: true, addEventListener(event, handler) { this.click = handler; } };
    const gmailStatus = { textContent: '' };
    const print = { addEventListener(event, handler) { this.click = handler; } };
    const elements = {
        paymentForm: form, payButton: button, paymentStatus: status, adultQuantity: adult, childQuantity: child,
        donationAmountTicket: donation, selectionError,
        ticketTotal: total, sandboxReceipt: receipt, emailReceipt: email, receiptEmailForm: emailForm,
        buyerEmail, emailStatus, printReceipt: print, connectGmail: connect, gmailStatus,
        receiptPaymentId: {}, receiptAdults: {}, receiptChildren: {}, receiptDonation: {}, receiptTotal: {}
    };
    const requests = [];
    const emailRequests = [];
    const verification = [];
    let tokens = 0;
    let keys = 0;
    let printed = false;
    let redirected;
    const card = {
        attach: async () => {},
        tokenize: async details => { verification.push(details.amount); return { status: 'OK', token: `token-${++tokens}` }; }
    };
    const context = {
        document: { getElementById: id => elements[id] },
        window: { Square: { payments: () => ({ card: async () => card }) }, print: () => { printed = true; }, location: { assign(url) { redirected = url; } } },
        URL,
        crypto: { randomUUID: () => `8e2c47c4-a188-4e70-958c-fb7dd942652${++keys}` },
        fetch: async (url, options) => {
            if (url === '/api/sandbox-config') return { ok: true, json: async () => ({ applicationId: 'app', locationId: 'location', ticketPricingVersion, emailEnabled, emailAuthAvailable: true }) };
            if (url === '/api/gmail-connect') return { ok: true, json: async () => ({ authorizationUrl: 'https://accounts.google.com/example' }) };
            if (url === '/api/sandbox-receipt-email') {
                emailRequests.push(JSON.parse(options.body));
                return { ok: emailResult.sent === true, json: async () => emailResult };
            }
            requests.push(JSON.parse(options.body));
            const result = paymentResponses.shift();
            if (result.status === 'COMPLETED' && !result.receipt) {
                const { adults, children, donationCents } = requests[requests.length - 1];
                result.receipt = { paymentId: 'payment-123', adults, children, donationCents, amountCents: adults * 3000 + children * 1500 + donationCents };
            }
            return { ok: result.status === 'COMPLETED', json: async () => result };
        },
        console
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('./sandbox-ticket.js'), 'utf8'), context);
    await new Promise(resolve => setImmediate(resolve));
    return { form, button, status, adult, child, donation, selectionError, total, receipt, email, emailForm, emailStatus, emailRequests, connect, gmailStatus, print, elements, requests, verification, tokenCount: () => tokens, wasPrinted: () => printed, redirect: () => redirected };
}

test('requires a server with matching ticket pricing before enabling payment', async () => {
    const page = await setup([], 0);
    assert.equal(page.button.disabled, true);
    assert.match(page.status.textContent, /Restart/);
});

test('retries uncertain payment using the same token and idempotency key', async () => {
    const page = await setup([{ rejected: false }, { status: 'COMPLETED' }]);
    assert.equal(page.button.disabled, false);
    page.donation.value = '5.25';
    page.donation.change();
    await page.form.submit({ preventDefault() {} });
    assert.match(page.status.textContent, /uncertain/);
    assert.equal(page.adult.disabled, true);
    assert.equal(page.child.disabled, true);
    assert.equal(page.donation.disabled, true);
    await page.form.submit({ preventDefault() {} });
    assert.deepEqual(page.requests[0], page.requests[1]);
    assert.equal(page.requests[0].donationCents, 525);
    assert.equal(page.tokenCount(), 1);
    assert.match(page.status.textContent, /completed/);
    assert.equal(page.button.disabled, true);
});

test('calculates the mixed total and uses it for verification and payment', async () => {
    const page = await setup([{ status: 'COMPLETED' }]);
    page.adult.value = '2';
    page.child.value = '3';
    page.child.change();
    assert.equal(page.total.textContent, '$105.00');
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.verification[0], '105.00');
    assert.equal(page.requests[0].adults, 2);
    assert.equal(page.requests[0].children, 3);
    assert.equal(page.receipt.hidden, false);
    assert.equal(page.elements.receiptPaymentId.textContent, 'payment-123');
    assert.equal(page.elements.receiptAdults.textContent, 2);
    assert.equal(page.elements.receiptChildren.textContent, 3);
    assert.equal(page.elements.receiptDonation.textContent, '$0.00');
    assert.equal(page.elements.receiptTotal.textContent, '$105.00');
    assert.equal(page.email.disabled, false);
    assert.equal(page.emailRequests.length, 0);
    await page.emailForm.submit({ preventDefault() {} });
    assert.deepEqual(page.emailRequests[0], { paymentId: 'payment-123', email: 'buyer@example.test' });
    assert.match(page.emailStatus.textContent, /accepted for delivery/);
    page.print.click();
    assert.equal(page.wasPrinted(), true);
});

test('reports unavailable and unconfirmed email without claiming it was sent', async () => {
    const disabled = await setup([{ status: 'COMPLETED' }], 5, false);
    await disabled.form.submit({ preventDefault() {} });
    assert.equal(disabled.email.disabled, true);
    assert.match(disabled.emailStatus.textContent, /not connected/);
    const failed = await setup([{ status: 'COMPLETED' }], 5, true, { error: 'failed' });
    await failed.form.submit({ preventDefault() {} });
    await failed.emailForm.submit({ preventDefault() {} });
    assert.match(failed.emailStatus.textContent, /Could not confirm/);
    assert.equal(failed.email.disabled, false);
});

test('opens Google sign-in when email is not connected', async () => {
    const page = await setup([], 5, false);
    assert.equal(page.connect.disabled, false);
    await page.connect.click();
    assert.equal(page.redirect(), 'https://accounts.google.com/example');
});

test('adds an optional donation exactly and includes it in the receipt', async () => {
    const page = await setup([{ status: 'COMPLETED' }]);
    page.adult.value = '2';
    page.child.value = '1';
    page.donation.value = '12.34';
    page.donation.change();
    assert.equal(page.total.textContent, '$87.34');
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.verification[0], '87.34');
    assert.equal(page.requests[0].donationCents, 1234);
    assert.equal(page.elements.receiptDonation.textContent, '$12.34');
    assert.equal(page.elements.receiptTotal.textContent, '$87.34');
});

test('validates donation precision and maximum', async () => {
    const page = await setup([]);
    for (const [value, expected] of [['', '$30.00'], ['0.01', '$30.01'], ['500', '$530.00'], ['500.00', '$530.00']]) {
        page.donation.value = value;
        page.donation.change();
        assert.equal(page.total.textContent, expected);
        assert.equal(page.button.disabled, false);
    }
    for (const value of ['500.01', '-1', '1.001', 'text', '1e2']) {
        page.donation.value = value;
        page.donation.change();
        assert.equal(page.button.disabled, true);
        assert.equal(page.total.textContent, '—');
        assert.match(page.selectionError.textContent, /\$500/);
    }
});

test('disables payment for invalid quantities', async () => {
    const page = await setup([]);
    for (const [adults, children] of [['0', '0'], ['10', '1'], ['-1', '2'], ['1.5', '0'], ['', '1']]) {
        page.adult.value = adults;
        page.child.value = children;
        page.adult.change();
        assert.equal(page.button.disabled, true);
        assert.equal(page.total.textContent, '—');
    }
    assert.equal(page.requests.length, 0);
});

test('does not show a receipt if the returned total does not match the purchase', async () => {
    const page = await setup([{ status: 'COMPLETED', receipt: { paymentId: 'payment-123', adults: 1, children: 0, donationCents: 0, amountCents: 1500 } }]);
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.receipt.hidden, true);
    assert.match(page.status.textContent, /uncertain/);
    assert.equal(page.adult.disabled, true);
});

test('a rejected payment allows a fresh card token', async () => {
    const page = await setup([{ rejected: true }, { status: 'COMPLETED' }]);
    await page.form.submit({ preventDefault() {} });
    assert.match(page.status.textContent, /rejected/);
    assert.equal(page.receipt.hidden, true);
    await page.form.submit({ preventDefault() {} });
    assert.equal(page.tokenCount(), 2);
    assert.notEqual(page.requests[0].sourceId, page.requests[1].sourceId);
    assert.notEqual(page.requests[0].idempotencyKey, page.requests[1].idempotencyKey);
});
