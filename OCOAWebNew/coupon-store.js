'use strict';

const { Pool } = require('pg');
const complimentaryTicketLimit = 100;

function couponError(message, status = 400) {
    const error = new Error(message);
    error.status = status;
    error.rejected = true;
    return error;
}

class CouponStore {
    constructor(connectionString) {
        this.pool = new Pool({ connectionString, max: 5, connectionTimeoutMillis: 10000, statement_timeout: 10000 });
        this.pool.on('error', error => console.error('Coupon database connection failed:', error.code || error.name));
    }

    async initialize(campaign) {
        await this.pool.query(`
            CREATE TABLE IF NOT EXISTS gala_coupon_capacity (
                campaign TEXT PRIMARY KEY,
                reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved BETWEEN 0 AND ${complimentaryTicketLimit})
            );
            CREATE TABLE IF NOT EXISTS gala_coupon_reservations (
                campaign TEXT NOT NULL REFERENCES gala_coupon_capacity(campaign),
                checkout_key UUID NOT NULL,
                fingerprint TEXT NOT NULL,
                tickets INTEGER NOT NULL CHECK (tickets BETWEEN 1 AND 10),
                response JSONB,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (campaign, checkout_key)
            )`);
        await this.pool.query(`
            ALTER TABLE gala_coupon_capacity
                DROP CONSTRAINT IF EXISTS gala_coupon_capacity_reserved_check,
                ADD CONSTRAINT gala_coupon_capacity_reserved_check
                    CHECK (reserved BETWEEN 0 AND ${complimentaryTicketLimit})`);
        await this.pool.query('INSERT INTO gala_coupon_capacity(campaign) VALUES ($1) ON CONFLICT DO NOTHING', [campaign]);
    }

    async remaining(campaign) {
        const result = await this.pool.query('SELECT reserved FROM gala_coupon_capacity WHERE campaign = $1', [campaign]);
        if (result.rows.length !== 1) throw new Error('Coupon campaign is not initialized.');
        return complimentaryTicketLimit - result.rows[0].reserved;
    }

    async reserve(campaign, key, fingerprint, tickets) {
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            const capacity = await client.query('SELECT reserved FROM gala_coupon_capacity WHERE campaign = $1 FOR UPDATE', [campaign]);
            if (capacity.rows.length !== 1) throw new Error('Coupon campaign is not initialized.');
            const previous = await client.query(
                'SELECT fingerprint, response FROM gala_coupon_reservations WHERE campaign = $1 AND checkout_key = $2',
                [campaign, key]);
            if (previous.rows.length) {
                if (previous.rows[0].fingerprint !== fingerprint) {
                    throw couponError('This registration key already belongs to a different selection.', 409);
                }
                await client.query('COMMIT');
                return previous.rows[0].response;
            }
            if (capacity.rows[0].reserved + tickets > complimentaryTicketLimit) {
                throw couponError(`Only ${complimentaryTicketLimit - capacity.rows[0].reserved} complimentary tickets remain. Reduce your selection or remove the coupon.`, 409);
            }
            await client.query(
                'INSERT INTO gala_coupon_reservations(campaign, checkout_key, fingerprint, tickets) VALUES ($1, $2, $3, $4)',
                [campaign, key, fingerprint, tickets]);
            await client.query('UPDATE gala_coupon_capacity SET reserved = reserved + $2 WHERE campaign = $1', [campaign, tickets]);
            await client.query('COMMIT');
            return null;
        } catch (error) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('Coupon reservation rollback failed:', rollbackError.code || rollbackError.name);
            }
            throw error;
        } finally {
            client.release();
        }
    }

    async save(campaign, key, response) {
        const result = await this.pool.query(
            'UPDATE gala_coupon_reservations SET response = $3 WHERE campaign = $1 AND checkout_key = $2 RETURNING checkout_key',
            [campaign, key, JSON.stringify(response)]);
        if (result.rowCount !== 1) throw new Error('Coupon reservation could not be saved.');
    }

    async release(campaign, key, orderId, paymentLinkId) {
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            const capacity = await client.query('SELECT reserved FROM gala_coupon_capacity WHERE campaign = $1 FOR UPDATE', [campaign]);
            if (capacity.rows.length !== 1) throw new Error('Coupon campaign is not initialized.');
            const previous = await client.query(
                'SELECT tickets, response FROM gala_coupon_reservations WHERE campaign = $1 AND checkout_key = $2 FOR UPDATE',
                [campaign, key]);
            if (!previous.rows.length) {
                await client.query('COMMIT');
                return false;
            }
            const response = previous.rows[0].response;
            if (!response || response.orderId !== orderId || response.paymentLinkId !== paymentLinkId ||
                response.registered === true) {
                throw new Error('Coupon reservation does not match the canceled Square order.');
            }
            const removed = await client.query(
                'DELETE FROM gala_coupon_reservations WHERE campaign = $1 AND checkout_key = $2 RETURNING tickets',
                [campaign, key]);
            const updated = await client.query(
                'UPDATE gala_coupon_capacity SET reserved = reserved - $2 WHERE campaign = $1 AND reserved >= $2 RETURNING reserved',
                [campaign, removed.rows[0].tickets]);
            if (updated.rowCount !== 1) throw new Error('Coupon reservation capacity could not be released.');
            await client.query('COMMIT');
            return true;
        } catch (error) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('Coupon release rollback failed:', rollbackError.code || rollbackError.name);
            }
            throw error;
        } finally {
            client.release();
        }
    }

    close() {
        return this.pool.end();
    }
}

module.exports = { CouponStore, couponError };
