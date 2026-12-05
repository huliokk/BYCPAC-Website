'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { livePricing, validSelection, createPaymentLink } = require('./ticket-order');
const { CouponStore } = require('./coupon-store');
const { couponCode, registerWithCoupon } = require('./coupon-registration');

const files = new Set(['index.html', 'script.js', 'style.css', 'apparel.html', 'apparel.js', 'ticket-checkout.js']);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' };

function loadConfig(env) {
    if (!['sandbox', 'production'].includes(env.SQUARE_ENVIRONMENT)) {
        throw new Error('Set SQUARE_ENVIRONMENT to sandbox or production.');
    }
    if (!env.SQUARE_ACCESS_TOKEN || !env.SQUARE_LOCATION_ID) {
        throw new Error('Set SQUARE_ACCESS_TOKEN and SQUARE_LOCATION_ID in the server environment.');
    }
    if (!env.PUBLIC_BASE_URL) throw new Error('Set PUBLIC_BASE_URL to the website origin.');
    const url = new URL(env.PUBLIC_BASE_URL);
    const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
        (url.protocol !== 'https:' && !(env.SQUARE_ENVIRONMENT === 'sandbox' && local))) {
        throw new Error('PUBLIC_BASE_URL must be an HTTPS origin; local HTTP is allowed only for sandbox.');
    }
    const port = Number(env.PORT || 4000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
    return { environment: env.SQUARE_ENVIRONMENT, accessToken: env.SQUARE_ACCESS_TOKEN,
        locationId: env.SQUARE_LOCATION_ID, publicOrigin: url.origin, port,
        couponDatabaseUrl: env.COUPON_DATABASE_URL,
        listenHost: local ? '127.0.0.1' : '0.0.0.0' };
}

function createServer(config, squareFetch = fetch, couponStore) {
    let requestCount = 0;
    let windowStart = Date.now();
    let inFlight = 0;
    const server = http.createServer(async (req, res) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        res.setHeader('X-Frame-Options', 'DENY');
        if (config.environment === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
        function json(code, body) {
            res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(body));
        }
        let url;
        try {
            url = new URL(req.url, config.publicOrigin);
        } catch {
            return json(400, { error: 'Invalid request address.' });
        }
        if (req.method === 'GET' && url.pathname === '/health') return json(200, { status: 'ok' });
        if (req.method === 'GET' && url.pathname === '/api/checkout-config') {
            return json(200, { ticketPricingVersion: 1, ...livePricing, environment: config.environment,
                ...(couponStore ? { couponEnabled: true } : {}) });
        }
        if (req.method === 'POST' && ['/api/payment-link', '/api/coupon-check'].includes(url.pathname)) {
            if (req.headers.origin !== config.publicOrigin ||
                !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) {
                return json(403, { error: 'Invalid request origin or content type.', rejected: true });
            }
            if (Date.now() - windowStart >= 60000) {
                windowStart = Date.now();
                requestCount = 0;
            }
            if (++requestCount > 60 || inFlight >= 5) {
                res.setHeader('Retry-After', '60');
                return json(429, { error: 'Checkout is busy. Please wait a minute and retry.', rejected: false });
            }
            if (Number(req.headers['content-length']) > 2048) {
                return json(413, { error: 'Request is too large.', rejected: true });
            }
            let input;
            try {
                let size = 0;
                const chunks = [];
                for await (const chunk of req) {
                    size += chunk.length;
                    if (size > 2048) return json(413, { error: 'Request is too large.', rejected: true });
                    chunks.push(chunk);
                }
                input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch (error) {
                if (!(error instanceof SyntaxError)) console.error('Unable to read checkout request:', error.code || error.name);
                return json(400, { error: 'Invalid checkout request.', rejected: true });
            }
            if (url.pathname === '/api/coupon-check') {
                if (!couponStore) return json(503, { error: 'Coupons are not available. Contact the organizer.', rejected: true });
                if (!input || input.couponCode !== couponCode) {
                    return json(400, { error: 'This coupon code is not valid.', rejected: true });
                }
                try {
                    const remainingTickets = await couponStore.remaining(`${config.environment}:${config.locationId}:2027-gala`);
                    return json(200, { valid: true, remainingTickets });
                } catch (error) {
                    console.error('Unable to check coupon availability:', error.code || error.name);
                    return json(503, { error: 'Unable to check coupon availability. Please retry.', rejected: false });
                }
            }
            if (!validSelection(input, livePricing)) {
                return json(400, { error: 'Select 1–10 tickets and a donation from $0 to $500.', rejected: true });
            }
            inFlight++;
            try {
                return json(200, input.couponCode !== undefined && input.couponCode !== ''
                    ? await registerWithCoupon(config, input, couponStore, squareFetch)
                    : await createPaymentLink(config, input, livePricing, squareFetch));
            } catch (error) {
                console.error('Checkout creation failed:', error.name);
                if (error.rejected === true && error.status) {
                    return json(error.status, { error: error.message, rejected: true });
                }
                return json(502, { error: 'Unable to confirm checkout creation. Retry the same selection or contact the organizer.',
                    rejected: error.rejected === true });
            } finally {
                inFlight--;
            }
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
            const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
            if (!files.has(name) && !/^assets\/[a-zA-Z0-9_-]+\.(jpg|jpeg|png)$/i.test(name)) {
                return json(404, { error: 'Not found.' });
            }
            try {
                const data = await fs.readFile(path.join(__dirname, name));
                res.writeHead(200, { 'Content-Type': types[path.extname(name).toLowerCase()], 'Cache-Control': 'no-cache' });
                return res.end(req.method === 'HEAD' ? undefined : data);
            } catch (error) {
                if (error.code !== 'ENOENT') console.error('Unable to load website file:', error.code || error.name);
                return json(error.code === 'ENOENT' ? 404 : 500, { error: 'Unable to load file.' });
            }
        }
        return json(404, { error: 'Not found.' });
    });
    server.requestTimeout = 30000;
    server.headersTimeout = 15000;
    return server;
}

async function start() {
    let config;
    try {
        config = loadConfig(process.env);
    } catch (error) {
        console.error(`Checkout server configuration error: ${error.message}`);
        process.exit(1);
    }
    let couponStore;
    if (config.couponDatabaseUrl) {
        couponStore = new CouponStore(config.couponDatabaseUrl);
        try {
            await couponStore.initialize(`${config.environment}:${config.locationId}:2027-gala`);
        } catch (error) {
            console.error('Coupon database setup failed:', error.code || error.name);
            await couponStore.close();
            process.exit(1);
        }
    }
    const server = createServer(config, fetch, couponStore);
    server.on('error', error => {
        console.error('Checkout server could not start:', error.code);
        process.exit(1);
    });
    server.listen(config.port, config.listenHost, () => {
        console.log(`${config.environment === 'production' ? 'LIVE PAYMENTS' : 'Sandbox only'}: ${config.publicOrigin}/#events`);
    });
    process.on('SIGTERM', () => server.close(async () => {
        if (couponStore) await couponStore.close();
        process.exit(0);
    }));
}

if (require.main === module) start().catch(error => {
    console.error('Checkout startup failed:', error.code || error.name);
    process.exit(1);
});

module.exports = { createServer, loadConfig };
