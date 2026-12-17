'use strict';

const { createHmac, createHash, timingSafeEqual } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const QRCode = require('qrcode');
const { PNG } = require('pngjs');
const { livePricing, legacyPricing, earlyBirdCode, earlyBirdDeadline, isIndividualCoupon, pricingForCoupon,
    validSelection, amountCents, createPaymentLink, createCancellationToken, verifyOrder } = require('./ticket-order');
const { couponCode, validContact, normalizeRegistration, registerWithCoupon, createFreeOrder } = require('./coupon-registration');
const { couponError } = require('./coupon-store');
const { createStoredGmailSender } = require('./gmail-oauth');

const validToken = value => typeof value === 'string' && /^[0-9a-f]{48}$/.test(value);
const ticketEmailBcc = Object.freeze(['ocoatickets@gmail.com', 'ocoa45069@gmail.com']);
const ticketLabelGlyphs = {
    A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
    C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
    d: ['00001', '00001', '01101', '10011', '10001', '10011', '01101'],
    h: ['10000', '10000', '10110', '11001', '10001', '10001', '10001'],
    i: ['00100', '00000', '01100', '00100', '00100', '00100', '01110'],
    l: ['01100', '00100', '00100', '00100', '00100', '00100', '01110'],
    t: ['00100', '00100', '11110', '00100', '00100', '00101', '00010'],
    u: ['00000', '00000', '10001', '10001', '10001', '10011', '01101']
};

function labelTicketQr(buffer, kind) {
    const image = PNG.sync.read(buffer);
    const label = kind === 'adult' ? 'Adult' : 'Child';
    const scale = 3;
    const width = (label.length * 6 - 1) * scale;
    const height = 7 * scale;
    const left = Math.floor((image.width - width) / 2);
    const top = Math.floor((image.height - height) / 2);
    for (let y = top - 5; y < top + height + 5; y++) {
        for (let x = left - 5; x < left + width + 5; x++) {
            const index = (y * image.width + x) * 4;
            image.data[index] = image.data[index + 1] = image.data[index + 2] = image.data[index + 3] = 255;
        }
    }
    for (const [letterIndex, letter] of [...label].entries()) {
        for (const [row, pixels] of ticketLabelGlyphs[letter].entries()) {
            for (let column = 0; column < pixels.length; column++) {
                if (pixels[column] !== '1') continue;
                for (let dy = 0; dy < scale; dy++) {
                    for (let dx = 0; dx < scale; dx++) {
                        const x = left + (letterIndex * 6 + column) * scale + dx;
                        const y = top + row * scale + dy;
                        const index = (y * image.width + x) * 4;
                        image.data[index] = 0;
                        image.data[index + 1] = 70;
                        image.data[index + 2] = 180;
                    }
                }
            }
        }
    }
    return PNG.sync.write(image);
}

function validSignature(key, notificationUrl, body, signature) {
    if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(signature)) return false;
    const expected = createHmac('sha256', key).update(notificationUrl).update(body).digest();
    const provided = Buffer.from(signature, 'base64');
    return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function staffCookie(config, password, now = Date.now()) {
    if (typeof password !== 'string' || password.length > 256) return null;
    const hash = value => createHash('sha256').update(value).digest();
    if (!timingSafeEqual(hash(password), hash(config.staffPassword))) return null;
    const expires = String(Math.floor(now / 1000) + 14400);
    const signature = createHmac('sha256', config.staffPassword).update(`${config.publicOrigin}:${expires}`).digest('hex');
    return `gala_staff=${expires}.${signature}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=14400${config.publicOrigin.startsWith('https:') ? '; Secure' : ''}`;
}

function isStaff(config, cookie, now = Date.now()) {
    if (typeof cookie !== 'string') return false;
    const match = /(?:^|;\s*)gala_staff=(\d{10})\.([0-9a-f]{64})(?:;|$)/.exec(cookie);
    if (!match || Number(match[1]) <= now / 1000 || Number(match[1]) > now / 1000 + 14400) return false;
    const expected = createHmac('sha256', config.staffPassword).update(`${config.publicOrigin}:${match[1]}`).digest();
    return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}

