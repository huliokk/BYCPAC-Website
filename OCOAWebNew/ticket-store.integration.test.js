'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { CouponStore } = require('./coupon-store');
const { TicketStore } = require('./ticket-store');
const { individualCouponDeadline } = require('./ticket-order');
const { TicketService } = require('./ticket-service');

test('individual coupons reserve atomically, confirm once, and retain canceled checkout reservations',
    { skip: !process.env.COUPON_TEST_DATABASE_URL || Date.now() >= individualCouponDeadline }, async () => {
        assert.equal(process.env.SQUARE_ENVIRONMENT, 'sandbox', 'Use only the development sandbox database.');
        const campaign = `test-individual:${randomUUID()}`;
        const pools = [new CouponStore(process.env.COUPON_TEST_DATABASE_URL), new CouponStore(process.env.COUPON_TEST_DATABASE_URL)];
        const stores = pools.map(pool => new TicketStore(pool.pool, campaign));
        let initialized = false;
        try {
            await pools[0].initialize(campaign);
            await stores[0].initialize();
            initialized = true;
            const codes = await stores[0].generateIndividualCoupons(300);
            assert.equal(new Set(codes).size, 300);
            assert.ok(codes.every(code => /^OCOA-[A-F0-9]{24}$/.test(code)));
            const input = { adults: 1, children: 0, donationCents: 0, couponCode: codes[0], pricingVersion: 2,
                registrantName: 'Test', registrantEmail: 'test@example.com' };
            const attempts = await Promise.allSettled(Array.from({ length: 10 }, (_, index) =>
                stores[index % 2].begin({ ...input, idempotencyKey: randomUUID() }, 0)));
            assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
            const registration = attempts.find(result => result.status === 'fulfilled').value;
            assert.equal(await stores[1].individualCouponAvailable(codes[0]), false);
            await stores[0].attachOrder(registration.id, { orderId: 'individual-order' });
            await Promise.all([stores[0].confirm(registration.id, 'free'), stores[1].confirm(registration.id, 'free')]);
            assert.equal((await stores[0].tickets(registration.id)).length, 1);
            assert.equal((await stores[1].individualCoupons()).find(item => item.code === codes[0]).status, 'used');
            await assert.rejects(stores[0].disableIndividualCoupon(codes[0]), /not available/);

            const pending = await stores[0].begin({ ...input, couponCode: codes[1], donationCents: 100,
                idempotencyKey: randomUUID() }, 105);
            await stores[0].attachOrder(pending.id, { orderId: 'cancel-order', paymentLinkId: 'cancel-link' });
            assert.equal((await stores[0].individualCoupons()).find(item => item.code === codes[1]).order_id, 'cancel-order');
            await assert.rejects(stores[0].holdCanceledIndividualCoupon(codes[1], pending.checkout_key, 'wrong-order', 'cancel-link'));
            assert.equal(await stores[0].individualCouponAvailable(codes[1]), false);
            await stores[1].holdCanceledIndividualCoupon(codes[1], pending.checkout_key, 'cancel-order', 'cancel-link');
            await stores[0].holdCanceledIndividualCoupon(codes[1], pending.checkout_key, 'cancel-order', 'cancel-link');
            assert.equal(await stores[0].individualCouponAvailable(codes[1]), false);
            assert.equal((await stores[0].byId(pending.id)).state, 'cancelled');
            await assert.rejects(stores[0].disableIndividualCoupon(codes[1]), /not available/);
            assert.equal(await stores[1].individualCouponAvailable(codes[1]), false);
            await stores[1].confirm(pending.id, 'paid', 'late-payment');
            assert.equal((await stores[0].tickets(pending.id)).length, 0);

            const config = { environment: 'sandbox', locationId: 'test-location',
                accessToken: 'test-token', publicOrigin: 'https://tickets.example' };
            const orders = new Map();
            const square = async (url, options) => {
                if (options.method === 'POST' && url.endsWith('/v2/orders')) {
                    const body = JSON.parse(options.body);
                    const order = { ...body.order, id: 'zero-order', state: 'OPEN', total_money: { amount: 0, currency: 'USD' } };
                    orders.set(order.id, order);
                    return new Response(JSON.stringify({ order }));
                }
                if (options.method === 'POST' && url.endsWith('/zero-order/pay')) {
                    const order = { ...orders.get('zero-order'), state: 'COMPLETED' };
                    orders.set(order.id, order);
                    return new Response(JSON.stringify({ order }));
                }
                if (options.method === 'POST' && url.endsWith('/v2/online-checkout/payment-links')) {
                    const body = JSON.parse(options.body);
                    const order = { ...body.order, id: 'donation-order', state: 'OPEN', total_money: { amount: 105, currency: 'USD' } };
                    orders.set(order.id, order);
                    return new Response(JSON.stringify({ payment_link: { id: 'donation-link', order_id: order.id,
                        url: 'https://sandbox.square.link/u/example' }, related_resources: { orders: [order] } }));
                }
                if (url.endsWith('/v2/payments/test-payment')) return new Response(JSON.stringify({ payment: {
                    id: 'test-payment', order_id: 'donation-order', location_id: config.locationId, status: 'COMPLETED',
                    amount_money: { amount: 105, currency: 'USD' }, total_money: { amount: 105, currency: 'USD' }
                } }));
                if (url.endsWith('/v2/orders/donation-order')) return new Response(JSON.stringify({ order: orders.get('donation-order') }));
                throw new Error('Unexpected mocked Square request.');
            };
            const service = new TicketService(config, stores[0], pools[0], square);
            const freeInput = { ...input, couponCode: codes[2], idempotencyKey: randomUUID(),
                confirmRegistrantEmail: input.registrantEmail };
            const free = await service.checkout(freeInput);
            assert.equal(free.ticketStatus, 'free');
            assert.equal(free.amountCents, 0);
            assert.deepEqual(await service.checkout(freeInput), free);
            assert.equal((await stores[0].individualCoupons()).find(item => item.code === codes[2]).status, 'used');
            const paid = await service.checkout({ ...freeInput, couponCode: codes[3], idempotencyKey: randomUUID(), donationCents: 100 });
            assert.equal(paid.amountCents, 105);
            assert.equal(paid.ticketStatus, 'pending');
            assert.equal((await stores[0].individualCoupons()).find(item => item.code === codes[3]).status, 'reserved');
            await service.verifyPayment('test-payment');
            assert.equal((await stores[0].individualCoupons()).find(item => item.code === codes[3]).status, 'used');
        } finally {
            try {
                if (initialized) {
                    await pools[0].pool.query(`DELETE FROM gala_admission_tickets WHERE registration_id IN
                        (SELECT id FROM gala_ticket_registrations WHERE campaign = $1)`, [campaign]);
                    await pools[0].pool.query('DELETE FROM gala_individual_coupons WHERE campaign = $1', [campaign]);
                    await pools[0].pool.query('DELETE FROM gala_ticket_registrations WHERE campaign = $1', [campaign]);
                    await pools[0].pool.query('DELETE FROM gala_coupon_capacity WHERE campaign = $1', [campaign]);
                }
            } finally {
                await Promise.all(pools.map(pool => pool.close()));
            }
        }
    });

