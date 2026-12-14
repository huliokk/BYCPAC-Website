'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { livePricing, earlyBirdPricing, earlyBirdCode, earlyBirdDeadline, isIndividualCoupon, pricingForCoupon, validSelection, createPaymentLink,
    cancelPaymentLink } = require('./ticket-order');
const { CouponStore } = require('./coupon-store');
const { couponCode, registerWithCoupon } = require('./coupon-registration');
const { TicketStore } = require('./ticket-store');
const { TicketService, validSignature, staffCookie, isStaff } = require('./ticket-service');

const files = new Set(['index.html', 'script.js', 'style.css', 'apparel.html', 'apparel.js', 'ticket-checkout.js',
    'tickets.html', 'tickets.js', 'tickets.css', 'coupon-admin.html', 'coupon-admin.js']);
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
    if (env.ENABLE_TICKETS && !['true', 'false'].includes(env.ENABLE_TICKETS)) throw new Error('ENABLE_TICKETS must be true or false.');
    const ticketsEnabled = env.ENABLE_TICKETS === 'true';
    const emailProvider = env.TICKET_EMAIL_PROVIDER || 'resend';
    if (!['resend', 'gmail'].includes(emailProvider)) throw new Error('TICKET_EMAIL_PROVIDER must be resend or gmail.');
    const emailFrom = emailProvider === 'gmail' ? env.GMAIL_ADDRESS : env.TICKET_EMAIL_FROM;
    if (ticketsEnabled) {
        if (!env.COUPON_DATABASE_URL || !env.SQUARE_WEBHOOK_SIGNATURE_KEY) {
            throw new Error('QR tickets require the database and Square webhook signature key.');
        }
        if (emailProvider === 'resend' && (!env.RESEND_API_KEY || !emailFrom)) {
            throw new Error('Resend ticket emails require the Resend API key and sender email.');
        }
        if (emailProvider === 'gmail' && (!env.GMAIL_ADDRESS || !env.GOOGLE_OAUTH_CLIENT_ID ||
            !env.GOOGLE_OAUTH_CLIENT_SECRET || !env.GMAIL_REFRESH_TOKEN)) {
            throw new Error('Gmail ticket emails require GMAIL_ADDRESS, GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET and GMAIL_REFRESH_TOKEN.');
        }
        if (!env.TICKET_STAFF_PASSWORD || env.TICKET_STAFF_PASSWORD.length < 16 || env.TICKET_STAFF_PASSWORD.length > 256) {
            throw new Error('Set a private TICKET_STAFF_PASSWORD with 16–256 characters.');
        }
        if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(emailFrom)) throw new Error('The ticket sender must be a plain email address.');
    }
    return { environment: env.SQUARE_ENVIRONMENT, accessToken: env.SQUARE_ACCESS_TOKEN,
        locationId: env.SQUARE_LOCATION_ID, publicOrigin: url.origin, port,
        couponDatabaseUrl: env.COUPON_DATABASE_URL,
        ticketsEnabled, webhookKey: env.SQUARE_WEBHOOK_SIGNATURE_KEY, staffPassword: env.TICKET_STAFF_PASSWORD,
        resendKey: env.RESEND_API_KEY, emailFrom, emailProvider,
        gmailAddress: env.GMAIL_ADDRESS, googleClientId: env.GOOGLE_OAUTH_CLIENT_ID,
        googleClientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET, gmailRefreshToken: env.GMAIL_REFRESH_TOKEN,
        listenHost: local ? '127.0.0.1' : '0.0.0.0' };
}

const squareWebhookReasons = new Map([
    ['Invalid webhook event.', 'SQUARE_TICKET_INVALID_EVENT'],
    ['Invalid webhook resource.', 'SQUARE_TICKET_INVALID_RESOURCE'],
    ['Square ticket verification failed.', 'SQUARE_TICKET_API_FAILURE'],
    ['Invalid Square payment.', 'SQUARE_TICKET_INVALID_PAYMENT'],
    ['Square payment does not match the registration.', 'SQUARE_TICKET_PAYMENT_MISMATCH'],
    ['Invalid Square refund amount.', 'SQUARE_TICKET_INVALID_REFUNDED_AMOUNT'],
    ['Invalid completed refund.', 'SQUARE_TICKET_INVALID_COMPLETED_REFUND'],
    ['Invalid Square payment status.', 'SQUARE_TICKET_INVALID_PAYMENT_STATUS'],
    ['Unexpected Square payment total.', 'SQUARE_TICKET_PAYMENT_TOTAL_MISMATCH'],
    ['Square order is not payable for this registration.', 'SQUARE_TICKET_ORDER_MISMATCH'],
    ['Invalid Square order.', 'SQUARE_TICKET_INVALID_ORDER'],
    ['Square order does not belong to this new ticket registration.', 'SQUARE_TICKET_ORDER_REGISTRATION_MISMATCH'],
    ['Invalid Square refund.', 'SQUARE_TICKET_INVALID_REFUND'],
    ['Square checkout total could not be verified.', 'SQUARE_TICKET_ORDER_TOTAL_MISMATCH'],
    ['Registration order identity changed.', 'SQUARE_TICKET_ORDER_IDENTITY_MISMATCH'],
    ['Invalid ticket confirmation state.', 'SQUARE_TICKET_INVALID_CONFIRMATION_STATE'],
    ['Cannot confirm an unknown registration.', 'SQUARE_TICKET_UNKNOWN_REGISTRATION'],
    ['Ticket confirmation identity changed.', 'SQUARE_TICKET_CONFIRMATION_IDENTITY_MISMATCH'],
    ['Invalid blocked ticket state.', 'SQUARE_TICKET_INVALID_BLOCKED_STATE']
]);

