'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGmailSender, createStoredGmailSender } = require('./gmail-oauth');

const config = { gmailAddress: 'sender@example.test', googleClientId: 'client', googleClientSecret: 'secret' };
const scope = 'https://www.googleapis.com/auth/gmail.send';

function setup(userEmail = config.gmailAddress, mockCompose = true) {
    let authOptions;
    let tokenOptions;
    let senderSettings;
    const calls = [];
    const client = {
        generateCodeVerifierAsync: async () => ({ codeVerifier: 'verifier', codeChallenge: 'challenge' }),
        generateAuthUrl: options => { authOptions = options; return 'https://accounts.google.com/test'; },
        getToken: async options => {
            tokenOptions = options;
            return { tokens: { access_token: 'access', refresh_token: 'refresh', scope: `openid email ${scope}` } };
        },
        setCredentials: () => {},
        getAccessToken: async () => ({ token: 'access' })
    };
    const options = {
        makeClient: settings => { senderSettings = settings; return client; },
        fetch: async (url, options) => {
            calls.push({ url, options });
            if (url.includes('userinfo')) return new Response(JSON.stringify({ email: userEmail, email_verified: true }));
            return new Response(JSON.stringify({ id: 'gmail-message' }));
        }
    };
    if (mockCompose) options.compose = async () => Buffer.from('mock MIME');
    const sender = createGmailSender(config, options);
    return { sender, client, calls, authOptions: () => authOptions, tokenOptions: () => tokenOptions, settings: () => senderSettings };
}

test('builds a desktop Google consent URL using the real OAuth library', async () => {
    const sender = createGmailSender(config);
    const url = new URL(await sender.start(3000));
    assert.equal(url.origin, 'https://accounts.google.com');
    assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:3000/api/gmail-callback');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(url.searchParams.get('scope').includes(scope));
});

