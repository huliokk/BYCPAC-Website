'use strict';

const legacyPricing = Object.freeze({ adultCents: 2600, childCents: 1600, maxTickets: 10, maxDonationCents: 50000 });
const livePricing = Object.freeze({ ...legacyPricing, adultCents: 3000, childCents: 2000, feePercent: 5 });
const earlyBirdPricing = Object.freeze({ ...livePricing, adultCents: 2500, childCents: 1500 });
const sandboxPricing = Object.freeze({ ...legacyPricing, adultCents: 2500, childCents: 1500 });
const earlyBirdCode = 'Early Bird';
const earlyBirdDeadline = Date.parse('2027-01-01T05:00:00Z');

function pricingForCoupon(code, pricing = livePricing) {
    if (code === 'GalaFreeAdmission') return { ...pricing, adultCents: 0, childCents: 0 };
    if (code === earlyBirdCode) return earlyBirdPricing;
    return pricing;
}

function feeCents(input, pricing) {
    const subtotal = input.adults * pricing.adultCents + input.children * pricing.childCents + input.donationCents;
    return pricing.feePercent ? Math.round(subtotal * pricing.feePercent / 100) : 0;
}

function validSelection(input, pricing) {
    return input && Number.isSafeInteger(input.adults) && Number.isSafeInteger(input.children) &&
        input.adults >= 0 && input.children >= 0 &&
        input.adults + input.children >= 1 && input.adults + input.children <= pricing.maxTickets &&
        Number.isSafeInteger(input.donationCents) && input.donationCents >= 0 &&
        input.donationCents <= pricing.maxDonationCents &&
        typeof input.idempotencyKey === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.idempotencyKey);
}

function amountCents(input, pricing) {
    return input.adults * pricing.adultCents + input.children * pricing.childCents + input.donationCents + feeCents(input, pricing);
}

function checkoutError(message, rejected = false) {
    const error = new Error(message);
    error.rejected = rejected;
    return error;
}

function buildOrder(config, input, pricing, details = {}) {
    const lineItems = [];
    if (input.adults) lineItems.push({ name: '2027 Gala - Adult ticket', quantity: String(input.adults), base_price_money: { amount: pricing.adultCents, currency: 'USD' } });
    if (input.children) lineItems.push({ name: '2027 Gala - Child ticket', quantity: String(input.children), base_price_money: { amount: pricing.childCents, currency: 'USD' } });
    if (input.donationCents) lineItems.push({ name: 'Optional donation', quantity: '1', base_price_money: { amount: input.donationCents, currency: 'USD' } });
    const fee = feeCents(input, pricing);
    if (fee) lineItems.push({ name: 'Convenience fee (5%)', quantity: '1', base_price_money: { amount: fee, currency: 'USD' } });
    if (details.note) {
        for (const item of lineItems) {
            if (item.name !== 'Optional donation' && item.name !== 'Convenience fee (5%)') item.note = details.note;
        }
    }
    return { location_id: config.locationId, reference_id: input.idempotencyKey, line_items: lineItems,
        ...(details.metadata ? { metadata: details.metadata } : {}) };
}

function verifyOrder(order, config, total, orderId) {
    if (!order || typeof order.id !== 'string' || !order.id || (orderId && order.id !== orderId) ||
        order.location_id !== config.locationId || !order.total_money ||
        order.total_money.currency !== 'USD' || order.total_money.amount !== total) {
        throw checkoutError('Square checkout total could not be verified.');
    }
}

async function createPaymentLink(config, input, pricing, squareFetch = fetch, details = {}) {
    const sandbox = config.environment === 'sandbox';
    const origin = sandbox ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';
    const response = await squareFetch(`${origin}/v2/online-checkout/payment-links`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${config.accessToken}`,
            'Content-Type': 'application/json',
            'Square-Version': '2025-10-16'
        },
        body: JSON.stringify({
            idempotency_key: input.idempotencyKey,
            order: buildOrder(config, input, pricing, details),
            checkout_options: { allow_tipping: false, ask_for_shipping_address: false, enable_coupon: false,
                accepted_payment_methods: { bank_account: false },
                ...(details.redirectUrl ? { redirect_url: details.redirectUrl } : {}) },
            payment_note: `${sandbox ? 'Sandbox test: ' : ''}2027 Chinese New Year Gala: ${input.adults} adult, ${input.children} child, donation $${(input.donationCents / 100).toFixed(2)}`
        }),
        signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) {
        console.error(`Square checkout returned HTTP ${response.status}.`);
        const rejected = response.status >= 400 && response.status < 500 && ![408, 409, 429].includes(response.status);
        throw checkoutError('Square could not create checkout. Please contact the organizer or retry later.', rejected);
    }
    const result = await response.json();
    const link = result.payment_link;
    if (!link || typeof link.url !== 'string' || typeof link.order_id !== 'string' || !link.order_id) {
        throw checkoutError('Square returned an incomplete checkout.');
    }
    const url = new URL(link.url);
    if (url.protocol !== 'https:' || url.hostname !== (sandbox ? 'sandbox.square.link' : 'square.link') ||
        url.port || url.username || url.password || !/^\/u\/[a-zA-Z0-9_-]+$/.test(url.pathname) || url.search || url.hash) {
        throw checkoutError('Square returned an unexpected checkout address.');
    }
    const orders = result.related_resources && result.related_resources.orders;
    const order = Array.isArray(orders) ? orders.find(candidate => candidate && candidate.id === link.order_id) : null;
    const total = amountCents(input, pricing);
    verifyOrder(order, config, total, link.order_id);
    return { url: url.href, orderId: link.order_id, amountCents: total, environment: config.environment };
}

module.exports = { livePricing, legacyPricing, sandboxPricing, earlyBirdPricing, earlyBirdCode, earlyBirdDeadline,
    pricingForCoupon, validSelection, amountCents, createPaymentLink, buildOrder, verifyOrder };
