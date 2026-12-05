'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createGmailSender } = require('./gmail-oauth');
const { sandboxPricing, validSelection, createPaymentLink } = require('./ticket-order');

const files = new Set([
    'index.html', 'script.js', 'style.css', 'apparel.html', 'apparel.js',
    'sandbox-ticket.html', 'sandbox-ticket.js', 'sandbox-hosted.js', 'ticket-checkout.js'
]);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png' };

function createServer(config, squareFetch = fetch, mailer = null) {
    function json(res, code, body) {
        res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(JSON.stringify(body));
    }

    return http.createServer(async (req, res) => {
        const port = req.socket.localPort;
        const validHosts = [`localhost:${port}`, `127.0.0.1:${port}`];
        if (!validHosts.includes(req.headers.host)) {
            return json(res, 403, { error: 'Invalid host.' });
        }
        const url = new URL(req.url, `http://${req.headers.host}`);
        if (req.method === 'GET' && url.pathname === '/api/sandbox-hosted-config') {
            return json(res, 200, { ticketPricingVersion: 1, ...sandboxPricing, environment: 'sandbox' });
        }
        if (req.method === 'GET' && url.pathname === '/api/sandbox-config') {
            return json(res, 200, {
                applicationId: config.applicationId, locationId: config.locationId,
                ticketPricingVersion: 5, emailEnabled: Boolean(mailer && mailer.ready()),
                emailAuthAvailable: Boolean(mailer)
            });
        }
        if (req.method === 'GET' && url.pathname === '/api/gmail-callback') {
            if (!mailer || req.headers.host !== `127.0.0.1:${port}`) return json(res, 400, { error: 'Invalid sign-in callback.' });
            try {
                await mailer.complete(url.searchParams.get('state'), url.searchParams.get('code'), port);
                res.writeHead(303, { Location: `http://localhost:${port}/#events`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
                return res.end();
            } catch (error) {
                console.error('Google sign-in failed:', error.code || error.name);
                res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
                return res.end('Google sign-in failed. Check the configured sender account, Gmail API, OAuth consent, and test-user settings. Then return to the event page and try again.');
            }
        }
        if (req.method === 'POST' && ['/api/sandbox-payment', '/api/sandbox-receipt-email', '/api/gmail-connect', '/api/sandbox-payment-link'].includes(url.pathname)) {
            if (req.headers.origin !== `http://${req.headers.host}` || req.headers['content-type'] !== 'application/json') {
                return json(res, 403, { error: 'Invalid request origin or content type.', rejected: true });
            }
            let body = '';
            let input;
            try {
                for await (const chunk of req) {
                    body += chunk;
                    if (body.length > 8192) return json(res, 413, { error: 'Request too large.', rejected: true });
                }
                input = JSON.parse(body);
            } catch (error) {
                if (error instanceof SyntaxError) return json(res, 400, { error: 'Invalid JSON.', rejected: true });
                console.error('Unable to read payment request:', error.message);
                return json(res, 400, { error: 'Unable to read payment request.', rejected: true });
            }
            if (url.pathname === '/api/gmail-connect') {
                if (!mailer) return json(res, 503, { error: 'Google sign-in is not configured.' });
                try {
                    return json(res, 200, { authorizationUrl: await mailer.start(port) });
                } catch (error) {
                    console.error('Unable to start Google sign-in:', error.message);
                    return json(res, 500, { error: 'Unable to start Google sign-in.' });
                }
            }
            if (url.pathname === '/api/sandbox-receipt-email') {
                if (!mailer || !mailer.ready()) return json(res, 503, { error: 'Google sign-in is required.' });
                if (!input || typeof input.paymentId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.paymentId) ||
                    typeof input.email !== 'string' || input.email.length > 254 ||
                    !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(input.email)) {
                    return json(res, 400, { error: 'Invalid email or payment ID.' });
                }
                try {
                    const response = await squareFetch(`https://connect.squareupsandbox.com/v2/payments/${encodeURIComponent(input.paymentId)}`, {
                        headers: { 'Authorization': `Bearer ${config.accessToken}`, 'Square-Version': '2025-10-16' },
                        signal: AbortSignal.timeout(15000)
                    });
                    if (!response.ok) {
                        console.error(`Square sandbox payment lookup returned HTTP ${response.status}.`);
                        return json(res, 502, { error: 'Could not verify the payment.' });
                    }
                    const result = await response.json();
                    const payment = result.payment;
                    const match = payment && typeof payment.note === 'string'
                        ? /^Sandbox: 2027 Chinese New Year Gala, (\d+) adult and (\d+) child tickets(?:, donation (\d+) cents)? \(test only\)$/.exec(payment.note)
                        : null;
                    const adults = match ? Number(match[1]) : 0;
                    const children = match ? Number(match[2]) : 0;
                    const donationCents = match && match[3] !== undefined ? Number(match[3]) : 0;
                    if (!match || payment.id !== input.paymentId || payment.status !== 'COMPLETED' ||
                        payment.location_id !== config.locationId || adults + children < 1 || adults + children > 10 ||
                        !Number.isSafeInteger(donationCents) || donationCents > 50000 ||
                        !payment.amount_money || payment.amount_money.currency !== 'USD' ||
                        payment.amount_money.amount !== adults * 3000 + children * 1500 + donationCents) {
                        return json(res, 400, { error: 'Payment is not a completed sandbox ticket test.' });
                    }
                    const text = [
                        'Sandbox payment receipt - 2027 Chinese New Year Gala',
                        'January 30, 2027, 2:00-4:00 PM',
                        'Test payment only. No ticket or tax receipt was issued.',
                        `Payment ID: ${payment.id}`,
                        `Adults: ${adults} x $30.00`,
                        `Children: ${children} x $15.00`,
                        `Donation: $${(donationCents / 100).toFixed(2)}`,
                        `Total: $${(payment.amount_money.amount / 100).toFixed(2)}`
                    ].join('\n');
                    const delivery = await mailer.sendMail({
                        from: config.gmailAddress, to: input.email,
                        subject: 'Sandbox payment receipt - 2027 Chinese New Year Gala', text
                    });
                    if (!delivery.accepted || delivery.accepted.length !== 1 || (delivery.rejected && delivery.rejected.length)) {
                        console.error('Gmail did not confirm the recipient.');
                        return json(res, 502, { error: 'Email delivery could not be confirmed.' });
                    }
                    return json(res, 200, { sent: true });
                } catch (error) {
                    console.error('Unable to verify or send sandbox receipt:', error.code || error.name);
                    return json(res, 502, { error: 'Email delivery could not be confirmed.' });
                }
            }
            if (url.pathname === '/api/sandbox-payment-link') {
                if (!validSelection(input, sandboxPricing)) {
                    return json(res, 400, { error: 'Invalid ticket selection or donation.', rejected: true });
                }
                try {
                    return json(res, 200, await createPaymentLink({ ...config, environment: 'sandbox' }, input, sandboxPricing, squareFetch));
                } catch (error) {
                    console.error('Unable to create sandbox checkout:', error.name);
                    return json(res, 502, { error: 'Checkout creation could not be confirmed.', rejected: error.rejected === true });
                }
            }
            if (!input || typeof input.sourceId !== 'string' || !input.sourceId.trim() ||
                    ['CASH', 'EXTERNAL'].includes(input.sourceId) ||
                    input.sourceId.length > 1024 || typeof input.idempotencyKey !== 'string' ||
                    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.idempotencyKey)) {
                return json(res, 400, { error: 'Invalid payment request.', rejected: true });
            }
            const { adults, children, donationCents } = input;
            if (!Number.isInteger(adults) || !Number.isInteger(children) || adults < 0 || children < 0 ||
                    adults + children < 1 || adults + children > 10) {
                return json(res, 400, { error: 'Select between 1 and 10 tickets.', rejected: true });
            }
            if (!Number.isSafeInteger(donationCents) || donationCents < 0 || donationCents > 50000) {
                return json(res, 400, { error: 'Donation must be from 0 to 50000 cents.', rejected: true });
            }
            const amountCents = adults * 3000 + children * 1500 + donationCents;
            try {
                const response = await squareFetch('https://connect.squareupsandbox.com/v2/payments', {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${config.accessToken}`,
                        'Content-Type': 'application/json',
                        'Square-Version': '2025-10-16'
                    },
                    body: JSON.stringify({
                        source_id: input.sourceId,
                        idempotency_key: input.idempotencyKey,
                        amount_money: { amount: amountCents, currency: 'USD' },
                        location_id: config.locationId,
                        autocomplete: true,
                        note: `Sandbox: 2027 Chinese New Year Gala, ${adults} adult and ${children} child tickets, donation ${donationCents} cents (test only)`
                    })
                });
                if (!response.ok) {
                    console.error(`Square sandbox payment returned HTTP ${response.status}.`);
                    const rejected = response.status >= 400 && response.status < 500 && ![408, 409, 429].includes(response.status);
                    return json(res, 502, { error: 'Square could not complete the payment.', rejected });
                }
                const result = await response.json();
                if (result.payment && result.payment.status === 'COMPLETED' && typeof result.payment.id === 'string' && result.payment.id) {
                    return json(res, 200, {
                        status: 'COMPLETED',
                        receipt: { paymentId: result.payment.id, adults, children, donationCents, amountCents }
                    });
                }
                console.error('Square returned an incomplete payment or a payment without an ID.');
                return json(res, 502, { error: 'Payment status is not completed.', rejected: false });
            } catch (error) {
                console.error('Sandbox payment request failed:', error.message);
                return json(res, 502, { error: 'Payment status is uncertain.', rejected: false });
            }
        }
        if (req.method === 'GET') {
            const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
            if (!files.has(name) && !/^assets\/[a-zA-Z0-9_-]+\.(jpg|png)$/i.test(name)) {
                return json(res, 404, { error: 'Not found.' });
            }
            try {
                const data = await fs.readFile(path.join(__dirname, name));
                res.writeHead(200, { 'Content-Type': types[path.extname(name).toLowerCase()], 'X-Content-Type-Options': 'nosniff' });
                return res.end(data);
            } catch (error) {
                if (error.code !== 'ENOENT') console.error('Unable to read site file:', error.message);
                return json(res, error.code === 'ENOENT' ? 404 : 500, { error: 'Unable to load file.' });
            }
        }
        return json(res, 404, { error: 'Not found.' });
    });
}

if (require.main === module) {
    const config = {
        applicationId: process.env.SQUARE_SANDBOX_APPLICATION_ID,
        locationId: process.env.SQUARE_SANDBOX_LOCATION_ID,
        accessToken: process.env.SQUARE_SANDBOX_ACCESS_TOKEN
    };
    if (!config.applicationId || !config.locationId || !config.accessToken) {
        console.error('Set SQUARE_SANDBOX_APPLICATION_ID, SQUARE_SANDBOX_LOCATION_ID, and SQUARE_SANDBOX_ACCESS_TOKEN before starting.');
        process.exit(1);
    }
    config.gmailAddress = process.env.GMAIL_ADDRESS;
    config.googleClientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    config.googleClientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    const emailSettings = [config.gmailAddress, config.googleClientId, config.googleClientSecret];
    if (emailSettings.some(Boolean) && !emailSettings.every(Boolean)) {
        console.error('Set GMAIL_ADDRESS, GOOGLE_OAUTH_CLIENT_ID, and GOOGLE_OAUTH_CLIENT_SECRET to enable Google sign-in.');
        process.exit(1);
    }
    const mailer = config.gmailAddress ? createGmailSender(config) : null;
    createServer(config, fetch, mailer).listen(3000, '127.0.0.1', () => {
        console.log('Sandbox only: http://localhost:3000/');
        if (!mailer) console.log('Email receipts are disabled; configure Google sign-in to enable them.');
        else console.log('Connect the configured Google account from the event page before testing payment.');
    });
}

module.exports = { createServer };