async function readBody(req, maxBytes) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBytes) {
            const error = new Error('Request is too large.');
            error.status = 413;
            throw error;
        }
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

function createServer(config, squareFetch = fetch, couponStore, ticketService) {
    let requestCount = 0;
    let windowStart = Date.now();
    let inFlight = 0;
    let staffAttempts = 0;
    let staffWindow = Date.now();
    function wakeEmails() {
        if (ticketService) ticketService.deliverPendingEmails().catch(error =>
            console.error('Ticket email queue failed:', error.code || error.name));
    }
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
        const ticketPage = /^\/(?:ticket|tickets)\/[0-9a-f]{48}$/.test(url.pathname);
        const ticketApi = /^\/api\/tickets\/([0-9a-f]{48})(\/qr\.png)?$/.exec(url.pathname);
        const bookingApi = /^\/api\/registrations\/([0-9a-f]{48})$/.exec(url.pathname);
        const checkIn = /^\/api\/tickets\/([0-9a-f]{48})\/check-in$/.exec(url.pathname);
        const emailCorrection = /^\/api\/registrations\/([0-9a-f]{48})\/email-correction$/.exec(url.pathname);
        const squareStatus = /^\/api\/registrations\/([0-9a-f]{48})\/square-status$/.exec(url.pathname);
        const couponAdmin = url.pathname === '/api/staff/coupons';
        if (ticketPage || ticketApi || bookingApi) res.setHeader('Referrer-Policy', 'no-referrer');
        if (req.method === 'GET' && url.pathname === '/health') return json(200, { status: 'ok' });
        if (req.method === 'GET' && url.pathname === '/api/checkout-config') {
            return json(200, { ticketPricingVersion: 2, ...livePricing, earlyBirdCode, earlyBirdDeadline,
                earlyBirdAdultCents: earlyBirdPricing.adultCents, earlyBirdChildCents: earlyBirdPricing.childCents,
                environment: config.environment,
                ...(couponStore ? { couponEnabled: true } : {}),
                ...(ticketService ? { ticketsEnabled: true, ticketEmailProvider: config.emailProvider } : {}) });
        }
        if (req.method === 'GET' && couponAdmin) {
            if (!ticketService) return json(503, { error: 'QR tickets are not enabled.' });
            if (!isStaff(config, req.headers.cookie)) return json(401, { error: 'Staff sign-in is required.' });
            try {
                return json(200, { coupons: await ticketService.store.individualCoupons() });
            } catch (error) {
                console.error('Unable to list coupons:', error.code || error.name);
                return json(503, { error: 'Unable to load coupons. Please retry.' });
            }
        }
        if (req.method === 'GET' && (ticketApi || bookingApi || url.pathname === '/api/staff/session')) {
            if (!ticketService) return json(503, { error: 'QR tickets are not enabled.' });
            try {
                if (url.pathname === '/api/staff/session') return json(200, { authenticated: isStaff(config, req.headers.cookie) });
                const result = bookingApi ? await ticketService.store.booking(bookingApi[1]) : await ticketService.store.ticket(ticketApi[1]);
                if (!result) return json(404, { error: 'Ticket or registration not found.' });
                if (ticketApi && ticketApi[2]) {
                    const png = await ticketService.qr(ticketApi[1], result.kind);
                    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
                    return res.end(png);
                }
                const { id, ...publicResult } = result;
                return json(200, { ...publicResult, environment: config.environment });
            } catch (error) {
                console.error('Unable to load tickets:', error.code || error.name);
                return json(503, { error: 'Unable to load tickets. Please retry or contact the organizer.' });
            }
        }
        if (req.method === 'POST' && url.pathname === '/api/square-webhook') {
            if (!ticketService) return json(503, { error: 'QR tickets are not enabled.' });
            if (inFlight >= 5) return json(429, { error: 'Webhook processing is busy. Retry later.' });
            inFlight++;
            try {
                const body = await readBody(req, 65536);
                if (!validSignature(config.webhookKey, `${config.publicOrigin}/api/square-webhook`, body,
                    req.headers['x-square-hmacsha256-signature'])) return json(403, { error: 'Invalid Square signature.' });
                await ticketService.event(JSON.parse(body.toString('utf8')));
                json(200, { received: true });
                wakeEmails();
                return;
            } catch (error) {
                console.error('Square ticket webhook failed:', squareWebhookReasons.get(error.message) || error.code || error.name);
                return json(error.status || (error instanceof SyntaxError ? 400 : 502), { error: 'Unable to process Square notification.' });
            } finally {
                inFlight--;
            }
        }
        const checkoutPost = ['/api/payment-link', '/api/payment-link/cancel', '/api/coupon-check'].includes(url.pathname);
        const staffPost = ['/api/staff/login', '/api/staff/logout'].includes(url.pathname);
        if (req.method === 'POST' && (checkoutPost || staffPost || checkIn || emailCorrection || squareStatus || couponAdmin)) {
            if (req.headers.origin !== config.publicOrigin ||
                !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) {
                return json(403, { error: 'Invalid request origin or content type.', rejected: true });
            }
            if (checkoutPost && Date.now() - windowStart >= 60000) {
                windowStart = Date.now();
                requestCount = 0;
            }
            if (checkoutPost && (++requestCount > 60 || inFlight >= 5)) {
                res.setHeader('Retry-After', '60');
                return json(429, { error: 'Checkout is busy. Please wait a minute and retry.', rejected: false });
            }
            if (Number(req.headers['content-length']) > 2048) {
                return json(413, { error: 'Request is too large.', rejected: true });
            }
            let input;
            try {
                input = JSON.parse((await readBody(req, 2048)).toString('utf8'));
            } catch (error) {
                if (!(error instanceof SyntaxError)) console.error('Unable to read checkout request:', error.code || error.name);
                return json(error.status || 400, { error: 'Invalid checkout request.', rejected: true });
            }
            if (staffPost || checkIn || emailCorrection || squareStatus || couponAdmin) {
                if (!ticketService) return json(503, { error: 'QR tickets are not enabled.' });
                if (url.pathname === '/api/staff/login') {
                    if (Date.now() - staffWindow >= 60000) { staffWindow = Date.now(); staffAttempts = 0; }
                    if (++staffAttempts > 10) return json(429, { error: 'Too many staff login attempts. Wait a minute.' });
                    const cookie = staffCookie(config, input && input.password);
                    if (!cookie) return json(401, { error: 'Incorrect staff password.' });
                    res.setHeader('Set-Cookie', cookie);
                    return json(200, { authenticated: true });
                }
                if (url.pathname === '/api/staff/logout') {
                    res.setHeader('Set-Cookie', `gala_staff=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0${config.publicOrigin.startsWith('https:') ? '; Secure' : ''}`);
                    return json(200, { authenticated: false });
                }
                if (!isStaff(config, req.headers.cookie)) return json(401, { error: 'Staff sign-in is required for this action.' });
                try {
                    if (couponAdmin) {
                        if (input && input.action === 'generate') return json(200, { codes: await ticketService.store.generateIndividualCoupons(input.count) });
                        if (input && input.action === 'disable') {
                            await ticketService.store.disableIndividualCoupon(input.code);
                            return json(200, { disabled: true });
                        }
                        return json(400, { error: 'Invalid coupon management action.' });
                    }
                    if (squareStatus) return json(200, await ticketService.squareStatus(squareStatus[1]));
                    if (emailCorrection) {
                        const result = await ticketService.correctRejectedEmail(emailCorrection[1], input);
                        json(202, result);
                        wakeEmails();
                        return;
                    }
                    return json(200, await ticketService.store.checkIn(checkIn[1]));
                } catch (error) {
                    console.error('Ticket staff action failed:', error.code || error.name);
                    return json(error.status || 503, { error: error.status ? error.message : 'Unable to confirm the staff action. Refresh the status or contact the organizer.' });
                }
            }
            if (url.pathname === '/api/coupon-check') {
                if (input && input.couponCode === earlyBirdCode) {
                    if (Date.now() >= earlyBirdDeadline) return json(400, { error: 'The Early Bird coupon has expired.', rejected: true });
                    return json(200, { valid: true, kind: 'earlyBird' });
                }
                if (input && isIndividualCoupon(input.couponCode)) {
                    if (!ticketService) return json(503, { error: 'Individual coupons are not available.', rejected: false });
                    try {
                        if (await ticketService.store.individualCouponAvailable(input.couponCode)) {
                            return json(200, { valid: true, kind: 'individual' });
                        }
                        return json(400, { error: 'This coupon is invalid, expired, or already in use.', code: 'INVALID_COUPON', rejected: true });
                    } catch (error) {
                        console.error('Unable to check individual coupon:', error.code || error.name);
                        return json(503, { error: 'Unable to check coupon availability. Please retry.', rejected: false });
                    }
                }
                if (!input || input.couponCode !== couponCode) {
                    return json(400, { error: 'This coupon code is not valid.', code: 'INVALID_COUPON', rejected: true });
                }
                if (!couponStore) return json(503, { error: 'Coupons are not available. Contact the organizer.', rejected: true });
                try {
                    const remainingTickets = await couponStore.remaining(`${config.environment}:${config.locationId}:2027-gala`);
                    return json(200, { valid: true, remainingTickets });
                } catch (error) {
                    console.error('Unable to check coupon availability:', error.code || error.name);
                    return json(503, { error: 'Unable to check coupon availability. Please retry.', rejected: false });
                }
            }
            if (url.pathname === '/api/payment-link/cancel') {
                inFlight++;
                try {
                    if (!input || typeof input.cancelToken !== 'string') {
                        return json(400, { error: 'Invalid cancellation request.' });
                    }
                    const canceled = await cancelPaymentLink(config, input.cancelToken, squareFetch);
                    if (canceled.couponCode === couponCode) {
                        if (!couponStore) throw Object.assign(new Error('Coupon reservation store is unavailable.'), { status: 503 });
                        await couponStore.release(`${config.environment}:${config.locationId}:2027-gala`,
                            canceled.checkoutKey, canceled.orderId, canceled.linkId);
                    }
                    if (isIndividualCoupon(canceled.couponCode)) {
                        if (!ticketService) throw Object.assign(new Error('Ticket service is unavailable.'), { status: 503 });
                        await ticketService.store.holdCanceledIndividualCoupon(canceled.couponCode,
                            canceled.checkoutKey, canceled.orderId, canceled.linkId);
                    }
                    return json(200, { cancelled: true,
                        ...(isIndividualCoupon(canceled.couponCode) ? { individualCouponHeld: true } : {}) });
                } catch (error) {
                    console.error('Unable to cancel Square checkout:', error.code || error.name);
                    return json(error.status || 502, { error: error.status ? error.message :
                        'Unable to verify cancellation of the previous Square checkout. Your form remains locked; retry or contact the organizer.' });
                } finally {
                    inFlight--;
                }
            }
            if (!validSelection(input, livePricing)) {
                return json(400, { error: 'Select 1–10 tickets and a donation from $0 to $500.', rejected: true });
            }
            inFlight++;
            try {
                if (!ticketService && input.pricingVersion !== 2) throw Object.assign(new Error('Ticket pricing has changed. Reload and review your selection.'), { status: 409, rejected: true });
                if (!ticketService && input.couponCode && ![couponCode, earlyBirdCode].includes(input.couponCode)) throw Object.assign(new Error('This coupon code is not valid.'), { status: 400, rejected: true });
                if (!ticketService && input.couponCode === earlyBirdCode && Date.now() >= earlyBirdDeadline) throw Object.assign(new Error('The Early Bird coupon has expired.'), { status: 400, rejected: true });
                if (!ticketService && input.couponCode === couponCode &&
                    (typeof input.confirmRegistrantEmail !== 'string' || typeof input.registrantEmail !== 'string' ||
                     input.confirmRegistrantEmail.trim() !== input.registrantEmail.trim())) {
                    throw Object.assign(new Error('Registration email addresses do not match.'), { status: 400, rejected: true });
                }
                const pricing = pricingForCoupon(input.couponCode);
                const result = ticketService ? await ticketService.checkout(input) : input.couponCode === couponCode
                    ? await registerWithCoupon(config, input, couponStore, squareFetch, {}, pricing)
                    : await createPaymentLink(config, input, pricing, squareFetch);
                const { paymentLinkId, ...publicResult } = result;
                json(200, publicResult);
                wakeEmails();
                return;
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
            const name = ticketPage ? 'tickets.html' : url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
            if (ticketPage) {
                res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
            }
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
    if (ticketService) {
        const emailTimer = setInterval(wakeEmails, 60000);
        emailTimer.unref();
        server.on('close', () => clearInterval(emailTimer));
    }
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
    let ticketService;
    if (config.ticketsEnabled) {
        const store = new TicketStore(couponStore.pool, `${config.environment}:${config.locationId}:2027-gala`);
        await store.initialize();
        ticketService = new TicketService(config, store, couponStore);
    }
    const server = createServer(config, fetch, couponStore, ticketService);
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
