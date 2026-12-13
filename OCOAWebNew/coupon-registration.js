'use strict';

const { createHash } = require('node:crypto');
const { livePricing, createPaymentLink, buildOrder, verifyOrder } = require('./ticket-order');
const { couponError } = require('./coupon-store');

const couponCode = 'GalaFreeAdmission';
const freePricing = Object.freeze({ ...livePricing, adultCents: 0, childCents: 0 });

function normalizeRegistration(input) {
    return { ...input, idempotencyKey: input.idempotencyKey.toLowerCase(),
        registrantName: input.registrantName.trim(), registrantEmail: input.registrantEmail.trim() };
}

function registrationFingerprint(input) {
    return createHash('sha256').update(JSON.stringify([
        input.adults, input.children, input.donationCents, input.couponCode || '',
        input.registrantName, input.registrantEmail
    ])).digest('hex');
}

function validContact(input) {
    return typeof input.registrantName === 'string' && input.registrantName.trim().length >= 1 &&
        input.registrantName.length <= 100 && !/[\x00-\x1f\x7f]/.test(input.registrantName) &&
        typeof input.registrantEmail === 'string' && input.registrantEmail.length <= 254 &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.registrantEmail);
}

async function createFreeOrder(config, input, details, squareFetch) {
    const origin = config.environment === 'sandbox' ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';
    async function request(endpoint, body) {
        const response = await squareFetch(`${origin}${endpoint}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/json', 'Square-Version': '2025-10-16' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000)
        });
        if (!response.ok) {
            console.error(`Square complimentary registration returned HTTP ${response.status}.`);
            throw new Error('Square could not confirm the complimentary registration.');
        }
        return response.json();
    }
    const created = await request('/v2/orders', {
        idempotency_key: `${input.idempotencyKey}:free-order`,
        order: buildOrder(config, input, freePricing, details)
    });
    const order = created.order;
    verifyOrder(order, config, 0);
    const completed = await request(`/v2/orders/${encodeURIComponent(order.id)}/pay`, {
        idempotency_key: `${input.idempotencyKey}:free-complete`,
        payment_ids: []
    });
    verifyOrder(completed.order, config, 0, order.id);
    if (completed.order.state !== 'COMPLETED') throw new Error('Square free registration is not completed.');
    return { registered: true, orderId: order.id, amountCents: 0, environment: config.environment };
}

async function registerWithCoupon(config, input, store, squareFetch = fetch, checkoutDetails = {}, pricing = freePricing) {
    if (input.couponCode !== couponCode) throw couponError('This coupon code is not valid.');
    if (!validContact(input)) throw couponError('Enter your name and a valid email address for complimentary registration.');
    if (!store) throw couponError('Complimentary registration is not available. Contact the organizer.', 503);
    const normalized = normalizeRegistration(input);
    const fingerprint = registrationFingerprint(normalized);
    const campaign = `${config.environment}:${config.locationId}:2027-gala`;
    const previous = await store.reserve(campaign, normalized.idempotencyKey, fingerprint, input.adults + input.children);
    if (previous) return previous;
    const details = {
        ...checkoutDetails,
        metadata: { ...checkoutDetails.metadata, coupon: couponCode,
            registrant_name: normalized.registrantName, registrant_email: normalized.registrantEmail },
        note: `Complimentary admission (${couponCode}). Registrant: ${normalized.registrantName}; email: ${normalized.registrantEmail}`
    };
    // A reservation is retained even if Square times out: the order may already exist.
    try {
        const result = input.donationCents
            ? await createPaymentLink(config, normalized, pricing, squareFetch, details)
            : await createFreeOrder(config, normalized, details, squareFetch);
        await store.save(campaign, normalized.idempotencyKey, result);
        return result;
    } catch (error) {
        error.rejected = false;
        throw error;
    }
}

module.exports = { couponCode, validContact, registerWithCoupon, createFreeOrder, normalizeRegistration, registrationFingerprint };
