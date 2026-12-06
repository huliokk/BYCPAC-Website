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
    const coupon = element('Coupon');
    const applyCoupon = element('ApplyCoupon');
    const couponFields = element('CouponFields');
    const couponStatus = element('CouponStatus');
    const registrantFields = element('RegistrantFields');
    const registrantName = element('RegistrantName');
    const registrantEmail = element('RegistrantEmail');
    const confirmation = element('Confirmation');
    const booking = element('Booking');
    const recordHelp = element('RecordHelp');
    let appliedCode = '';
    let completed = false;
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
        return { adults: adultCount, children: childCount, donationCents,
            ...(appliedCode ? { couponCode: appliedCode } : {}),
            ...(appliedCode || (config && config.ticketsEnabled) ? { registrantName: registrantName.value.trim(),
                registrantEmail: registrantEmail.value.trim() } : {}) };
    }

    function amount(current) {
        return (current.couponCode ? 0 : current.adults * config.adultCents + current.children * config.childCents) + current.donationCents;
    }

    function contactValid(current) {
        return !(current.couponCode || (config && config.ticketsEnabled)) || (current.registrantName.length >= 1 && current.registrantName.length <= 100 &&
            !/[\x00-\x1f\x7f]/.test(current.registrantName) && current.registrantEmail.length <= 254 &&
            /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(current.registrantEmail));
    }

    function update() {
        const current = selection();
        total.textContent = config && current ? `$${(amount(current) / 100).toFixed(2)}` : '—';
        error.textContent = current ? '' : 'Select 1–10 tickets and a donation from $0 to $500 with at most two decimal places. / 请选择 1–10 张门票，捐款为 $0–$500，最多两位小数。';
        if (current && !contactValid(current)) {
            error.textContent = 'Enter your name and a valid email for registration. / 请填写登记姓名和有效邮箱。';
        }
        button.disabled = !config || !current || !contactValid(current) || inFlight || completed;
        if (coupon) {
            couponFields.hidden = !config || config.couponEnabled !== true;
            const contactRequired = Boolean(appliedCode || (config && config.ticketsEnabled));
            registrantFields.hidden = !contactRequired;
            registrantName.required = contactRequired;
            registrantEmail.required = contactRequired;
            if (recordHelp) recordHelp.hidden = !config || !config.ticketsEnabled;
            applyCoupon.disabled = inFlight || Boolean(pending) || !coupon.value.trim();
            button.innerHTML = appliedCode && current && current.donationCents === 0
                ? '<span class="lang-en">Confirm free registration</span><span class="lang-zh">确认免费登记</span>'
                : '<span class="lang-en">Continue to Square</span><span class="lang-zh">前往 Square 付款</span>';
        }
        if (reset) {
            reset.hidden = !pending;
            reset.disabled = inFlight;
        }
    }

    function lock(locked) {
        adults.disabled = locked;
        children.disabled = locked;
        donation.disabled = locked;
        if (coupon) {
            coupon.disabled = locked;
            registrantName.disabled = locked;
            registrantEmail.disabled = locked;
        }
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
        completed = false;
        if (confirmation) confirmation.hidden = true;
        if (booking) booking.hidden = true;
        config = settings;
        lock(false);
        status.textContent = settings.environment === 'production'
            ? 'The site now accepts real payments. Review your selection and total, then continue to Square. / 网站现已启用真实付款，请检查门票和总额后再前往 Square。'
            : 'The site is now in sandbox mode. Check any previous real payment in Square before starting again. / 网站现为沙盒模式，重新开始前请先检查 Square 中之前的真实付款。';
    }

    [adults, children, donation].forEach(input => input.addEventListener('input', update));
    if (coupon) {
        [registrantName, registrantEmail].forEach(input => input.addEventListener('input', update));
        coupon.addEventListener('input', () => {
            appliedCode = '';
            couponStatus.textContent = '';
            update();
        });
        applyCoupon.addEventListener('click', async () => {
            if (inFlight || pending || !config || config.couponEnabled !== true) return;
            inFlight = true;
            lock(true);
            update();
            try {
                const response = await fetch(options.couponEndpoint, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ couponCode: coupon.value.trim() }), signal: AbortSignal.timeout(15000)
                });
                const result = await response.json();
                if (!response.ok || result.valid !== true || !Number.isInteger(result.remainingTickets) ||
                    result.remainingTickets < 0 || result.remainingTickets > 100) {
                    throw new Error(response.ok ? 'Invalid coupon response.' : result.error || 'Unable to check coupon.');
                }
                if (result.remainingTickets === 0) throw new Error('No complimentary tickets remain.');
                appliedCode = coupon.value.trim();
                couponStatus.textContent = '';
            } catch (exception) {
                appliedCode = '';
                console.error('Unable to apply coupon:', exception.name);
                couponStatus.textContent = `${exception.message} / 无法使用优惠码，请检查后重试。`;
            } finally {
                inFlight = false;
                lock(false);
                update();
            }
        });
    }
    if (reset) reset.addEventListener('click', () => {
        try {
            sessionStorage.removeItem(options.storageKey);
            pending = undefined;
            completed = false;
            if (confirmation) confirmation.hidden = true;
            if (booking) booking.hidden = true;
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
        if (!config || inFlight || completed || !current || !contactValid(current)) {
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
            if (Boolean(settings.ticketsEnabled) !== Boolean(config.ticketsEnabled)) {
                changeMode(settings);
                status.textContent = 'Ticket registration has changed. Check Square for any previous payment, then review your details before starting a new registration. / 门票登记方式已更新，请先检查 Square 中之前的付款，再核对信息后重新登记。';
                return;
            }
            if (current.couponCode && settings.couponEnabled !== true) {
                throw new Error('Coupon registration is unavailable.');
            }
            config = settings;
            stage = 'storage';
            if (!pending) {
                const request = { ...current, idempotencyKey: crypto.randomUUID() };
                sessionStorage.setItem(options.storageKey, JSON.stringify({ request, config }));
                pending = request;
            }
            lock(true);
            stage = 'request';
            status.textContent = pending.couponCode && pending.donationCents === 0
                ? 'Recording complimentary registration in Square… / 正在 Square 中记录免费登记…'
                : 'Creating Square checkout… / 正在创建 Square 付款页面…';
            const response = await fetch(options.paymentEndpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(pending),
                signal: AbortSignal.timeout(pending.couponCode && pending.donationCents === 0 ? 45000 : 25000)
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
                if (config.ticketsEnabled) {
                    if (!/^\/tickets\/[0-9a-f]{48}$/.test(result.registrationPath) ||
                        !['pending', 'free', 'paid', 'refund_review', 'cancelled'].includes(result.ticketStatus) ||
                        result.amountCents !== amount(pending) || result.environment !== config.environment ||
                        typeof result.orderId !== 'string' || !result.orderId) throw new Error('Invalid ticket registration response.');
                    sessionStorage.setItem(options.storageKey, JSON.stringify({ request: pending, config, registrationPath: result.registrationPath }));
                    if (booking) {
                        booking.href = result.registrationPath;
                        booking.hidden = false;
                    }
                    if (result.ticketStatus !== 'pending') {
                        window.location.assign(result.registrationPath);
                        return;
                    }
                }
                if (result.registered === true) {
                    if (!pending.couponCode || pending.donationCents !== 0 || result.amountCents !== 0 ||
                        result.environment !== config.environment || typeof result.orderId !== 'string' || !result.orderId ||
                        !confirmation) throw new Error('Invalid complimentary registration response.');
                    sessionStorage.removeItem(options.storageKey);
                    completed = true;
                    confirmation.hidden = false;
                    confirmation.textContent = `${config.environment === 'sandbox' ? 'SANDBOX TEST / 沙盒测试: ' : ''}Complimentary registration confirmed: ${pending.adults} adult, ${pending.children} child. Square order: ${result.orderId}. No payment was charged. / 免费登记已确认：成人 ${pending.adults} 张，儿童 ${pending.children} 张。Square 订单号：${result.orderId}。未收取费用。`;
                    status.textContent = 'Registration saved in Square. Save your order number; no payment receipt email is promised for a free order. / 登记已保存在 Square，请保存订单号；免费订单不保证发送付款收据邮件。';
                    return;
                }
                if (pending.couponCode && pending.donationCents === 0) {
                    throw new Error('Square did not confirm complimentary registration.');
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
                status.textContent = `${result.error || 'Checkout was rejected. Contact the organizer or try again later.'} / 请求被拒绝，请检查选择或联系主办方。`;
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
        inFlight = true;
        config = undefined;
        pending = undefined;
        completed = false;
        appliedCode = '';
        form.reset();
        if (couponStatus) couponStatus.textContent = '';
        if (confirmation) confirmation.hidden = true;
        if (booking) booking.hidden = true;
        lock(true);
        update();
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
                if (settings.ticketsEnabled && previous.config.ticketsEnabled) {
                    if (typeof previous.request.registrantName !== 'string' || typeof previous.request.registrantEmail !== 'string') {
                        throw new Error('Stored registration contact is invalid.');
                    }
                    registrantName.value = previous.request.registrantName;
                    registrantEmail.value = previous.request.registrantEmail;
                }
                if (previous.request.couponCode) {
                    if (!coupon || settings.couponEnabled !== true || typeof previous.request.couponCode !== 'string' ||
                        typeof previous.request.registrantName !== 'string' || typeof previous.request.registrantEmail !== 'string') {
                        throw new Error('Stored coupon registration is incompatible.');
                    }
                    appliedCode = previous.request.couponCode;
                    coupon.value = appliedCode;
                    registrantName.value = previous.request.registrantName;
                    registrantEmail.value = previous.request.registrantEmail;
                }
                if (!selection()) throw new Error('Stored selection is invalid.');
                if (Boolean(previous.config.ticketsEnabled) !== Boolean(settings.ticketsEnabled)) {
                    changeMode(settings);
                    status.textContent = 'Ticket registration has changed. Check Square for any previous payment before starting again. / 门票登记方式已更新，重新登记前请检查 Square 中之前的付款。';
                    update();
                    return;
                }
                if (previous.config.environment !== settings.environment) {
                    changeMode(settings);
                    update();
                    return;
                }
                let confirmed = false;
                const hasBooking = settings.ticketsEnabled && /^\/tickets\/[0-9a-f]{48}$/.test(previous.registrationPath);
                if (hasBooking) {
                    const response = await fetch(previous.registrationPath.replace('/tickets/', '/api/registrations/'),
                        { signal: AbortSignal.timeout(15000) });
                    if (!response.ok) throw new Error('Unable to verify previous registration.');
                    const registration = await response.json();
                    if (registration.environment !== settings.environment ||
                        !['pending', 'free', 'paid', 'refund_review', 'cancelled'].includes(registration.state)) {
                        throw new Error('Invalid previous registration status.');
                    }
                    confirmed = ['free', 'paid'].includes(registration.state);
                }
                if (confirmed) {
                    sessionStorage.removeItem(options.storageKey);
                    form.reset();
                    appliedCode = '';
                } else {
                    pending = previous.request;
                }
                if (booking && hasBooking && !confirmed) {
                    booking.href = previous.registrationPath;
                    booking.hidden = false;
                }
            }
            config = settings;
            status.textContent = pending
                ? 'Resume your previous checkout. Check Square first if you already paid. / 可以继续上次付款；如果已付款，请先检查 Square。'
                : settings.environment === 'sandbox'
                    ? 'Sandbox test only. No real payment or ticket. / 仅为沙盒测试，不会产生真实付款或出票。'
                    : 'Secure checkout and receipt provided by Square. / Square 提供安全付款服务和付款收据。';
        } catch (exception) {
            console.error('Checkout initialization failed:', exception.name);
            status.textContent = 'Checkout is unavailable. Use the hosted website, enable session storage, or contact the organizer. / 无法付款，请使用托管网站、启用会话存储，或联系主办方。';
        } finally {
            inFlight = false;
            lock(Boolean(pending));
            update();
        }
    }
    window.addEventListener('pageshow', event => {
        if (event.persisted) return initialize();
    });
    return initialize();
};
