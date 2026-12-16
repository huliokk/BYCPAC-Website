'use strict';

const { randomUUID, randomBytes } = require('node:crypto');
const { couponError } = require('./coupon-store');
const { registrationFingerprint } = require('./coupon-registration');
const { isIndividualCoupon, individualCouponDeadline } = require('./ticket-order');

const token = () => randomBytes(24).toString('hex');

class TicketStore {
    constructor(pool, campaign) {
        this.pool = pool;
        this.campaign = campaign;
    }

    async initialize() {
        await this.pool.query(`
            CREATE TABLE IF NOT EXISTS gala_ticket_registrations (
                id UUID PRIMARY KEY,
                campaign TEXT NOT NULL,
                checkout_key UUID NOT NULL,
                fingerprint TEXT NOT NULL,
                booking_token TEXT UNIQUE NOT NULL,
                adults INTEGER NOT NULL CHECK (adults BETWEEN 0 AND 10),
                children INTEGER NOT NULL CHECK (children BETWEEN 0 AND 10),
                donation_cents INTEGER NOT NULL CHECK (donation_cents BETWEEN 0 AND 50000),
                expected_cents INTEGER NOT NULL CHECK (expected_cents >= 0),
                coupon_code TEXT NOT NULL,
                registrant_name TEXT NOT NULL,
                registrant_email TEXT NOT NULL,
                order_id TEXT,
                payment_link_id TEXT,
                checkout_url TEXT,
                payment_id TEXT,
                payment_status TEXT NOT NULL DEFAULT 'PENDING',
                state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','free','paid','refund_review','cancelled')),
                email_state TEXT NOT NULL DEFAULT 'none' CHECK (email_state IN ('none','pending','sending','accepted','failed','review')),
                email_key UUID NOT NULL,
                email_payload JSONB,
                email_first_attempt TIMESTAMPTZ,
                email_lease TIMESTAMPTZ,
                email_id TEXT,
                email_error TEXT,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                UNIQUE (campaign, checkout_key),
                UNIQUE (campaign, order_id),
                CHECK (adults + children BETWEEN 1 AND 10)
            );
            CREATE TABLE IF NOT EXISTS gala_admission_tickets (
                id UUID PRIMARY KEY,
                registration_id UUID NOT NULL REFERENCES gala_ticket_registrations(id),
                token TEXT UNIQUE NOT NULL,
                ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 10),
                kind TEXT NOT NULL CHECK (kind IN ('adult','child')),
                checked_in_at TIMESTAMPTZ,
                UNIQUE (registration_id, ordinal)
            );
            CREATE TABLE IF NOT EXISTS gala_individual_coupons (
                campaign TEXT NOT NULL,
                code TEXT NOT NULL,
                reserved_registration UUID REFERENCES gala_ticket_registrations(id),
                redeemed_at TIMESTAMPTZ,
                disabled_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (campaign, code),
                UNIQUE (reserved_registration)
            );
            ALTER TABLE gala_ticket_registrations
                ADD COLUMN IF NOT EXISTS email_history JSONB NOT NULL DEFAULT '[]'::jsonb;
            ALTER TABLE gala_ticket_registrations
                ADD COLUMN IF NOT EXISTS payment_link_id TEXT;
            ALTER TABLE gala_ticket_registrations
                ADD COLUMN IF NOT EXISTS email_provider TEXT CHECK (email_provider IN ('resend','gmail'));
            ALTER TABLE gala_ticket_registrations
                ADD COLUMN IF NOT EXISTS pricing_version INTEGER NOT NULL DEFAULT 1;
            UPDATE gala_ticket_registrations SET email_provider = 'resend'
                WHERE email_provider IS NULL AND email_payload IS NOT NULL`);
    }