class TicketService {
    constructor(config, store, couponStore, squareFetch = fetch, emailFetch = fetch, gmailSender) {
        this.config = config;
        this.store = store;
        this.couponStore = couponStore;
        this.squareFetch = squareFetch;
        this.emailFetch = emailFetch;
        this.gmailSender = gmailSender || (config.gmailRefreshToken ? createStoredGmailSender(config) : null);
        this.emailWorkerRunning = false;
    }

    async checkout(input) {
        if (!validSelection(input, livePricing) || !validContact(input)) {
            throw couponError('Enter your name, a valid email, 1–10 tickets, and a donation from $0 to $500.');
        }
        if (input.couponCode && ![couponCode, earlyBirdCode].includes(input.couponCode) &&
            !isIndividualCoupon(input.couponCode)) throw couponError('This coupon code is not valid.');
        const normalized = normalizeRegistration(input);
        const existing = await this.store.byCheckoutKey(normalized.idempotencyKey);
        if (!existing) {
            if (input.pricingVersion !== 2) throw couponError('Ticket pricing has changed. Reload and review your selection.', 409);
            if (typeof input.confirmRegistrantEmail !== 'string' ||
                input.confirmRegistrantEmail.trim() !== normalized.registrantEmail) {
                throw couponError('Registration email addresses do not match.');
            }
            if (input.couponCode === earlyBirdCode && Date.now() >= earlyBirdDeadline) {
                throw couponError('The Early Bird coupon has expired.');
            }
        }
        const version = existing ? existing.pricing_version || 1 : 2;
        if (![1, 2].includes(version) || (version === 1 && normalized.couponCode === earlyBirdCode)) {
            throw new Error('Unsupported registration pricing version.');
        }
        const pricing = pricingForCoupon(normalized.couponCode, version === 1 ? legacyPricing : livePricing);
        const expected = amountCents(normalized, pricing);
        let registration = await this.store.begin(normalized, expected);
        if ((registration.pricing_version || 1) !== version || registration.expected_cents !== expected) {
            throw new Error('Registration pricing changed.');
        }
        const registrationPath = `/tickets/${registration.booking_token}`;
        if (!registration.order_id || (registration.state === 'pending' && !registration.checkout_url)) {
            const details = { redirectUrl: this.config.publicOrigin + registrationPath,
                metadata: { ticket_registration_id: registration.id,
                    registrant_name: normalized.registrantName, registrant_email: normalized.registrantEmail },
                note: `Registrant: ${normalized.registrantName}; email: ${normalized.registrantEmail}` };
            let result;
            try {
                if (normalized.couponCode === couponCode) {
                    result = await registerWithCoupon(this.config, normalized, this.couponStore, this.squareFetch, details, pricing);
                } else if (isIndividualCoupon(normalized.couponCode) && normalized.donationCents === 0) {
                    result = await createFreeOrder(this.config, normalized, details, this.squareFetch);
                } else {
                    result = await createPaymentLink(this.config, normalized, pricing, this.squareFetch, details);
                }
            } catch (error) {
                if (isIndividualCoupon(normalized.couponCode)) error.rejected = false;
                throw error;
            }
            await this.store.attachOrder(registration.id, result);
            if (result.registered === true) await this.store.confirm(registration.id, 'free');
            registration = await this.store.byId(registration.id);
        }
        return { ...(registration.checkout_url ? { url: registration.checkout_url } : {}),
            ...(registration.payment_link_id ? { cancelToken: createCancellationToken(this.config,
                { id: registration.payment_link_id, order_id: registration.order_id }, normalized) } : {}),
            registered: registration.state === 'free', orderId: registration.order_id, amountCents: registration.expected_cents,
            environment: this.config.environment, ticketStatus: registration.state, registrationPath };
    }

    async square(path) {
        const origin = this.config.environment === 'sandbox' ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';
        const response = await this.squareFetch(origin + path, {
            headers: { Authorization: `Bearer ${this.config.accessToken}`, 'Square-Version': '2025-10-16' },
            signal: AbortSignal.timeout(15000)
        });
        if (!response.ok) {
            console.error(`Square ticket verification returned HTTP ${response.status}.`);
            throw new Error('Square ticket verification failed.');
        }
        return response.json();
    }

