'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGmailSender } = require('./gmail-oauth');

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
