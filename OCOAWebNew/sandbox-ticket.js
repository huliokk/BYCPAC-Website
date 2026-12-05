'use strict';

const form = document.getElementById('paymentForm');
const button = document.getElementById('payButton');
const status = document.getElementById('paymentStatus');
const adultInput = document.getElementById('adultQuantity');
const childInput = document.getElementById('childQuantity');
const donationInput = document.getElementById('donationAmountTicket');
const selectionError = document.getElementById('selectionError');
const total = document.getElementById('ticketTotal');
const receipt = document.getElementById('sandboxReceipt');
const emailReceipt = document.getElementById('emailReceipt');
const receiptEmailForm = document.getElementById('receiptEmailForm');
const buyerEmail = document.getElementById('buyerEmail');
const emailStatus = document.getElementById('emailStatus');
const connectGmail = document.getElementById('connectGmail');
const gmailStatus = document.getElementById('gmailStatus');
let card;
let pendingPayment;
let inFlight = false;
let completed = false;
let emailEnabled = false;
let receiptPaymentId;

function purchaseSelection() {
    if (!/^\d+$/.test(adultInput.value) || !/^\d+$/.test(childInput.value)) return null;
    const adults = Number(adultInput.value);
    const children = Number(childInput.value);
    if (!Number.isSafeInteger(adults) || !Number.isSafeInteger(children) ||
        adults + children < 1 || adults + children > 10) return null;
    const donation = donationInput.value.trim() || '0';
    if (!/^\d+(?:\.\d{1,2})?$/.test(donation)) return null;
    const [whole, fraction = ''] = donation.split('.');
    const donationCents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
    if (!Number.isSafeInteger(donationCents) || donationCents > 50000) return null;
    return { adults, children, donationCents };
}

function totalCents(selection) {
    return selection.adults * 3000 + selection.children * 1500 + selection.donationCents;
}

function updateTotal() {
    const selection = purchaseSelection();
    total.textContent = selection ? `$${(totalCents(selection) / 100).toFixed(2)}` : '—';
    selectionError.textContent = selection ? '' : 'Select 1–10 tickets and a donation from $0 to $500 with at most two decimal places. / 请选择 1–10 张门票，捐款为 $0–$500，最多两位小数。';
    button.disabled = !card || !selection || inFlight || completed;
}

function lockSelection(locked) {
    adultInput.disabled = locked;
    childInput.disabled = locked;
    donationInput.disabled = locked;
}

adultInput.addEventListener('input', updateTotal);
childInput.addEventListener('input', updateTotal);
donationInput.addEventListener('input', updateTotal);
document.getElementById('printReceipt').addEventListener('click', () => window.print());

function showReceipt(details) {
    const amount = `$${(details.amountCents / 100).toFixed(2)}`;
    document.getElementById('receiptPaymentId').textContent = details.paymentId;
    document.getElementById('receiptAdults').textContent = details.adults;
    document.getElementById('receiptChildren').textContent = details.children;
    document.getElementById('receiptDonation').textContent = `$${(details.donationCents / 100).toFixed(2)}`;
    document.getElementById('receiptTotal').textContent = amount;
    receiptPaymentId = details.paymentId;
    emailReceipt.disabled = !emailEnabled;
    emailStatus.textContent = emailEnabled
        ? ''
        : 'Google is not connected. Connect before starting a test payment; sign-in reloads the page. / Google 尚未连接，请在测试付款前连接；登录会重新加载页面。';
    receipt.hidden = false;
}

receiptEmailForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!receiptPaymentId || !emailEnabled || emailReceipt.disabled) return;
    emailReceipt.disabled = true;
    emailStatus.textContent = 'Sending receipt… / 正在发送收据…';
    try {
        const response = await fetch('/api/sandbox-receipt-email', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paymentId: receiptPaymentId, email: buyerEmail.value.trim() })
        });
        const result = await response.json();
        if (response.ok && result.sent === true) {
            emailStatus.textContent = 'Email accepted for delivery. Check the recipient’s inbox. / 邮件已提交发送，请检查收件箱。';
        } else {
            emailStatus.textContent = 'Could not confirm email delivery. Check the inbox and server output before retrying. / 无法确认邮件发送，请检查收件箱及服务器日志。';
        }
    } catch (error) {
        console.error('Unable to send receipt:', error);
        emailStatus.textContent = 'Could not confirm email delivery. Check the inbox and server output before retrying. / 无法确认邮件发送，请检查收件箱及服务器日志。';
    } finally {
        emailReceipt.disabled = false;
    }
});

