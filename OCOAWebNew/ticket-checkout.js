'use strict';

window.initializeTicketCheckout = function (options) {
    const form = document.getElementById(options.formId);
    const element = suffix => document.getElementById(options.prefix + suffix);
    const button = element('PayButton');
    const status = element('Status');
    const adults = element('Adults');
    const children = element('Children');
    const donation = element('Donation');
    const error = element('Error');
    const total = document.getElementById(options.totalId || options.prefix + 'Total');
    const reset = element('Reset');
    let config;
    let inFlight = false;
    let pending;

    function selection() {
        if (!/^\d+$/.test(adults.value) || !/^\d+$/.test(children.value)) return null;
        const adultCount = Number(adults.value);
        const childCount = Number(children.value);
        if (!Number.isSafeInteger(adultCount) || !Number.isSafeInteger(childCount) ||
            adultCount + childCount < 1 || adultCount + childCount > 10) return null;
        const value = donation.value.trim() || '0';
        if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
        const [whole, fraction = ''] = value.split('.');
        const donationCents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
        if (!Number.isSafeInteger(donationCents) || donationCents > 50000) return null;
        return { adults: adultCount, children: childCount, donationCents };
    }

    function amount(current) {
        return current.adults * config.adultCents + current.children * config.childCents + current.donationCents;
    }

    function update() {
        const current = selection();
        total.textContent = config && current ? `$${(amount(current) / 100).toFixed(2)}` : '—';
        error.textContent = current ? '' : 'Select 1–10 tickets and a donation from $0 to $500 with at most two decimal places. / 请选择 1–10 张门票，捐款为 $0–$500，最多两位小数。';
        button.disabled = !config || !current || inFlight;
        if (reset) {
            reset.hidden = !pending;
            reset.disabled = inFlight;
        }
    }

    function lock(locked) {
        adults.disabled = locked;
        children.disabled = locked;
        donation.disabled = locked;
    }

    async function readConfig() {
        const response = await fetch(options.configEndpoint, { signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error('Checkout server is unavailable.');
        const settings = await response.json();
        if (settings.ticketPricingVersion !== 1 || !['production', 'sandbox'].includes(settings.environment) ||
            settings.adultCents !== options.adultCents || settings.childCents !== options.childCents ||
            settings.maxTickets !== 10 || settings.maxDonationCents !== 50000) {
            throw new Error('Checkout pricing or environment is invalid.');
        }
        return settings;
    }

    function changeMode(settings) {
        sessionStorage.removeItem(options.storageKey);
        pending = undefined;
        config = settings;
        lock(false);
        status.textContent = settings.environment === 'production'
            ? 'The site now accepts real payments. Review your selection and total, then continue to Square. / 网站现已启用真实付款，请检查门票和总额后再前往 Square。'
            : 'The site is now in sandbox mode. Check any previous real payment in Square before starting again. / 网站现为沙盒模式，重新开始前请先检查 Square 中之前的真实付款。';
    }

    [adults, children, donation].forEach(input => input.addEventListener('input', update));
    if (reset) reset.addEventListener('click', () => {
        try {
            sessionStorage.removeItem(options.storageKey);
            pending = undefined;
            lock(false);
            status.textContent = 'New selection. Check Square before paying again if you already completed checkout. / 可以重新选择；如果已完成付款，请先检查 Square，避免重复付款。';
        } catch (exception) {
            console.error('Unable to reset checkout:', exception.name);
            status.textContent = 'Unable to reset checkout. Enable session storage and reload. / 无法重置付款，请启用会话存储后重新加载。';
        }
        update();
    });

    form.addEventListener('submit', async event => {
        event.preventDefault();
        const current = selection();
        if (!config || inFlight || !current) {
            update();
            return;
        }
        let stage = 'config';
        inFlight = true;
        lock(true);
        update();
        try {
            const settings = await readConfig();
            if (settings.environment !== config.environment) {
                changeMode(settings);
                return;
            }
            stage = 'storage';
            if (!pending) {
                const request = { ...current, idempotencyKey: crypto.randomUUID() };
                sessionStorage.setItem(options.storageKey, JSON.stringify({ request, config }));
                pending = request;
            }
            lock(true);
            stage = 'request';
            status.textContent = 'Creating Square checkout… / 正在创建 Square 付款页面…';
            const response = await fetch(options.paymentEndpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(pending),
                signal: AbortSignal.timeout(25000)
            });
            const result = await response.json();
            if (response.ok) {
                if (result.environment !== config.environment) {
                    const settings = await readConfig();
                    if (settings.environment !== config.environment) {
                        changeMode(settings);
                        return;
                    }
                }
                const url = new URL(result.url);
                if (url.protocol !== 'https:' || url.hostname !== (config.environment === 'sandbox' ? 'sandbox.square.link' : 'square.link') ||
                    url.port || url.username || url.password || !/^\/u\/[a-zA-Z0-9_-]+$/.test(url.pathname) || url.search || url.hash ||
                    result.amountCents !== amount(pending) || result.environment !== config.environment ||
                    typeof result.orderId !== 'string' || !result.orderId) {
                    throw new Error('Invalid Square checkout response.');
                }
                window.location.assign(url.href);
            } else if (result.rejected === true) {
                sessionStorage.removeItem(options.storageKey);
                pending = undefined;
                lock(false);
                status.textContent = 'Checkout was rejected. Contact the organizer or try again later. / 付款请求被拒绝，请联系主办方或稍后重试。';
            } else {
                status.textContent = 'Checkout creation could not be confirmed. Wait a minute, then retry this same selection. / 无法确认付款页面是否创建，请等候一分钟后重试当前选择。';
            }
        } catch (exception) {
            console.error('Unable to create checkout:', exception.name);
            if (!pending) lock(false);
            status.textContent = stage === 'config'
                ? 'Unable to check the current payment mode. Please retry; no new checkout was requested. / 无法检查当前付款模式，请重试；尚未请求新的付款页面。'
                : stage === 'storage'
                ? 'Enable session storage in your browser before checkout. / 请在浏览器中启用会话存储后再付款。'
                : 'Checkout creation could not be confirmed. Retry this same selection. / 无法确认付款页面是否创建，请重试当前选择。';
        } finally {
            inFlight = false;
            update();
        }
    });

    async function initialize() {
        try {
            const settings = await readConfig();
            const saved = sessionStorage.getItem(options.storageKey);
            if (saved) {
                const previous = JSON.parse(saved);
                if (!previous.request || !previous.config ||
                    !['production', 'sandbox'].includes(previous.config.environment) ||
                    previous.config.adultCents !== settings.adultCents || previous.config.childCents !== settings.childCents ||
                    typeof previous.request.idempotencyKey !== 'string' ||
                    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(previous.request.idempotencyKey) ||
                    !Number.isSafeInteger(previous.request.adults) || !Number.isSafeInteger(previous.request.children) ||
                    !Number.isSafeInteger(previous.request.donationCents)) {
                    throw new Error('Stored checkout is incompatible. Close this tab and open a new one.');
                }
                adults.value = String(previous.request.adults);
                children.value = String(previous.request.children);
                donation.value = (previous.request.donationCents / 100).toFixed(2);
                if (!selection()) throw new Error('Stored selection is invalid.');
                if (previous.config.environment !== settings.environment) {
                    changeMode(settings);
                    update();
                    return;
                }
                pending = previous.request;
                lock(true);
            }
            config = settings;
            status.textContent = pending
                ? 'Resume your previous checkout, or start a new selection. Check Square first if you already paid. / 可以继续上次付款或重新选择；如果已付款，请先检查 Square。'
                : settings.environment === 'sandbox'
                    ? 'Sandbox test only. No real payment or ticket. / 仅为沙盒测试，不会产生真实付款或出票。'
                    : 'Secure checkout and receipt provided by Square. / Square 提供安全付款服务和付款收据。';
        } catch (exception) {
            console.error('Checkout initialization failed:', exception.name);
            status.textContent = 'Checkout is unavailable. Use the hosted website, enable session storage, or contact the organizer. / 无法付款，请使用托管网站、启用会话存储，或联系主办方。';
        }
        update();
    }
    return initialize();
};
