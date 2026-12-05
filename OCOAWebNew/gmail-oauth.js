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

module.exports = { createGmailSender };