connectGmail.addEventListener('click', async () => {
    connectGmail.disabled = true;
    gmailStatus.textContent = 'Opening Google sign-in… / 正在打开 Google 登录…';
    try {
        const response = await fetch('/api/gmail-connect', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
        });
        if (!response.ok) throw new Error('Google sign-in is unavailable.');
        const { authorizationUrl } = await response.json();
        const url = new URL(authorizationUrl);
        if (url.protocol !== 'https:' || url.hostname !== 'accounts.google.com') throw new Error('Invalid Google sign-in URL.');
        window.location.assign(url.href);
    } catch (error) {
        console.error('Unable to start Google sign-in:', error);
        gmailStatus.textContent = 'Could not start Google sign-in. Check the server output. / 无法启动 Google 登录，请检查服务器日志。';
        connectGmail.disabled = false;
    }
});

async function initialize() {
    try {
        if (!window.Square) throw new Error('Square SDK did not load.');
        const response = await fetch('/api/sandbox-config');
        if (!response.ok) throw new Error('Sandbox configuration is unavailable.');
        const config = await response.json();
        if (config.ticketPricingVersion !== 5) {
            status.textContent = 'Restart the local sandbox server to enable checkout and receipts. / 请重启本地沙盒服务器以启用付款和收据。';
            return;
        }
        emailEnabled = config.emailEnabled === true;
        connectGmail.disabled = !config.emailAuthAvailable || emailEnabled;
        gmailStatus.textContent = emailEnabled
            ? 'Google connected for receipt emails. / Google 已连接，可发送收据邮件。'
            : config.emailAuthAvailable
                ? 'Connect Google before making a test payment. Sign-in reloads this page. / 请在测试付款前连接 Google；登录会重新加载页面。'
                : 'To enable receipt emails, configure Google sign-in and restart the server. / 要启用收据邮件，请配置 Google 登录并重启服务器。';
        card = await window.Square.payments(config.applicationId, config.locationId).card();
        await card.attach('#card-container');
        updateTotal();
        status.textContent = 'Ready for a sandbox test card. / 可以输入沙盒测试卡。';
    } catch (error) {
        console.error('Sandbox checkout initialization failed:', error);
        status.textContent = 'Unable to load checkout. Start the local sandbox server and check its configuration. / 无法加载付款页面，请检查本地沙盒服务器。';
    }
}

form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (inFlight || completed) return;
    const selection = purchaseSelection();
    if (!selection) {
        status.textContent = 'Check ticket quantities and donation amount. / 请检查门票数量和捐款金额。';
        updateTotal();
        return;
    }
    inFlight = true;
    button.disabled = true;
    lockSelection(true);
    status.textContent = 'Processing test payment… / 正在处理测试付款…';
    try {
        if (!pendingPayment) {
            const result = await card.tokenize({
                amount: (totalCents(selection) / 100).toFixed(2),
                currencyCode: 'USD',
                intent: 'CHARGE',
                customerInitiated: true,
                sellerKeyedIn: false,
                billingContact: { countryCode: 'US' }
            });
            if (result.status !== 'OK') {
                status.textContent = 'Card details could not be verified. Check the test card and try again. / 无法验证测试卡，请检查后重试。';
                lockSelection(false);
                return;
            }
            pendingPayment = { sourceId: result.token, idempotencyKey: crypto.randomUUID(), ...selection };
        }

        const response = await fetch('/api/sandbox-payment', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(pendingPayment)
        });
        const result = await response.json();
        if (response.ok && result.status === 'COMPLETED' && result.receipt &&
            typeof result.receipt.paymentId === 'string' && result.receipt.paymentId &&
            result.receipt.adults === pendingPayment.adults && result.receipt.children === pendingPayment.children &&
            result.receipt.donationCents === pendingPayment.donationCents &&
            result.receipt.amountCents === totalCents(pendingPayment)) {
            showReceipt(result.receipt);
            pendingPayment = undefined;
            completed = true;
            status.textContent = 'Sandbox payment completed. No ticket was issued. / 沙盒付款完成，未出票。';
        } else if (result.rejected) {
            pendingPayment = undefined;
            lockSelection(false);
            status.textContent = 'The sandbox payment was rejected. Check the test card and try again. / 沙盒付款被拒绝，请检查测试卡后重试。';
        } else {
            status.textContent = 'Payment status is uncertain. Retry this same payment, or check Square Sandbox before starting another. / 付款状态不确定，请重试本次付款或先查看 Square 沙盒。';
        }
    } catch (error) {
        console.error('Sandbox payment failed:', error);
        if (!pendingPayment) lockSelection(false);
        status.textContent = pendingPayment
            ? 'Payment status is uncertain. Retry this same payment, or check Square Sandbox before starting another. / 付款状态不确定，请重试本次付款或先查看 Square 沙盒。'
            : 'Could not process the test card. Please try again. / 无法处理测试卡，请重试。';
    } finally {
        inFlight = false;
        updateTotal();
    }
});

initialize();