    async transaction(run) {
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            const result = await run(client);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('Ticket transaction rollback failed:', rollbackError.code || rollbackError.name);
            }
            throw error;
        } finally {
            client.release();
        }
    }

    async begin(input, expected) {
        const fingerprint = registrationFingerprint(input);
        return this.transaction(async client => {
            const existing = await client.query(
                'SELECT id FROM gala_ticket_registrations WHERE campaign = $1 AND checkout_key = $2',
                [this.campaign, input.idempotencyKey]);
            if (!existing.rows.length && input.couponCode) {
                const older = await client.query(
                    'SELECT response FROM gala_coupon_reservations WHERE campaign = $1 AND checkout_key = $2',
                    [this.campaign, input.idempotencyKey]);
                if (older.rows.length && older.rows[0].response) {
                    throw couponError('This older registration predates QR tickets. Contact the organizer rather than registering twice.', 409);
                }
            }
            const inserted = await client.query(`INSERT INTO gala_ticket_registrations
                (id,campaign,checkout_key,fingerprint,booking_token,adults,children,donation_cents,expected_cents,
                 coupon_code,registrant_name,registrant_email,email_key,pricing_version)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (campaign,checkout_key) DO NOTHING RETURNING id`,
            [randomUUID(), this.campaign, input.idempotencyKey, fingerprint, token(), input.adults, input.children,
                input.donationCents, expected, input.couponCode || '', input.registrantName, input.registrantEmail, randomUUID(),
                input.pricingVersion || 1]);
            const result = await client.query(
                'SELECT * FROM gala_ticket_registrations WHERE campaign = $1 AND checkout_key = $2 FOR UPDATE',
                [this.campaign, input.idempotencyKey]);
            if (result.rows[0].fingerprint !== fingerprint) throw couponError('This checkout key belongs to a different registration.', 409);
            if (inserted.rowCount && isIndividualCoupon(input.couponCode)) {
                const reserved = await client.query(`UPDATE gala_individual_coupons SET reserved_registration = $3
                    WHERE campaign = $1 AND code = $2 AND reserved_registration IS NULL AND redeemed_at IS NULL
                    AND disabled_at IS NULL AND now() < $4 RETURNING code`,
                [this.campaign, input.couponCode, result.rows[0].id, new Date(individualCouponDeadline)]);
                if (!reserved.rowCount) throw couponError('This coupon is invalid, expired, or already in use.', 409);
            }
            return result.rows[0];
        });
    }

    async individualCouponAvailable(code) {
        if (!isIndividualCoupon(code)) return false;
        const result = await this.pool.query(`SELECT 1 FROM gala_individual_coupons
            WHERE campaign = $1 AND code = $2 AND reserved_registration IS NULL
            AND redeemed_at IS NULL AND disabled_at IS NULL AND now() < $3`,
        [this.campaign, code, new Date(individualCouponDeadline)]);
        return result.rowCount === 1;
    }

    async generateIndividualCoupons(count) {
        if (!Number.isInteger(count) || count < 1 || count > 300) throw couponError('Choose between 1 and 300 codes.');
        return this.transaction(async client => {
            const codes = Array.from({ length: count }, () => `OCOA-${randomBytes(12).toString('hex').toUpperCase()}`);
            await client.query(`INSERT INTO gala_individual_coupons (campaign,code)
                SELECT $1, unnest($2::text[])`, [this.campaign, codes]);
            return codes;
        });
    }

    async individualCoupons() {
        const result = await this.pool.query(`SELECT c.code,
            CASE WHEN c.redeemed_at IS NOT NULL THEN 'used'
                 WHEN c.reserved_registration IS NOT NULL THEN 'reserved'
                 WHEN c.disabled_at IS NOT NULL THEN 'disabled'
                 WHEN now() >= $2 THEN 'expired' ELSE 'available' END AS status,
            r.order_id
            FROM gala_individual_coupons c
            LEFT JOIN gala_ticket_registrations r ON r.id = c.reserved_registration
            WHERE c.campaign = $1 ORDER BY c.created_at,c.code`,
        [this.campaign, new Date(individualCouponDeadline)]);
        return result.rows;
    }

    async disableIndividualCoupon(code) {
        if (!isIndividualCoupon(code)) throw couponError('Invalid coupon code.');
        const result = await this.pool.query(`UPDATE gala_individual_coupons SET disabled_at = now()
            WHERE campaign = $1 AND code = $2 AND reserved_registration IS NULL
            AND redeemed_at IS NULL AND disabled_at IS NULL RETURNING code`, [this.campaign, code]);
        if (!result.rowCount) throw couponError('Coupon is not available to disable.', 409);
    }

    async holdCanceledIndividualCoupon(code, checkoutKey, orderId, linkId) {
        return this.transaction(async client => {
            const result = await client.query(`SELECT id,state,order_id,payment_link_id,payment_id FROM gala_ticket_registrations
                WHERE campaign = $1 AND checkout_key = $2 FOR UPDATE`, [this.campaign, checkoutKey]);
            const registration = result.rows[0];
            if (!registration || registration.order_id !== orderId || registration.payment_link_id !== linkId ||
                registration.payment_id || !['pending', 'cancelled'].includes(registration.state)) {
                throw new Error('Coupon registration does not match the canceled Square order.');
            }
            const coupon = await client.query(`SELECT code FROM gala_individual_coupons
                WHERE campaign = $1 AND code = $2 AND reserved_registration = $3 AND redeemed_at IS NULL FOR UPDATE`,
            [this.campaign, code, registration.id]);
            if (!coupon.rowCount) throw new Error('Coupon reservation could not be verified.');
            await client.query("UPDATE gala_ticket_registrations SET state = 'cancelled', payment_status = 'CANCELED' WHERE id = $1",
                [registration.id]);
        });
    }

    async byId(id) {
        const result = await this.pool.query('SELECT * FROM gala_ticket_registrations WHERE campaign = $1 AND id = $2', [this.campaign, id]);
        return result.rows[0] || null;
    }

    async byOrder(orderId) {
        const result = await this.pool.query('SELECT * FROM gala_ticket_registrations WHERE campaign = $1 AND order_id = $2',
            [this.campaign, orderId]);
        return result.rows[0] || null;
    }

    async byCheckoutKey(key) {
        const result = await this.pool.query('SELECT * FROM gala_ticket_registrations WHERE campaign = $1 AND checkout_key = $2',
            [this.campaign, key]);
        return result.rows[0] || null;
    }

    async attachOrder(id, result) {
        return this.transaction(async client => {
            const current = await client.query('SELECT order_id,payment_link_id FROM gala_ticket_registrations WHERE campaign = $1 AND id = $2 FOR UPDATE',
                [this.campaign, id]);
            if (!current.rows.length ||
                (current.rows[0].order_id && current.rows[0].order_id !== result.orderId) ||
                (current.rows[0].payment_link_id && result.paymentLinkId &&
                    current.rows[0].payment_link_id !== result.paymentLinkId)) {
                throw new Error('Registration order identity changed.');
            }
            await client.query(`UPDATE gala_ticket_registrations
                SET order_id = $2, checkout_url = COALESCE($3,checkout_url),
                    payment_link_id = COALESCE($4,payment_link_id) WHERE id = $1`,
            [id, result.orderId, result.url || null, result.paymentLinkId || null]);
        });
    }

    async confirm(id, kind, paymentId = null) {
        if (!['free', 'paid'].includes(kind)) throw new Error('Invalid ticket confirmation state.');
        return this.transaction(async client => {
            const result = await client.query('SELECT * FROM gala_ticket_registrations WHERE campaign = $1 AND id = $2 FOR UPDATE',
                [this.campaign, id]);
            const registration = result.rows[0];
            if (!registration || !registration.order_id) throw new Error('Cannot confirm an unknown registration.');
            if (['refund_review', 'cancelled'].includes(registration.state)) return;
            if (registration.state !== 'pending') {
                if (registration.state !== kind || registration.payment_id !== paymentId) throw new Error('Ticket confirmation identity changed.');
                return;
            }
            if (isIndividualCoupon(registration.coupon_code)) {
                const redeemed = await client.query(`UPDATE gala_individual_coupons SET redeemed_at = now()
                    WHERE campaign = $1 AND code = $2 AND reserved_registration = $3
                    AND redeemed_at IS NULL RETURNING code`, [this.campaign, registration.coupon_code, id]);
                if (!redeemed.rowCount) throw new Error('Coupon reservation cannot be confirmed.');
            }
            for (let ordinal = 1; ordinal <= registration.adults + registration.children; ordinal++) {
                await client.query('INSERT INTO gala_admission_tickets(id,registration_id,token,ordinal,kind) VALUES ($1,$2,$3,$4,$5)',
                    [randomUUID(), id, token(), ordinal, ordinal <= registration.adults ? 'adult' : 'child']);
            }
            await client.query(`UPDATE gala_ticket_registrations SET state = $2, payment_id = $3,
                payment_status = 'COMPLETED', email_state = 'pending' WHERE id = $1`, [id, kind, paymentId]);
        });
    }

    async paymentStatus(id, status) {
        await this.pool.query("UPDATE gala_ticket_registrations SET payment_status = $2 WHERE id = $1 AND campaign = $3 AND state = 'pending'",
            [id, status, this.campaign]);
    }

    async block(id, state) {
        if (!['refund_review', 'cancelled'].includes(state)) throw new Error('Invalid blocked ticket state.');
        await this.pool.query(`UPDATE gala_ticket_registrations SET state = $2, payment_status = $3
            WHERE id = $1 AND campaign = $4`, [id, state, state === 'refund_review' ? 'REFUND_REVIEW' : 'CANCELED', this.campaign]);
    }

    async tickets(id) {
        const result = await this.pool.query(`SELECT t.token,t.ordinal,t.kind,t.checked_in_at FROM gala_admission_tickets t
            JOIN gala_ticket_registrations r ON r.id = t.registration_id WHERE r.id = $1 AND r.campaign = $2 ORDER BY t.ordinal`,
        [id, this.campaign]);
        return result.rows;
    }

    async booking(bookingToken) {
        const result = await this.pool.query(`SELECT id,state,order_id,adults,children,donation_cents,expected_cents,payment_status,email_state,email_provider
            FROM gala_ticket_registrations WHERE booking_token = $1 AND campaign = $2`, [bookingToken, this.campaign]);
        if (!result.rows.length) return null;
        return { ...result.rows[0], tickets: await this.tickets(result.rows[0].id) };
    }

    async ticket(ticketToken) {
        const result = await this.pool.query(`SELECT t.kind,t.ordinal,t.checked_in_at,r.state FROM gala_admission_tickets t
            JOIN gala_ticket_registrations r ON r.id = t.registration_id WHERE t.token = $1 AND r.campaign = $2`,
        [ticketToken, this.campaign]);
        return result.rows[0] || null;
    }

    async checkIn(ticketToken) {
        return this.transaction(async client => {
            const result = await client.query(`SELECT t.id,t.checked_in_at,r.state FROM gala_admission_tickets t
                JOIN gala_ticket_registrations r ON r.id = t.registration_id
                WHERE t.token = $1 AND r.campaign = $2 FOR UPDATE OF r,t`, [ticketToken, this.campaign]);
            const ticket = result.rows[0];
            if (!ticket) throw couponError('Ticket not found.', 404);
            if (!['free', 'paid'].includes(ticket.state)) throw couponError('Ticket is blocked. Contact the organizer.', 409);
            if (ticket.checked_in_at) throw couponError('Ticket has already been checked in.', 409);
            const checked = await client.query('UPDATE gala_admission_tickets SET checked_in_at = now() WHERE id = $1 RETURNING checked_in_at',
                [ticket.id]);
            return { checkedInAt: checked.rows[0].checked_in_at };
        });
    }

    async emailQueue() {
        const result = await this.pool.query(`SELECT id FROM gala_ticket_registrations WHERE campaign = $1 AND state IN ('free','paid')
            AND email_state IN ('pending','failed','sending') AND (email_lease IS NULL OR email_lease < now())
            ORDER BY email_lease NULLS FIRST,created_at LIMIT 5`, [this.campaign]);
        return result.rows.map(row => row.id);
    }

    async correctRejectedEmail(bookingToken, email, from, provider = 'resend', bcc) {
        if (!['resend', 'gmail'].includes(provider)) throw new Error('Invalid ticket email provider.');
        return this.transaction(async client => {
            const result = await client.query(`SELECT * FROM gala_ticket_registrations
                WHERE booking_token = $1 AND campaign = $2 FOR UPDATE`, [bookingToken, this.campaign]);
            const registration = result.rows[0];
            if (!registration) throw couponError('Registration not found.', 404);
            if (!['free', 'paid'].includes(registration.state) || registration.email_state !== 'failed' ||
                registration.email_error !== 'HTTP_403' || registration.email_id || !registration.email_payload) {
                throw couponError('Only a confirmed registration with a rejected HTTP 403 email can be corrected. Do not resend accepted, active or uncertain deliveries.', 409);
            }
            const previous = registration.email_payload;
            if (registration.email_provider === provider && previous.from === from &&
                Array.isArray(previous.to) && previous.to.length === 1 && previous.to[0] === email) {
                throw couponError('This email already targets that address. Normal retries preserve its existing delivery key.', 409);
            }
            if (!Array.isArray(bcc) || !bcc.length ||
                bcc.some(address => typeof address !== 'string' || !address.trim())) {
                throw new Error('Ticket email BCC is required.');
            }
            const payload = { ...previous, from, to: [email], bcc };
            await client.query(`UPDATE gala_ticket_registrations SET
                email_history = email_history || jsonb_build_array(jsonb_build_object(
                    'corrected_at',now(),'previous_attempts_rejected',true,'key',email_key,
                    'payload',email_payload,'provider',email_provider,'first_attempt',email_first_attempt,'error',email_error)),
                email_payload = $2::jsonb,email_key = $3,email_first_attempt = NULL,email_lease = NULL,
                email_id = NULL,email_error = NULL,email_state = 'pending',email_provider = $4 WHERE id = $1`,
            [registration.id, JSON.stringify(payload), randomUUID(), provider]);
            return { emailState: 'pending' };
        });
    }

    async claimEmail(id, payload, provider = 'resend') {
        if (!['resend', 'gmail'].includes(provider)) throw new Error('Invalid ticket email provider.');
        const result = await this.pool.query(`UPDATE gala_ticket_registrations SET email_state = 'sending',
            email_payload = COALESCE(email_payload,$2::jsonb), email_first_attempt = COALESCE(email_first_attempt,now()),
            email_provider = COALESCE(email_provider,$4),
            email_lease = now() + interval '2 minutes' WHERE id = $1 AND campaign = $3 AND state IN ('free','paid')
            AND email_state IN ('pending','failed','sending') AND (email_lease IS NULL OR email_lease < now())
            AND (COALESCE(email_provider,$4) = 'resend' OR email_state <> 'sending')
            AND (email_first_attempt IS NULL OR email_first_attempt > now() - interval '20 hours')
            RETURNING email_payload,email_key,email_provider,email_lease::text AS lease_token`,
        [id, JSON.stringify(payload), this.campaign, provider]);
        if (result.rows.length) return result.rows[0];
        const uncertain = await this.pool.query(`UPDATE gala_ticket_registrations
            SET email_state = 'review',email_error = 'GMAIL_DELIVERY_UNCERTAIN'
            WHERE id = $1 AND campaign = $2 AND email_provider = 'gmail' AND email_state = 'sending'
            AND (email_lease IS NULL OR email_lease < now()) RETURNING id`, [id, this.campaign]);
        if (uncertain.rowCount) console.error('Gmail ticket delivery needs organizer review: its sending lease expired.');
        const expired = await this.pool.query(`UPDATE gala_ticket_registrations SET email_state = 'review',email_error = 'RETRY_WINDOW_EXPIRED'
            WHERE id = $1 AND campaign = $2 AND email_state IN ('pending','failed','sending')
            AND email_first_attempt <= now() - interval '20 hours' RETURNING id`, [id, this.campaign]);
        if (expired.rowCount) console.error('Ticket email needs organizer review: retry window expired.');
        return null;
    }

    async finishEmail(id, providerId, errorCode, leaseToken, review = false) {
        const result = await this.pool.query(`UPDATE gala_ticket_registrations
            SET email_state = CASE WHEN $7 THEN 'review' ELSE $2 END,email_id = $3,email_error = $4,
            email_lease = CASE WHEN $7 OR $4::text IS NULL THEN NULL ELSE now() + interval '1 minute' END
            WHERE id = $1 AND campaign = $5 AND email_state = 'sending' AND email_lease = $6::timestamptz`,
        [id, errorCode ? 'failed' : 'accepted', providerId, errorCode, this.campaign, leaseToken, review]);
        if (!result.rowCount) console.error('Ticket email outcome was not saved: its lease changed.');
    }
}

module.exports = { TicketStore };
