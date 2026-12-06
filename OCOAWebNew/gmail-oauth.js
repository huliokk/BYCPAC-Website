'use strict';

const crypto = require('node:crypto');
const { OAuth2Client } = require('google-auth-library');
const MailComposer = require('nodemailer/lib/mail-composer');

const sendScope = 'https://www.googleapis.com/auth/gmail.send';

function failure(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function createGmailSender(config, options = {}) {
    const makeClient = options.makeClient || (settings => new OAuth2Client(settings));
    const googleFetch = options.fetch || fetch;
    const compose = options.compose || (message => new MailComposer(message).compile().build());
    let pending;
    let authorized;

    return {
        ready: () => Boolean(authorized),
        async start(port) {
            const redirectUri = `http://127.0.0.1:${port}/api/gmail-callback`;
            const client = makeClient({
                clientId: config.googleClientId, clientSecret: config.googleClientSecret, redirectUri
            });
            const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
            const state = crypto.randomBytes(32).toString('base64url');
            pending = { state, codeVerifier, redirectUri, client, expires: Date.now() + 10 * 60 * 1000 };
            return client.generateAuthUrl({
                access_type: 'offline', prompt: 'consent', scope: ['openid', 'email', sendScope],
                state, code_challenge: codeChallenge, code_challenge_method: 'S256'
            });
        },
        async complete(state, code, port) {
            const attempt = pending;
            pending = undefined;
            if (!attempt || !state || state !== attempt.state || Date.now() > attempt.expires ||
                attempt.redirectUri !== `http://127.0.0.1:${port}/api/gmail-callback` || !code) {
                throw failure('GOOGLE_SIGN_IN_INVALID', 'Invalid or expired Google sign-in request.');
            }
            const { tokens } = await attempt.client.getToken({ code, codeVerifier: attempt.codeVerifier, redirect_uri: attempt.redirectUri });
            if (!tokens.access_token || !tokens.refresh_token || !tokens.scope || !tokens.scope.split(' ').includes(sendScope)) {
                throw failure('GOOGLE_SCOPE_MISSING', 'Google did not grant the required email permission.');
            }
            const response = await googleFetch('https://openidconnect.googleapis.com/v1/userinfo', {
                headers: { Authorization: `Bearer ${tokens.access_token}` }, signal: AbortSignal.timeout(15000)
            });
            if (!response.ok) throw failure(`GOOGLE_USERINFO_HTTP_${response.status}`, 'Unable to verify the Google account.');
            const user = await response.json();
            if (user.email_verified !== true || typeof user.email !== 'string' ||
                user.email.toLowerCase() !== config.gmailAddress.toLowerCase()) {
                throw failure('GOOGLE_ACCOUNT_MISMATCH', 'The signed-in Google account does not match the configured sender.');
            }
            attempt.client.setCredentials(tokens);
            authorized = attempt.client;
        },
        async sendMail(message) {
            if (!authorized) throw failure('GOOGLE_SIGN_IN_REQUIRED', 'Google sign-in is required.');
            const access = await authorized.getAccessToken();
            if (!access.token) throw failure('GOOGLE_TOKEN_UNAVAILABLE', 'Unable to obtain a Google access token.');
            const raw = (await compose(message)).toString('base64url');
            const response = await googleFetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
                method: 'POST',
                headers: { Authorization: `Bearer ${access.token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ raw }),
                signal: AbortSignal.timeout(30000)
            });
            if (!response.ok) throw failure(`GMAIL_HTTP_${response.status}`, `Gmail API returned HTTP ${response.status}.`);
            const result = await response.json();
            if (!result.id) throw failure('GMAIL_RESPONSE_INVALID', 'Gmail did not confirm the message.');
            return { accepted: [message.to], rejected: [] };
        }
    };
}

function createStoredGmailSender(config, options = {}) {
    const makeClient = options.makeClient || (settings => new OAuth2Client(settings));
    const googleFetch = options.fetch || fetch;
    const compose = options.compose || (message => {
        const mime = new MailComposer(message).compile();
        // The Gmail API uses the MIME Bcc header to identify blind-copy recipients.
        mime.keepBcc = true;
        return mime.build();
    });
    const client = makeClient({ clientId: config.googleClientId, clientSecret: config.googleClientSecret,
        transporterOptions: { timeout: 15000 } });
    client.setCredentials({ refresh_token: config.gmailRefreshToken });

    return {
        async sendMail(payload, key) {
            let raw;
            let access;
            try {
                access = await client.getAccessToken();
                if (!access.token) throw failure('GMAIL_TOKEN_UNAVAILABLE', 'Google did not return an access token.');
                const response = await googleFetch('https://openidconnect.googleapis.com/v1/userinfo', {
                    headers: { Authorization: `Bearer ${access.token}` }, signal: AbortSignal.timeout(15000)
                });
                if (!response.ok) throw failure(`GMAIL_USERINFO_HTTP_${response.status}`, 'Unable to verify the Gmail sender.');
                const user = await response.json();
                if (user.email_verified !== true || typeof user.email !== 'string' ||
                    user.email.toLowerCase() !== config.gmailAddress.toLowerCase() ||
                    payload.from.toLowerCase() !== config.gmailAddress.toLowerCase()) {
                    throw failure('GMAIL_ACCOUNT_MISMATCH', 'Google account and ticket sender do not match.');
                }
                raw = (await compose({ from: payload.from, to: payload.to, bcc: payload.bcc, subject: payload.subject, text: payload.text,
                    messageId: `<gala-${key}@${config.gmailAddress.split('@')[1]}>`,
                    attachments: payload.attachments.map(item => ({ filename: item.filename,
                        content: Buffer.from(item.content, 'base64'), contentType: 'image/png' })) })).toString('base64url');
            } catch (error) {
                if (typeof error.code === 'string' && /^GMAIL_/.test(error.code)) throw error;
                const oauthError = error.response?.data?.error;
                if (['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(oauthError)) {
                    throw failure(`GMAIL_OAUTH_${oauthError.toUpperCase()}`, 'Google rejected the stored Gmail authorization.');
                }
                throw failure('GMAIL_PREPARATION_FAILED', 'Unable to authorize or prepare the Gmail message.');
            }
            let response;
            try {
                response = await googleFetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
                    method: 'POST', headers: { Authorization: `Bearer ${access.token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ raw }), signal: AbortSignal.timeout(30000)
                });
                if (!response.ok) {
                    const error = failure(`GMAIL_HTTP_${response.status}`, 'Gmail did not confirm the ticket email.');
                    error.deliveryUncertain = ![400, 401, 403, 404, 413, 429].includes(response.status);
                    throw error;
                }
                const result = await response.json();
                if (typeof result.id !== 'string' || !result.id) {
                    throw failure('GMAIL_RESPONSE_INVALID', 'Gmail returned no message identifier.');
                }
                return result.id;
            } catch (error) {
                if (typeof error.code === 'string' && /^GMAIL_HTTP_/.test(error.code)) throw error;
                const uncertain = failure('GMAIL_DELIVERY_UNCERTAIN', 'Gmail delivery needs organizer review before any resend.');
                uncertain.deliveryUncertain = true;
                throw uncertain;
            }
        }
    };
}

module.exports = { createGmailSender, createStoredGmailSender };