    async verifyPayment(paymentId, refund = null) {
        const { payment } = await this.square(`/v2/payments/${encodeURIComponent(paymentId)}`);
        if (!payment || payment.id !== paymentId || typeof payment.order_id !== 'string') throw new Error('Invalid Square payment.');
        const registration = await this.registrationForOrder(payment.order_id);
        if (!registration) return;
        if (payment.location_id !== this.config.locationId || !payment.amount_money ||
            payment.amount_money.currency !== 'USD' || payment.amount_money.amount !== registration.expected_cents) {
            throw new Error('Square payment does not match the registration.');
        }
        if (payment.refunded_money && (payment.refunded_money.currency !== 'USD' ||
            !Number.isSafeInteger(payment.refunded_money.amount) || payment.refunded_money.amount < 0)) {
            throw new Error('Invalid Square refund amount.');
        }
        if (refund || (payment.refunded_money && payment.refunded_money.amount > 0)) {
            if (refund && (!refund.amount_money || refund.amount_money.currency !== 'USD' ||
                !Number.isSafeInteger(refund.amount_money.amount) || refund.amount_money.amount <= 0 ||
                refund.amount_money.amount > registration.expected_cents)) throw new Error('Invalid completed refund.');
            await this.store.block(registration.id, 'refund_review');
            return;
        }
        if (!['APPROVED', 'PENDING', 'COMPLETED', 'CANCELED', 'FAILED'].includes(payment.status)) {
            throw new Error('Invalid Square payment status.');
        }
        if (payment.status !== 'COMPLETED') {
            await this.store.paymentStatus(registration.id, payment.status);
            return;
        }
        if ((payment.tip_money && payment.tip_money.amount !== 0) || !payment.total_money ||
            payment.total_money.currency !== 'USD' || payment.total_money.amount !== registration.expected_cents) {
            throw new Error('Unexpected Square payment total.');
        }
        const { order } = await this.square(`/v2/orders/${encodeURIComponent(payment.order_id)}`);
        verifyOrder(order, this.config, registration.expected_cents, registration.order_id);
        if (!['OPEN', 'COMPLETED'].includes(order.state) || order.reference_id !== registration.checkout_key ||
            !order.metadata || order.metadata.ticket_registration_id !== registration.id) {
            throw new Error('Square order is not payable for this registration.');
        }
        if (registration.expected_cents === 0) await this.store.confirm(registration.id, 'free');
        else await this.store.confirm(registration.id, 'paid', payment.id);
    }

    async registrationForOrder(orderId, knownOrder) {
        const attached = await this.store.byOrder(orderId);
        if (attached) return attached;
        const order = knownOrder || (await this.square(`/v2/orders/${encodeURIComponent(orderId)}`)).order;
        if (!order || order.id !== orderId) throw new Error('Invalid Square order.');
        if (typeof order.reference_id !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(order.reference_id)) return null;
        const registration = await this.store.byCheckoutKey(order.reference_id.toLowerCase());
        if (!registration) return null;
        verifyOrder(order, this.config, registration.expected_cents, orderId);
        if (!order.metadata || order.metadata.ticket_registration_id !== registration.id) {
            throw new Error('Square order does not belong to this new ticket registration.');
        }
        await this.store.attachOrder(registration.id, { orderId });
        return { ...registration, order_id: orderId };
    }

