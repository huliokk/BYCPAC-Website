'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { CouponStore } = require('./coupon-store');

test('PostgreSQL enforces exactly 100 tickets across concurrent processes, retries and reconnections',
    { skip: !process.env.COUPON_TEST_DATABASE_URL }, async () => {
        assert.equal(process.env.SQUARE_ENVIRONMENT, 'sandbox', 'Run database integration tests only on the development sandbox service.');
        const campaign = `test:${randomUUID()}`;
        const stores = [new CouponStore(process.env.COUPON_TEST_DATABASE_URL), new CouponStore(process.env.COUPON_TEST_DATABASE_URL)];
        let initialized = false;
        try {
            await stores[0].initialize(campaign);
            initialized = true;
            await stores[1].initialize(campaign);
            assert.equal(await stores[0].remaining(campaign), 100);
            const keys = Array.from({ length: 12 }, () => randomUUID());
            const results = await Promise.allSettled(keys.map((key, index) => stores[index % 2].reserve(campaign, key, key, 10)));
            assert.equal(results.filter(result => result.status === 'fulfilled').length, 10);
            for (const result of results.filter(result => result.status === 'rejected')) {
                assert.equal(result.reason.status, 409);
            }
            assert.equal(await stores[0].remaining(campaign), 0);
            const accepted = keys[results.findIndex(result => result.status === 'fulfilled')];
            await stores[1].reserve(campaign, accepted, accepted, 10);
            assert.equal(await stores[1].remaining(campaign), 0);
            await assert.rejects(stores[0].reserve(campaign, accepted, 'changed', 10), /different selection/);
            await stores[0].save(campaign, accepted, { registered: true, orderId: 'test-order' });
            await stores[1].close();
            stores[1] = new CouponStore(process.env.COUPON_TEST_DATABASE_URL);
            await stores[1].initialize(campaign);
            assert.equal(await stores[1].remaining(campaign), 0);
            assert.deepEqual(await stores[1].reserve(campaign, accepted, accepted, 10), { registered: true, orderId: 'test-order' });
        } finally {
            try {
                if (initialized) {
                    await stores[0].pool.query('DELETE FROM gala_coupon_reservations WHERE campaign = $1', [campaign]);
                    await stores[0].pool.query('DELETE FROM gala_coupon_capacity WHERE campaign = $1', [campaign]);
                }
            } finally {
                await Promise.all(stores.map(store => store.close()));
            }
        }
    });

test('PostgreSQL upgrades the old 20-ticket constraint while preserving completed and unfinished reservations',
    { skip: !process.env.COUPON_TEST_DATABASE_URL }, async () => {
        assert.equal(process.env.SQUARE_ENVIRONMENT, 'sandbox', 'Use only the development sandbox database.');
        const schema = `coupon_migration_${randomUUID().replaceAll('-', '')}`;
        const campaign = `test:${randomUUID()}`;
        const setup = new CouponStore(process.env.COUPON_TEST_DATABASE_URL);
        const url = new URL(process.env.COUPON_TEST_DATABASE_URL);
        url.searchParams.set('options', `${url.searchParams.get('options') || ''} -c search_path=${schema}`.trim());
        const stores = [new CouponStore(url.href), new CouponStore(url.href)];
        let created = false;
        try {
            await setup.pool.query(`CREATE SCHEMA ${schema}`);
            created = true;
            await stores[0].pool.query(`
                CREATE TABLE gala_coupon_capacity (
                    campaign TEXT PRIMARY KEY,
                    reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved BETWEEN 0 AND 20)
                );
                CREATE TABLE gala_coupon_reservations (
                    campaign TEXT NOT NULL REFERENCES gala_coupon_capacity(campaign),
                    checkout_key UUID NOT NULL,
                    fingerprint TEXT NOT NULL,
                    tickets INTEGER NOT NULL CHECK (tickets BETWEEN 1 AND 10),
                    response JSONB,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    PRIMARY KEY (campaign, checkout_key)
                )`);
            const completedKey = randomUUID();
            const unfinishedKey = randomUUID();
            const response = { registered: true, orderId: 'existing-test-order' };
            await stores[0].pool.query('INSERT INTO gala_coupon_capacity VALUES ($1, 20)', [campaign]);
            await stores[0].pool.query(`INSERT INTO gala_coupon_reservations
                (campaign,checkout_key,fingerprint,tickets,response)
                VALUES ($1,$2,$3,10,$4),($1,$5,$6,10,NULL)`,
                [campaign, completedKey, completedKey, JSON.stringify(response), unfinishedKey, unfinishedKey]);
            await stores[0].initialize(campaign);
            await stores[1].initialize(campaign);
            assert.equal(await stores[0].remaining(campaign), 80);
            assert.deepEqual(await stores[1].reserve(campaign, completedKey, completedKey, 10), response);
            assert.equal(await stores[1].reserve(campaign, unfinishedKey, unfinishedKey, 10), null);
            assert.equal(await stores[0].remaining(campaign), 80);
            const newKey = randomUUID();
            await stores[0].reserve(campaign, newKey, newKey, 10);
            assert.equal(await stores[1].remaining(campaign), 70);
            const paymentKey = randomUUID();
            await stores[0].reserve(campaign, paymentKey, paymentKey, 2);
            await stores[0].save(campaign, paymentKey, {
                orderId: 'canceled-payment-order', paymentLinkId: 'canceled-payment-link'
            });
            assert.equal(await stores[1].remaining(campaign), 68);
            await assert.rejects(stores[1].release(campaign, paymentKey, 'canceled-payment-order', 'other-link'),
                /does not match/);
            assert.equal(await stores[0].remaining(campaign), 68);
            assert.equal(await stores[1].release(campaign, paymentKey, 'canceled-payment-order', 'canceled-payment-link'), true);
            assert.equal(await stores[0].remaining(campaign), 70);
            assert.equal(await stores[0].release(campaign, paymentKey, 'canceled-payment-order', 'canceled-payment-link'), false);
            assert.equal(await stores[1].remaining(campaign), 70);
            await assert.rejects(stores[0].pool.query(
                'UPDATE gala_coupon_capacity SET reserved = 101 WHERE campaign = $1', [campaign]),
                error => error.code === '23514');
            assert.equal(await stores[0].remaining(campaign), 70);
        } finally {
            await Promise.all(stores.map(store => store.close()));
            try {
                if (created) await setup.pool.query(`DROP SCHEMA ${schema} CASCADE`);
            } finally {
                await setup.close();
            }
        }
    });
