'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { CouponStore } = require('./coupon-store');
const { TicketStore } = require('./ticket-store');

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
            assert.equal(new Set(rows.map(record => record.id)).size, 1);
            assert.equal(new Set(rows.map(record => record.booking_token)).size, 1);
            assert.equal(row.registrant_name, input.registrantName);
            assert.equal(row.registrant_email, input.registrantEmail);
            assert.deepEqual((await stores[0].booking(row.booking_token)).tickets, []);
            await assert.rejects(stores[0].begin({ ...input, children: 2 }, 9634), /different registration/);
            await stores[0].attachOrder(row.id, { orderId: 'test-order', url: 'https://sandbox.square.link/u/test' });
            await stores[1].attachOrder(row.id, { orderId: 'test-order' });
            assert.equal((await stores[0].byId(row.id)).checkout_url, 'https://sandbox.square.link/u/test');
            await assert.rejects(stores[0].attachOrder(row.id, { orderId: 'different-order' }), /identity changed/);
            await Promise.all(Array.from({ length: 10 }, (_, index) => stores[index % 2].confirm(row.id, 'paid', 'test-payment')));
            const tickets = await stores[0].tickets(row.id);
            assert.deepEqual(tickets.map(item => item.kind), ['adult', 'adult', 'child']);
            assert.equal(tickets.length, 3);
            assert.equal(new Set(tickets.map(item => item.token)).size, 3);
            assert.ok(tickets.every(item => /^[0-9a-f]{48}$/.test(item.token)));
            assert.equal((await stores[0].booking(row.booking_token)).registrant_email, undefined);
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
            await stores[0].finishEmail(free.id, null, 'HTTP_503', claim.lease_token);
            assert.equal((await stores[0].byId(free.id)).email_state, 'failed');
            await assert.rejects(stores[0].correctRejectedEmail(free.booking_token, 'corrected@example.com', payload.from), /Only a confirmed/);
            await pools[0].pool.query(`UPDATE gala_ticket_registrations SET email_lease = now() - interval '1 second',
                email_first_attempt = now() - interval '19 hours 59 minutes' WHERE id = $1`, [free.id]);
            const retry = await stores[1].claimEmail(free.id, { ...payload, text: 'Changed payload must not replace the original' });
            assert.deepEqual(retry.email_payload, payload);
            assert.equal(retry.email_key, claim.email_key);
            await stores[0].finishEmail(free.id, 'stale-worker', null, claim.lease_token);
            assert.equal((await stores[0].byId(free.id)).email_state, 'sending');
            await stores[1].finishEmail(free.id, 'test-email-accepted', null, retry.lease_token);
            assert.equal((await stores[0].byId(free.id)).email_state, 'accepted');
            assert.equal(await stores[0].claimEmail(free.id, payload), null);
            await assert.rejects(stores[0].correctRejectedEmail(free.booking_token, 'corrected@example.com', payload.from), /Only a confirmed/);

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
                stores[index % 2].correctRejectedEmail(correction.booking_token, 'corrected@example.com', 'new-sender@example.com')));
            assert.equal(corrections.filter(attempt => attempt.status === 'fulfilled').length, 1);
            for (const attempt of corrections.filter(attempt => attempt.status === 'rejected')) assert.equal(attempt.reason.status, 409);
            const corrected = await stores[0].byId(correction.id);
            assert.equal(corrected.registrant_email, correction.registrant_email);
            assert.equal(corrected.fingerprint, correction.fingerprint);
            assert.equal(corrected.order_id, 'test-email-correction');
            assert.deepEqual(await stores[1].tickets(correction.id), correctionTickets);
            assert.equal(corrected.email_state, 'pending');
            assert.notEqual(corrected.email_key, rejectedClaim.email_key);
            assert.equal(corrected.email_first_attempt, null);
            assert.deepEqual(corrected.email_payload, { ...rejectedPayload, from: 'new-sender@example.com', to: ['corrected@example.com'] });
            assert.equal(corrected.email_history.length, 1);
            assert.equal(corrected.email_history[0].previous_attempts_rejected, true);
            assert.equal(corrected.email_history[0].key, rejectedClaim.email_key);
            assert.deepEqual(corrected.email_history[0].payload, rejectedPayload);
            assert.equal(corrected.email_history[0].error, 'HTTP_403');
            const publicBooking = await stores[1].booking(correction.booking_token);
            assert.equal(publicBooking.email_history, undefined);
            assert.equal(publicBooking.email_payload, undefined);
            const correctedClaim = await stores[1].claimEmail(correction.id, rejectedPayload);
            assert.deepEqual(correctedClaim.email_payload, corrected.email_payload);
            await stores[0].finishEmail(correction.id, 'stale-rejected-worker', null, rejectedClaim.lease_token);
            assert.equal((await stores[1].byId(correction.id)).email_state, 'sending');
            await stores[1].finishEmail(correction.id, 'corrected-email-accepted', null, correctedClaim.lease_token);
            assert.equal((await stores[0].byId(correction.id)).email_state, 'accepted');
            await assert.rejects(stores[0].correctRejectedEmail(correction.booking_token, 'another@example.com', payload.from), /Only a confirmed/);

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