    async event(event) {
        if (!event || typeof event.type !== 'string') throw couponError('Invalid webhook event.');
        if (!['payment.created', 'payment.updated', 'refund.created', 'refund.updated', 'order.updated'].includes(event.type)) return;
        const id = event.data && event.data.id;
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,192}$/.test(id)) throw couponError('Invalid webhook resource.');
        if (event.type.startsWith('payment.')) return this.verifyPayment(id);
        if (event.type.startsWith('refund.')) {
            const { refund } = await this.square(`/v2/refunds/${encodeURIComponent(id)}`);
            if (!refund || refund.id !== id || typeof refund.payment_id !== 'string') throw new Error('Invalid Square refund.');
            if (refund.status === 'COMPLETED') await this.verifyPayment(refund.payment_id, refund);
            return;
        }
        const { order } = await this.square(`/v2/orders/${encodeURIComponent(id)}`);
        if (!order || order.id !== id) throw new Error('Invalid Square order.');
        const registration = await this.registrationForOrder(id, order);
        if (registration && order.location_id === this.config.locationId && order.state === 'CANCELED') {
            await this.store.block(registration.id, 'cancelled');
        }
    }

    async squareStatus(bookingToken) {
        const booking = await this.store.booking(bookingToken);
        if (!booking) throw couponError('Registration not found.', 404);
        const registration = await this.store.byId(booking.id);
        if (!registration || typeof registration.payment_id !== 'string' || !registration.payment_id) {
            throw couponError('This booking has no recorded Square payment identity.', 409);
        }
        if (typeof registration.order_id !== 'string' || !registration.order_id) {
            throw couponError('This booking has no recorded Square order identity.', 409);
        }
        const { payment } = await this.square(`/v2/payments/${encodeURIComponent(registration.payment_id)}`);
        if (!payment || payment.id !== registration.payment_id || !payment.amount_money ||
            payment.amount_money.currency !== 'USD' || !Number.isSafeInteger(payment.amount_money.amount) ||
            payment.amount_money.amount < 0 ||
            !['APPROVED', 'PENDING', 'COMPLETED', 'CANCELED', 'FAILED'].includes(payment.status)) {
            throw new Error('Invalid Square payment.');
        }
        if (payment.refunded_money && (payment.refunded_money.currency !== 'USD' ||
            !Number.isSafeInteger(payment.refunded_money.amount) || payment.refunded_money.amount < 0 ||
            payment.refunded_money.amount > payment.amount_money.amount)) throw new Error('Invalid Square refund amount.');
        const { order } = await this.square(`/v2/orders/${encodeURIComponent(registration.order_id)}`);
        if (!order || order.id !== registration.order_id) throw new Error('Invalid Square order.');
        if (payment.refund_ids !== undefined && (!Array.isArray(payment.refund_ids) ||
            payment.refund_ids.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,192}$/.test(id)))) {
            throw new Error('Invalid Square refund.');
        }
        const refunds = [];
        for (const id of payment.refund_ids || []) {
            const { refund } = await this.square(`/v2/refunds/${encodeURIComponent(id)}`);
            if (!refund || refund.id !== id || refund.payment_id !== payment.id ||
                !['PENDING', 'COMPLETED', 'FAILED', 'REJECTED'].includes(refund.status) || !refund.amount_money ||
                refund.amount_money.currency !== 'USD' || !Number.isSafeInteger(refund.amount_money.amount) ||
                refund.amount_money.amount <= 0 || refund.amount_money.amount > payment.amount_money.amount) {
                throw new Error('Invalid Square refund.');
            }
            refunds.push({ status: refund.status, amountCents: refund.amount_money.amount });
        }
        return {
            registrationState: registration.state, paymentStatus: payment.status,
            paymentCents: payment.amount_money.amount,
            refundedCents: payment.refunded_money ? payment.refunded_money.amount : 0,
            paymentMatchesRegistration: payment.order_id === registration.order_id &&
                payment.location_id === this.config.locationId && payment.amount_money.amount === registration.expected_cents,
            orderMatchesRegistration: order.location_id === this.config.locationId &&
                order.reference_id === registration.checkout_key && order.metadata?.ticket_registration_id === registration.id &&
                order.total_money?.currency === 'USD' && order.total_money.amount === registration.expected_cents,
            refunds
        };
    }

    qr(ticketToken, kind) {
        if (!validToken(ticketToken)) throw couponError('Invalid ticket identifier.');
        if (!['adult', 'child'].includes(kind)) throw new Error('Invalid ticket kind.');
        return QRCode.toBuffer(`${this.config.publicOrigin}/ticket/${ticketToken}`,
            { type: 'png', width: 320, margin: 4, errorCorrectionLevel: 'H' })
            .then(buffer => labelTicketQr(buffer, kind));
    }

    async emailPayload(registration) {
        const tickets = await this.store.tickets(registration.id);
        if (tickets.length !== registration.adults + registration.children) throw new Error('Ticket email has an incomplete ticket set.');
        const sandbox = this.config.environment === 'sandbox';
        const attachments = [];
        const lines = [`Hello ${registration.registrant_name},`, '',
            'Thank you for purchasing tickets to our event! We look forward to seeing you there!',
            ...(registration.donation_cents > 0
                ? ['Thank you for your generous donation! Your support means a great deal to us and helps make our event possible.'] : []),
            '',
            '2027 Chinese New Year Gala - January 30, 2027, 2:00-4:00 PM',
            ...(sandbox ? ['SANDBOX TEST ONLY. These tickets do not grant real admission.', ''] : ['']),
            `Registration: ${this.config.publicOrigin}/tickets/${registration.booking_token}`,
            `Square order: ${registration.order_id}`, ''];
        for (const ticket of tickets) {
            lines.push(`${ticket.kind} ticket ${ticket.ordinal}: ${this.config.publicOrigin}/ticket/${ticket.token}`);
            attachments.push({ filename: `gala-${ticket.kind}-${ticket.ordinal}.png`,
                content: (await this.qr(ticket.token, ticket.kind)).toString('base64') });
        }
        lines.push('', 'Bring each ticket QR to staff for check-in. Keep ticket links private.');
        return { from: this.config.emailFrom, to: [registration.registrant_email], bcc: ticketEmailBcc,
            subject: `${sandbox ? 'SANDBOX TEST - ' : ''}2027 Gala ticket QR codes`, text: lines.join('\n'), attachments };
    }

    async correctRejectedEmail(bookingToken, input) {
        const email = input && typeof input.email === 'string' ? input.email.trim() : '';
        if (!validToken(bookingToken) || !input || input.previousAttemptsRejected !== true ||
            !validContact({ registrantName: 'Email correction', registrantEmail: email }) ||
            /[<>\x00-\x1f\x7f]/.test(email)) {
            throw couponError('Enter a valid recipient and confirm that every prior attempt was rejected in Resend logs. Do not resend an uncertain delivery.');
        }
        return this.store.correctRejectedEmail(bookingToken, email, this.config.emailFrom,
            this.config.emailProvider || 'resend', ticketEmailBcc);
    }

    async deliverEmail(id) {
        const registration = await this.store.byId(id);
        if (!registration || !['free', 'paid'].includes(registration.state) ||
            !['pending', 'failed', 'sending'].includes(registration.email_state)) return;
        const provider = registration.email_provider || this.config.emailProvider || 'resend';
        const payload = registration.email_payload || await this.emailPayload(registration);
        const claimed = await this.store.claimEmail(id, payload, provider);
        if (!claimed) return;
        let providerId;
        let failure;
        let review = false;
        try {
            if (claimed.email_provider === 'gmail') {
                if (!this.gmailSender) {
                    const error = new Error('Gmail configuration is missing.');
                    error.code = 'GMAIL_CONFIG_MISSING';
                    throw error;
                }
                providerId = await this.gmailSender.sendMail(claimed.email_payload, claimed.email_key);
            } else {
                if (!this.config.resendKey) throw new Error('RESEND_CONFIG_MISSING');
                const response = await this.emailFetch('https://api.resend.com/emails', {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${this.config.resendKey}`, 'Content-Type': 'application/json',
                        'Idempotency-Key': claimed.email_key },
                    body: JSON.stringify(claimed.email_payload), signal: AbortSignal.timeout(15000)
                });
                if (!response.ok) throw new Error(`HTTP_${response.status}`);
                const result = await response.json();
                if (typeof result.id !== 'string' || !result.id) throw new Error('INVALID_EMAIL_RESPONSE');
                providerId = result.id;
            }
        } catch (error) {
            if (claimed.email_provider === 'gmail') {
                failure = typeof error.code === 'string' && /^GMAIL_[A-Z0-9_]+$/.test(error.code)
                    ? error.code : 'GMAIL_DELIVERY_UNCERTAIN';
                review = error.deliveryUncertain === true || failure === 'GMAIL_DELIVERY_UNCERTAIN';
            } else {
                failure = /^HTTP_\d{3}$/.test(error.message) ? error.message : 'EMAIL_NOT_CONFIRMED';
            }
            console.error('Ticket email was not confirmed:', failure);
        }
        await this.store.finishEmail(id, providerId || null, failure || null, claimed.lease_token, review);
    }

    async deliverPendingEmails() {
        if (this.emailWorkerRunning) return;
        this.emailWorkerRunning = true;
        try {
            for (const id of await this.store.emailQueue()) {
                await this.deliverEmail(id);
                await delay(600);
            }
        } finally {
            this.emailWorkerRunning = false;
        }
    }
}

module.exports = { TicketService, validToken, validSignature, staffCookie, isStaff };