test('requires a one-time state and PKCE before sending a verified Gmail message', async () => {
    const subject = setup();
    await assert.rejects(subject.sender.sendMail({ to: 'buyer@example.test' }), /sign-in/);
    await subject.sender.start(3000);
    assert.equal(subject.settings().redirectUri, 'http://127.0.0.1:3000/api/gmail-callback');
    assert.equal(subject.authOptions().code_challenge_method, 'S256');
    assert.ok(subject.authOptions().scope.includes(scope));
    const state = subject.authOptions().state;
    await subject.sender.complete(state, 'code', 3000);
    assert.equal(subject.tokenOptions().codeVerifier, 'verifier');
    assert.equal(subject.sender.ready(), true);
    const delivery = await subject.sender.sendMail({ to: 'buyer@example.test', text: 'Sandbox receipt' });
    assert.deepEqual(delivery.accepted, ['buyer@example.test']);
    assert.equal(subject.calls[1].url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    assert.equal(JSON.parse(subject.calls[1].options.body).raw, Buffer.from('mock MIME').toString('base64url'));
    await assert.rejects(subject.sender.complete(state, 'code', 3000), /Invalid or expired/);
});

test('builds a Gmail-compatible message without sending to a real service', async () => {
    const subject = setup(config.gmailAddress, false);
    await subject.sender.start(3000);
    await subject.sender.complete(subject.authOptions().state, 'code', 3000);
    await subject.sender.sendMail({ from: config.gmailAddress, to: 'buyer@example.test', subject: 'Test receipt', text: 'Sandbox only' });
    const raw = JSON.parse(subject.calls[1].options.body).raw;
    const message = Buffer.from(raw, 'base64url').toString();
    assert.match(message, /To: buyer@example\.test/);
    assert.match(message, /Subject: Test receipt/);
    assert.match(message, /Sandbox only/);
});

test('rejects invalid state and an unexpected Google account', async () => {
    const invalid = setup();
    await invalid.sender.start(3000);
    await assert.rejects(invalid.sender.complete('wrong', 'code', 3000), /Invalid or expired/);
    assert.equal(invalid.sender.ready(), false);
    const wrongAccount = setup('other@example.test');
    await wrongAccount.sender.start(3000);
    await assert.rejects(wrongAccount.sender.complete(wrongAccount.authOptions().state, 'code', 3000), /does not match/);
    assert.equal(wrongAccount.sender.ready(), false);
    const missingScope = setup();
    missingScope.client.getToken = async () => ({ tokens: { access_token: 'access', refresh_token: 'refresh', scope: 'openid email' } });
    await missingScope.sender.start(3000);
    await assert.rejects(missingScope.sender.complete(missingScope.authOptions().state, 'code', 3000), /required email permission/);
    assert.equal(missingScope.sender.ready(), false);
});

test('stored Gmail authorization verifies the sender and composes QR attachments without SMTP', async () => {
    const calls = [];
    const payload = { from: config.gmailAddress, to: ['buyer@yahoo.example'],
        bcc: ['ocoatickets@gmail.com', 'ocoa45069@gmail.com'], subject: 'Gala QRs',
        text: 'Sandbox test tickets', attachments: [{ filename: 'gala-adult-1.png', content: Buffer.from('PNG test').toString('base64') }] };
    const sender = createStoredGmailSender({ ...config, gmailRefreshToken: 'private-test-refresh' }, {
        makeClient: settings => {
            assert.equal(settings.transporterOptions.timeout, 15000);
            return { setCredentials: tokens => assert.deepEqual(tokens, { refresh_token: 'private-test-refresh' }),
                getAccessToken: async () => ({ token: 'private-test-access' }) };
        },
        fetch: async (url, options) => {
            calls.push({ url, options });
            return new Response(JSON.stringify(url.includes('userinfo')
                ? { email: config.gmailAddress, email_verified: true } : { id: 'gmail-ticket-id' }));
        }
    });
    assert.equal(await sender.sendMail(payload, 'test-delivery-key'), 'gmail-ticket-id');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    const mime = Buffer.from(JSON.parse(calls[1].options.body).raw, 'base64url').toString();
    assert.match(mime, /To: buyer@yahoo\.example/);
    assert.match(mime, /^Bcc: ocoatickets@gmail\.com, ocoa45069@gmail\.com\r?$/m);
    assert.match(mime, /Message-ID: <gala-test-delivery-key@example\.test>/);
    assert.match(mime, /filename=gala-adult-1\.png|filename="gala-adult-1\.png"/);
    assert.match(mime, new RegExp(payload.attachments[0].content));
});

test('stored Gmail authorization exposes only allowlisted OAuth reasons and never sends on token failure', async () => {
    for (const reason of ['invalid_grant', 'invalid_client', 'unauthorized_client', 'PRIVATE_PROVIDER_DETAIL']) {
        let requests = 0;
        const sender = createStoredGmailSender({ ...config, gmailRefreshToken: 'private-test-refresh' }, {
            makeClient: () => ({ setCredentials: () => {}, getAccessToken: async () => {
                const error = new Error('PRIVATE_TOKEN_AND_PROVIDER_RESPONSE');
                error.response = { data: { error: reason, error_description: 'PRIVATE_TOKEN_AND_PROVIDER_RESPONSE' } };
                throw error;
            } }),
            fetch: async () => { requests++; throw new Error('No Google API request should occur.'); }
        });
        await assert.rejects(sender.sendMail({}, 'delivery-key'), error => {
            assert.equal(error.code, reason.startsWith('PRIVATE_')
                ? 'GMAIL_PREPARATION_FAILED' : `GMAIL_OAUTH_${reason.toUpperCase()}`);
            assert.equal(error.deliveryUncertain, undefined);
            assert.doesNotMatch(error.message, /PRIVATE_/);
            assert.equal(error.cause, undefined);
            return true;
        });
        assert.equal(requests, 0);
    }
});

test('stored Gmail delivery distinguishes safe rejection from an uncertain send and never sends from another account', async () => {
    const payload = { from: config.gmailAddress, to: ['buyer@example.test'], subject: 'Test', text: 'Test', attachments: [] };
    for (const scenario of ['mismatch', 'authorization', 403, 429, 500, 'timeout', 'invalid-response']) {
        let sends = 0;
        const sender = createStoredGmailSender({ ...config, gmailRefreshToken: 'private-test-refresh' }, {
            makeClient: () => ({ setCredentials: () => {}, getAccessToken: async () => {
                if (scenario === 'authorization') throw new Error('Private provider error must not be logged.');
                return { token: 'access' };
            } }),
            compose: async () => Buffer.from('MIME'),
            fetch: async url => {
                if (url.includes('userinfo')) return new Response(JSON.stringify({ email_verified: true,
                    email: scenario === 'mismatch' ? 'other@example.test' : config.gmailAddress }));
                sends++;
                if (scenario === 'timeout') throw new Error('Network response lost.');
                return new Response(JSON.stringify(scenario === 'invalid-response' ? {} : { error: 'rejected' }),
                    { status: typeof scenario === 'number' ? scenario : 200 });
            }
        });
        await assert.rejects(sender.sendMail(payload, 'delivery-key'), error => {
            assert.equal(error.deliveryUncertain === true, [500, 'timeout', 'invalid-response'].includes(scenario));
            assert.match(error.code, /^GMAIL_/);
            return true;
        });
        assert.equal(sends, ['mismatch', 'authorization'].includes(scenario) ? 0 : 1);
    }
});