test('PostgreSQL persists unique confirmed tickets, atomic admission and leased email retries',
    { skip: !process.env.COUPON_TEST_DATABASE_URL }, async () => {
        assert.equal(process.env.SQUARE_ENVIRONMENT, 'sandbox', 'Use only the development sandbox database.');
        const campaign = `test:${randomUUID()}`;
        const pools = [new CouponStore(process.env.COUPON_TEST_DATABASE_URL), new CouponStore(process.env.COUPON_TEST_DATABASE_URL)];
        let initialized = false;
        let ticketTables = false;
        try {
            await pools[0].initialize(campaign);
            initialized = true;
            let stores = pools.map(pool => new TicketStore(pool.pool, campaign));
            await stores[0].initialize();
            ticketTables = true;
            const input = { adults: 2, children: 1, donationCents: 1234, idempotencyKey: randomUUID(),
                registrantName: 'Database QR Test', registrantEmail: 'db-test@example.com' };
            const rows = await Promise.all(Array.from({ length: 6 }, (_, index) => stores[index % 2].begin(input, 8034)));
            const row = rows[0];
            assert.equal(row.pricing_version, 1);
            assert.equal(new Set(rows.map(record => record.id)).size, 1);
            assert.equal(new Set(rows.map(record => record.booking_token)).size, 1);
            assert.equal(row.registrant_name, input.registrantName);
            assert.equal(row.registrant_email, input.registrantEmail);
            assert.deepEqual((await stores[0].booking(row.booking_token)).tickets, []);
            await assert.rejects(stores[0].begin({ ...input, children: 2 }, 9634), /different registration/);
            await stores[0].attachOrder(row.id, { orderId: 'test-order', paymentLinkId: 'test-link',
                url: 'https://sandbox.square.link/u/test' });
            await stores[1].attachOrder(row.id, { orderId: 'test-order' });
            assert.equal((await stores[0].byId(row.id)).checkout_url, 'https://sandbox.square.link/u/test');
            assert.equal((await stores[0].byId(row.id)).payment_link_id, 'test-link');
            await assert.rejects(stores[0].attachOrder(row.id, { orderId: 'different-order' }), /identity changed/);
            await Promise.all(Array.from({ length: 10 }, (_, index) => stores[index % 2].confirm(row.id, 'paid', 'test-payment')));
            const tickets = await stores[0].tickets(row.id);
            assert.deepEqual(tickets.map(item => item.kind), ['adult', 'adult', 'child']);
            assert.equal(tickets.length, 3);
            assert.equal(new Set(tickets.map(item => item.token)).size, 3);
            assert.ok(tickets.every(item => /^[0-9a-f]{48}$/.test(item.token)));
            assert.equal((await stores[0].booking(row.booking_token)).registrant_email, undefined);
            const priced = await stores[0].begin({ ...input, pricingVersion: 2, idempotencyKey: randomUUID() }, 9696);
            assert.equal((await stores[1].byId(priced.id)).pricing_version, 2);
            const otherCampaign = new TicketStore(pools[1].pool, `${campaign}:other-environment`);
            assert.equal(await otherCampaign.byId(row.id), null);
            assert.equal(await otherCampaign.byOrder('test-order'), null);
            assert.equal(await otherCampaign.byCheckoutKey(input.idempotencyKey), null);
            assert.equal(await otherCampaign.booking(row.booking_token), null);
            assert.equal(await otherCampaign.ticket(tickets[0].token), null);
            await assert.rejects(otherCampaign.checkIn(tickets[0].token), /not found/);
            await pools[1].close();
            pools[1] = new CouponStore(process.env.COUPON_TEST_DATABASE_URL);
            stores = pools.map(pool => new TicketStore(pool.pool, campaign));
            assert.deepEqual(await stores[1].tickets(row.id), tickets);
            const scans = await Promise.allSettled(Array.from({ length: 10 }, (_, index) => stores[index % 2].checkIn(tickets[0].token)));
            assert.equal(scans.filter(scan => scan.status === 'fulfilled').length, 1);
            for (const scan of scans.filter(scan => scan.status === 'rejected')) {
                assert.equal(scan.reason.status, 409);
                assert.match(scan.reason.message, /already been checked in/);
            }
            await stores[1].block(row.id, 'refund_review');
            await stores[0].confirm(row.id, 'paid', 'test-payment');
            await assert.rejects(stores[0].checkIn(tickets[1].token), /blocked/);
            assert.equal((await stores[0].ticket(tickets[1].token)).state, 'refund_review');
            assert.equal((await stores[0].tickets(row.id)).length, 3);

            const freeInput = { ...input, donationCents: 0, couponCode: 'GalaFreeAdmission', idempotencyKey: randomUUID() };
            const free = await stores[0].begin(freeInput, 0);
            await stores[0].attachOrder(free.id, { orderId: 'test-free' });
            await stores[0].confirm(free.id, 'free');
            const payload = { from: 'tickets@example.com', to: ['db-test@example.com'], text: 'Test ticket email' };
            const claims = await Promise.all(Array.from({ length: 6 }, (_, index) => stores[index % 2].claimEmail(free.id, payload)));
            assert.equal(claims.filter(Boolean).length, 1);
            const claim = claims.find(Boolean);
            assert.equal(claim.email_provider, 'resend');
            await stores[0].finishEmail(free.id, null, 'HTTP_503', claim.lease_token);
            assert.equal((await stores[0].byId(free.id)).email_state, 'failed');
            await assert.rejects(stores[0].correctRejectedEmail(free.booking_token, 'corrected@example.com', payload.from), /Only a confirmed/);
            await pools[0].pool.query(`UPDATE gala_ticket_registrations SET email_lease = now() - interval '1 second',
                email_first_attempt = now() - interval '19 hours 59 minutes' WHERE id = $1`, [free.id]);
            const retry = await stores[1].claimEmail(free.id, { ...payload, text: 'Changed payload must not replace the original' }, 'gmail');
            assert.deepEqual(retry.email_payload, payload);
            assert.equal(retry.email_provider, 'resend');
            assert.equal(retry.email_key, claim.email_key);
            await stores[0].finishEmail(free.id, 'stale-worker', null, claim.lease_token);
            assert.equal((await stores[0].byId(free.id)).email_state, 'sending');
            await stores[1].finishEmail(free.id, 'test-email-accepted', null, retry.lease_token);
            assert.equal((await stores[0].byId(free.id)).email_state, 'accepted');
            assert.equal(await stores[0].claimEmail(free.id, payload), null);
            await assert.rejects(stores[0].correctRejectedEmail(free.booking_token, 'corrected@example.com', payload.from), /Only a confirmed/);
            await pools[0].pool.query('UPDATE gala_ticket_registrations SET email_provider = NULL WHERE id = $1', [free.id]);
            await stores[0].initialize();
            assert.equal((await stores[0].byId(free.id)).email_provider, 'resend');
            assert.equal((await stores[0].byId(free.id)).email_state, 'accepted');

            const correction = await stores[0].begin({ ...freeInput, idempotencyKey: randomUUID() }, 0);
            await stores[0].attachOrder(correction.id, { orderId: 'test-email-correction' });
            await stores[0].confirm(correction.id, 'free');
            const correctionTickets = await stores[0].tickets(correction.id);
            const rejectedPayload = { ...payload, attachments: [{ filename: 'original-qr.png', content: 'unchanged-qr' }] };
            const rejectedClaim = await stores[0].claimEmail(correction.id, rejectedPayload);
            await assert.rejects(stores[1].correctRejectedEmail(correction.booking_token, 'corrected@example.com', payload.from), /Only a confirmed/);
            await stores[0].finishEmail(correction.id, null, 'HTTP_403', rejectedClaim.lease_token);
            await assert.rejects(stores[0].correctRejectedEmail(correction.booking_token, payload.to[0], payload.from), /already targets/);
            const corrections = await Promise.allSettled(Array.from({ length: 6 }, (_, index) =>
                stores[index % 2].correctRejectedEmail(correction.booking_token, 'corrected@example.com', 'new-sender@example.com', 'gmail',
                    ['ocoatickets@gmail.com', 'ocoa45069@gmail.com'])));
            assert.equal(corrections.filter(attempt => attempt.status === 'fulfilled').length, 1);
            for (const attempt of corrections.filter(attempt => attempt.status === 'rejected')) assert.equal(attempt.reason.status, 409);
            const corrected = await stores[0].byId(correction.id);
            assert.equal(corrected.registrant_email, correction.registrant_email);
            assert.equal(corrected.fingerprint, correction.fingerprint);
            assert.equal(corrected.order_id, 'test-email-correction');
            assert.deepEqual(await stores[1].tickets(correction.id), correctionTickets);
            assert.equal(corrected.email_state, 'pending');
            assert.equal(corrected.email_provider, 'gmail');
            assert.notEqual(corrected.email_key, rejectedClaim.email_key);
            assert.equal(corrected.email_first_attempt, null);
            assert.deepEqual(corrected.email_payload, { ...rejectedPayload, from: 'new-sender@example.com',
                to: ['corrected@example.com'], bcc: ['ocoatickets@gmail.com', 'ocoa45069@gmail.com'] });
            assert.equal(corrected.email_history.length, 1);
            assert.equal(corrected.email_history[0].previous_attempts_rejected, true);
            assert.equal(corrected.email_history[0].key, rejectedClaim.email_key);
            assert.deepEqual(corrected.email_history[0].payload, rejectedPayload);
            assert.equal(corrected.email_history[0].error, 'HTTP_403');
            assert.equal(corrected.email_history[0].provider, 'resend');
            const publicBooking = await stores[1].booking(correction.booking_token);
            assert.equal(publicBooking.email_history, undefined);
            assert.equal(publicBooking.email_payload, undefined);
            const correctedClaim = await stores[1].claimEmail(correction.id, rejectedPayload);
            assert.equal(correctedClaim.email_provider, 'gmail');
            assert.deepEqual(correctedClaim.email_payload, corrected.email_payload);
            await stores[0].finishEmail(correction.id, 'stale-rejected-worker', null, rejectedClaim.lease_token);
            assert.equal((await stores[1].byId(correction.id)).email_state, 'sending');
            await stores[1].finishEmail(correction.id, 'corrected-email-accepted', null, correctedClaim.lease_token);
            assert.equal((await stores[0].byId(correction.id)).email_state, 'accepted');
            await assert.rejects(stores[0].correctRejectedEmail(correction.booking_token, 'another@example.com', payload.from), /Only a confirmed/);

            const gmail = await stores[0].begin({ ...freeInput, idempotencyKey: randomUUID() }, 0);
            await stores[0].attachOrder(gmail.id, { orderId: 'test-gmail-uncertain' });
            await stores[0].confirm(gmail.id, 'free');
            const gmailClaim = await stores[0].claimEmail(gmail.id, payload, 'gmail');
            assert.equal(gmailClaim.email_provider, 'gmail');
            assert.equal(await stores[1].claimEmail(gmail.id, payload, 'gmail'), null);
            assert.equal((await stores[1].byId(gmail.id)).email_state, 'sending');
            await pools[0].pool.query("UPDATE gala_ticket_registrations SET email_lease = now() - interval '1 second' WHERE id = $1", [gmail.id]);
            assert.equal(await stores[1].claimEmail(gmail.id, payload, 'gmail'), null);
            assert.equal((await stores[0].byId(gmail.id)).email_state, 'review');
            assert.equal((await stores[0].byId(gmail.id)).email_error, 'GMAIL_DELIVERY_UNCERTAIN');
            assert.equal(await stores[0].claimEmail(gmail.id, payload, 'gmail'), null);
            assert.ok(!(await stores[0].emailQueue()).includes(gmail.id));

            const rejectedGmail = await stores[0].begin({ ...freeInput, idempotencyKey: randomUUID() }, 0);
            await stores[0].attachOrder(rejectedGmail.id, { orderId: 'test-gmail-rejected' });
            await stores[0].confirm(rejectedGmail.id, 'free');
            const firstGmail = await stores[0].claimEmail(rejectedGmail.id, payload, 'gmail');
            await stores[0].finishEmail(rejectedGmail.id, null, 'GMAIL_HTTP_429', firstGmail.lease_token);
            await pools[0].pool.query("UPDATE gala_ticket_registrations SET email_lease = now() - interval '1 second' WHERE id = $1", [rejectedGmail.id]);
            const secondGmail = await stores[1].claimEmail(rejectedGmail.id, { ...payload, text: 'Must remain frozen' }, 'resend');
            assert.equal(secondGmail.email_provider, 'gmail');
            assert.deepEqual(secondGmail.email_payload, payload);
            await stores[1].finishEmail(rejectedGmail.id, null, 'GMAIL_DELIVERY_UNCERTAIN', secondGmail.lease_token, true);
            assert.equal((await stores[0].byId(rejectedGmail.id)).email_state, 'review');
            assert.equal(await stores[0].claimEmail(rejectedGmail.id, payload, 'gmail'), null);

            const expired = await stores[0].begin({ ...freeInput, adults: 10, children: 0, idempotencyKey: randomUUID() }, 0);
            await stores[0].attachOrder(expired.id, { orderId: 'test-expired-email' });
            await stores[0].confirm(expired.id, 'free');
            const maximumTickets = await stores[0].tickets(expired.id);
            assert.equal(maximumTickets.length, 10);
            assert.equal(new Set(maximumTickets.map(item => item.token)).size, 10);
            await pools[0].pool.query(`UPDATE gala_ticket_registrations SET email_state = 'failed',
                email_first_attempt = now() - interval '20 hours' WHERE id = $1`, [expired.id]);
            assert.equal(await stores[1].claimEmail(expired.id, payload), null);
            assert.equal((await stores[0].byId(expired.id)).email_state, 'review');
            assert.ok(!(await stores[0].emailQueue()).includes(expired.id));

            const blocked = await stores[0].begin({ ...freeInput, idempotencyKey: randomUUID() }, 0);
            await stores[0].attachOrder(blocked.id, { orderId: 'test-blocked' });
            await stores[1].block(blocked.id, 'refund_review');
            await stores[0].confirm(blocked.id, 'free');
            assert.deepEqual(await stores[0].tickets(blocked.id), []);
            const olderKey = randomUUID();
            await pools[0].reserve(campaign, olderKey, 'older-coupon', 2);
            await pools[0].save(campaign, olderKey, { registered: true, orderId: 'test-older' });
            await assert.rejects(stores[0].begin({ ...freeInput, idempotencyKey: olderKey }, 0), /predates QR tickets/);
        } finally {
            try {
                if (ticketTables) {
                    await pools[0].pool.query(`DELETE FROM gala_admission_tickets WHERE registration_id IN
                        (SELECT id FROM gala_ticket_registrations WHERE campaign = $1)`, [campaign]);
                    await pools[0].pool.query('DELETE FROM gala_ticket_registrations WHERE campaign = $1', [campaign]);
                }
                if (initialized) {
                    await pools[0].pool.query('DELETE FROM gala_coupon_reservations WHERE campaign = $1', [campaign]);
                    await pools[0].pool.query('DELETE FROM gala_coupon_capacity WHERE campaign = $1', [campaign]);
                }
            } finally {
                await Promise.all(pools.map(pool => pool.close()));
            }
        }
    });
