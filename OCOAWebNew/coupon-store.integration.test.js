'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { CouponStore } = require('./coupon-store');

test('PostgreSQL enforces exactly 20 tickets across concurrent processes, retries and reconnections',
    { skip: !process.env.COUPON_TEST_DATABASE_URL }, async () => {
        assert.equal(process.env.SQUARE_ENVIRONMENT, 'sandbox', 'Run database integration tests only on the development sandbox service.');
        const campaign = `test:${randomUUID()}`;
        const stores = [new CouponStore(process.env.COUPON_TEST_DATABASE_URL), new CouponStore(process.env.COUPON_TEST_DATABASE_URL)];
        let initialized = false;
        try {
            await stores[0].initialize(campaign);
            initialized = true;
            await stores[1].initialize(campaign);
            const keys = Array.from({ length: 6 }, () => randomUUID());
            const results = await Promise.allSettled(keys.map((key, index) => stores[index % 2].reserve(campaign, key, key, 5)));
            assert.equal(results.filter(result => result.status === 'fulfilled').length, 4);
            for (const result of results.filter(result => result.status === 'rejected')) {
                assert.equal(result.reason.status, 409);
            }
            assert.equal(await stores[0].remaining(campaign), 0);
            const accepted = keys[results.findIndex(result => result.status === 'fulfilled')];
            await stores[1].reserve(campaign, accepted, accepted, 5);
            assert.equal(await stores[1].remaining(campaign), 0);
            await assert.rejects(stores[0].reserve(campaign, accepted, 'changed', 5), /different selection/);
            await stores[0].save(campaign, accepted, { registered: true, orderId: 'test-order' });
            await stores[1].close();
            stores[1] = new CouponStore(process.env.COUPON_TEST_DATABASE_URL);
            await stores[1].initialize(campaign);
            assert.equal(await stores[1].remaining(campaign), 0);
            assert.deepEqual(await stores[1].reserve(campaign, accepted, accepted, 5), { registered: true, orderId: 'test-order' });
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
