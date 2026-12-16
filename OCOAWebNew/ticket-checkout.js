'use strict';

window.initializeTicketCheckout = function (options) {
    const form = document.getElementById(options.formId);
    form.noValidate = true;
    const element = suffix => document.getElementById(options.prefix + suffix);
    const button = element('PayButton');
    const payArea = element('PayArea');
    const payHint = element('PayHint');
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
    const registrantHelp = element('RegistrantHelp');
    const registrantName = element('RegistrantName');
    const registrantEmail = element('RegistrantEmail');
    const confirmRegistrantEmail = element('ConfirmRegistrantEmail');
    const fee = element('Fee');
    const confirmation = element('Confirmation');
    const booking = element('Booking');
    const recordHelp = element('RecordHelp');
    let appliedCode = '';
    let completed = false;
    let config;
    let inFlight = false;
    let pending;
    let cancellationError = '';
    let blockCheckout = false;
    let holdForm = false;
    const isFreeCoupon = code => code === 'GalaFreeAdmission' || /^OCOA-[A-F0-9]{24}$/.test(code || '');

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
                registrantEmail: registrantEmail.value.trim(),
                ...(confirmRegistrantEmail ? { confirmRegistrantEmail: confirmRegistrantEmail.value.trim() } : {}) } : {}),
            ...(config && config.ticketPricingVersion === 2 ? { pricingVersion: 2 } : {}) };
    }

    function subtotal(current) {
        const adult = isFreeCoupon(current.couponCode) ? 0 : current.couponCode === 'Early Bird'
            ? config.earlyBirdAdultCents : config.adultCents;
        const child = isFreeCoupon(current.couponCode) ? 0 : current.couponCode === 'Early Bird'
            ? config.earlyBirdChildCents : config.childCents;
        return current.adults * adult + current.children * child + current.donationCents;
    }

    function amount(current) {
        const base = subtotal(current);
        return base + Math.round(base * (config.feePercent || 0) / 100);
    }

    function validEmail(value) {
        return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    }

    function emailIssue(current) {
        if (!(current.couponCode || (config && config.ticketsEnabled))) return '';
        if (!validEmail(current.registrantEmail)) {
            return 'Enter a valid registration email address. / 请填写有效的登记邮箱。';
        }
        if (confirmRegistrantEmail && !validEmail(current.confirmRegistrantEmail)) {
            return 'Enter a valid confirmation email address. / 请填写有效的确认邮箱。';
        }
        if (confirmRegistrantEmail && current.confirmRegistrantEmail !== current.registrantEmail) {
            return 'The two email addresses do not match. / 两次填写的邮箱地址不一致。';
        }
        return '';
    }

    function contactIssue(current) {
        if (!(current.couponCode || (config && config.ticketsEnabled))) return '';
        const invalidEmail = emailIssue(current);
        if (invalidEmail) return invalidEmail;
        if (current.registrantName.length < 1 || current.registrantName.length > 100 ||
            /[\x00-\x1f\x7f]/.test(current.registrantName)) {
            return 'Enter your name for registration. / 请填写登记姓名。';
        }
        return '';
    }

    function update() {
        const current = selection();
        total.textContent = config && current ? `$${(amount(current) / 100).toFixed(2)}` : '—';
        if (fee) {
            const charge = config && current ? Math.round(subtotal(current) * (config.feePercent || 0) / 100) : 0;
            fee.textContent = config && current ? `$${(charge / 100).toFixed(2)}` : '—';
        }
        error.textContent = current ? '' : 'Select 1–10 tickets and a donation from $0 to $500 with at most two decimal places. / 请选择 1–10 张门票，捐款为 $0–$500，最多两位小数。';
        const issue = current ? contactIssue(current) : '';
        const hasEmail = current && (current.registrantEmail || current.confirmRegistrantEmail);
        button.disabled = !config || !current || inFlight || completed || blockCheckout ||
            Boolean(issue && (!emailIssue(current) || !hasEmail));
        if (payArea && payHint) {
            const needsRegistration = Boolean(config && current && !inFlight && !completed &&
                !blockCheckout && issue && button.disabled);
            payHint.hidden = !needsRegistration;
            payArea.title = needsRegistration ? 'Complete registration above. / 请先完成上方登记。' : '';
        }
        if (coupon) {
            couponFields.hidden = !config || (config.ticketPricingVersion !== 2 && config.couponEnabled !== true);
            const contactRequired = Boolean(appliedCode || (config && config.ticketsEnabled));
            registrantFields.hidden = !contactRequired;
            if (registrantHelp) registrantHelp.hidden = !contactRequired;
            registrantName.required = contactRequired;
            registrantEmail.required = contactRequired;
            if (confirmRegistrantEmail) confirmRegistrantEmail.required = contactRequired;
            if (recordHelp) recordHelp.hidden = !config || !config.ticketsEnabled;
            applyCoupon.disabled = inFlight || Boolean(pending) || !coupon.value.trim();
            const freeRegistration = isFreeCoupon(appliedCode) && current && current.donationCents === 0;
            button.innerHTML = freeRegistration
                ? '<span class="lang-en">Confirm free registration</span><span class="lang-zh">确认免费登记</span>'
                : '<span class="lang-en">Continue to Square</span><span class="lang-zh">前往 Square 付款</span>';
            if (appliedCode) {
                couponStatus.className = 'ticket-validation';
                couponStatus.textContent = completed ? '' : 'Coupon successfully applied! Complete the steps below to finish your purchase. / 优惠码已成功使用！请完成以下步骤以完成购买。';
            }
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
            if (confirmRegistrantEmail) confirmRegistrantEmail.disabled = locked;
        }
    }

    async function readConfig() {
        const response = await fetch(options.configEndpoint, { signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error('Checkout server is unavailable.');
        const settings = await response.json();
        if (![1, 2].includes(settings.ticketPricingVersion) || !['production', 'sandbox'].includes(settings.environment) ||
            settings.adultCents !== options.adultCents || settings.childCents !== options.childCents ||
            settings.maxTickets !== 10 || settings.maxDonationCents !== 50000 ||
            (settings.ticketPricingVersion === 2 && (settings.feePercent !== 5 ||
                settings.earlyBirdCode !== 'Early Bird' || settings.earlyBirdAdultCents !== 2000 ||
                settings.earlyBirdChildCents !== 1500 || settings.earlyBirdDeadline !== 1799989200000))) {
            throw new Error('Checkout pricing or environment is invalid.');
        }
        return settings;
    }

    function changeMode(settings) {
        sessionStorage.removeItem(options.storageKey);
        pending = undefined;
        holdForm = false;
        completed = false;
        if (confirmation) confirmation.hidden = true;
        if (booking) booking.hidden = true;
        config = settings;
        lock(false);
        holdForm = false;
        blockCheckout = false;
        cancellationError = '';
        status.textContent = settings.environment === 'production'
            ? 'The site now accepts real payments. Review your selection and total, then continue to Square. / 网站现已启用真实付款，请检查门票和总额后再前往 Square。'
            : 'The site is now in sandbox mode. Check any previous real payment in Square before starting again. / 网站现为沙盒模式，重新开始前请先检查 Square 中之前的真实付款。';
    }

    [adults, children, donation].forEach(input => input.addEventListener('input', update));
    if (coupon) {
        [registrantName, registrantEmail, confirmRegistrantEmail].filter(Boolean).forEach(input => input.addEventListener('input', update));
        coupon.addEventListener('input', () => {
            appliedCode = '';
            couponStatus.textContent = '';
            couponStatus.className = '';
            update();
        });
        applyCoupon.addEventListener('click', async () => {
            if (inFlight || pending || !config) return;
            inFlight = true;
            lock(true);
            update();
            let message;
            try {
                const response = await fetch(options.couponEndpoint, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ couponCode: coupon.value.trim() }), signal: AbortSignal.timeout(15000)
                });
                const result = await response.json();
                if (!response.ok && result.code === 'INVALID_COUPON') {
                    throw new Error('Invalid coupon. / 优惠码无效。');
                }
                const code = coupon.value.trim();
                if (!response.ok || result.valid !== true || (code === 'Early Bird'
                    ? result.kind !== 'earlyBird' : /^OCOA-[A-F0-9]{24}$/.test(code)
                    ? result.kind !== 'individual'
                    : !Number.isInteger(result.remainingTickets) || result.remainingTickets < 0 || result.remainingTickets > 100)) {
                    throw new Error(response.ok ? 'Invalid coupon response.' : result.error || 'Unable to check coupon.');
                }
                if (code === 'GalaFreeAdmission' && result.remainingTickets === 0) throw new Error('No complimentary tickets remain.');
                appliedCode = coupon.value.trim();
                couponStatus.textContent = '';
                couponStatus.className = '';
                message = 'The coupon successfully applied. / 优惠码已成功使用。';
            } catch (exception) {
                appliedCode = '';
                console.error('Unable to apply coupon:', exception.name);
                couponStatus.className = 'ticket-validation';
                couponStatus.textContent = `${exception.message} / 无法使用优惠码，请检查后重试。`;
                message = couponStatus.textContent;
            } finally {
                inFlight = false;
                lock(false);
                update();
            }
            window.alert(message);
        });
    }
    if (reset && !options.cancelEndpoint) reset.addEventListener('click', () => {
        try {
            sessionStorage.removeItem(options.storageKey);
            pending = undefined;
            completed = false;
            if (confirmation) confirmation.hidden = true;
            if (booking) booking.hidden = true;
            lock(false);
            status.textContent = 'New selection. Your previous Square checkout may still be payable; verify it is unpaid before continuing to avoid a duplicate charge. / 可以重新选择；之前的 Square 付款页面可能仍可付款，请确认尚未付款后再继续，以免重复扣款。';
        } catch (exception) {
            console.error('Unable to reset checkout:', exception.name);
            status.textContent = 'Unable to reset checkout. Enable session storage and reload. / 无法重置付款，请启用会话存储后重新加载。';
        }
        update();
    });

    form.addEventListener('submit', async event => {
        event.preventDefault();
        const current = selection();
        if (current) {
            const issue = contactIssue(current);
            if (issue) {
                window.alert(issue);
                return;
            }
        }
        if (!config || inFlight || completed || blockCheckout || !current) {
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
            if (current.couponCode && current.couponCode !== 'Early Bird' && settings.couponEnabled !== true) {
                throw new Error('Coupon registration is unavailable.');
            }
            if (!pending || config.ticketPricingVersion === settings.ticketPricingVersion) config = settings;
            stage = 'storage';
            if (!pending) {
                const request = { ...current, idempotencyKey: crypto.randomUUID() };
                sessionStorage.setItem(options.storageKey, JSON.stringify({ request, config, awaitingResponse: true }));
                pending = request;
            }
            lock(true);
            stage = 'request';
            status.textContent = isFreeCoupon(pending.couponCode) && pending.donationCents === 0
                ? 'Recording complimentary registration in Square… / 正在 Square 中记录免费登记…'
                : 'Creating Square checkout… / 正在创建 Square 付款页面…';
            const response = await fetch(options.paymentEndpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(pending),
                signal: AbortSignal.timeout(isFreeCoupon(pending.couponCode) && pending.donationCents === 0 ? 45000 : 25000)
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
                    if (options.cancelEndpoint && result.ticketStatus === 'pending' && typeof result.cancelToken !== 'string') {
                        sessionStorage.setItem(options.storageKey, JSON.stringify({ request: pending, config,
                            registrationPath: result.registrationPath, awaitingResponse: false }));
                        blockCheckout = true;
                        status.textContent = 'This earlier ticket checkout cannot be canceled automatically. Its fields remain locked to prevent duplicate payment; contact the organizer. / 无法自动取消之前的门票付款页面。为避免重复扣款，表单保持锁定；请联系主办方。';
                        return;
                    }
                    sessionStorage.setItem(options.storageKey, JSON.stringify({ request: pending, config,
                        registrationPath: result.registrationPath,
                        ...(!['free', 'paid'].includes(result.ticketStatus) && typeof result.cancelToken === 'string'
                            ? { cancelToken: result.cancelToken } : {}),
                        awaitingResponse: false }));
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
                if (isFreeCoupon(pending.couponCode) && pending.donationCents === 0) {
                    throw new Error('Square did not confirm complimentary registration.');
                }
                const url = new URL(result.url);
                if (url.protocol !== 'https:' || url.hostname !== (config.environment === 'sandbox' ? 'sandbox.square.link' : 'square.link') ||
                    url.port || url.username || url.password || !/^\/u\/[a-zA-Z0-9_-]+$/.test(url.pathname) || url.search || url.hash ||
                    result.amountCents !== amount(pending) || result.environment !== config.environment ||
                    typeof result.orderId !== 'string' || !result.orderId ||
                    (options.cancelEndpoint && typeof result.cancelToken !== 'string')) {
                    throw new Error('Invalid Square checkout response.');
                }
                sessionStorage.setItem(options.storageKey, JSON.stringify({ request: pending, config,
                    ...(config.ticketsEnabled ? { registrationPath: result.registrationPath } : {}),
                    ...(typeof result.cancelToken === 'string' ? { cancelToken: result.cancelToken } : {}),
                    awaitingResponse: false }));
                window.location.assign(url.href);
            } else if (result.rejected === true) {
                sessionStorage.removeItem(options.storageKey);
                pending = undefined;
                holdForm = false;
                blockCheckout = false;
                lock(false);
                if (config.ticketPricingVersion !== settings.ticketPricingVersion) {
                    config = settings;
                    appliedCode = '';
                    cancellationError = '';
                    blockCheckout = false;
                    status.textContent = 'Previous checkout could not be resumed. Review the updated prices before continuing. / 无法继续之前的付款，请先核对更新后的价格。';
                } else {
                    status.textContent = `${result.error || 'Checkout was rejected. Contact the organizer or try again later.'} / 请求被拒绝，请检查选择或联系主办方。`;
                }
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
        let previousCancelToken;
        let previousAwaitingResponse = false;
        let currentSettings;
        inFlight = true;
        config = undefined;
        pending = undefined;
        holdForm = false;
        completed = false;
        appliedCode = '';
        cancellationError = '';
        blockCheckout = false;
        form.reset();
        if (couponStatus) {
            couponStatus.textContent = '';
            couponStatus.className = '';
        }
        if (confirmation) confirmation.hidden = true;
        if (booking) booking.hidden = true;
        lock(true);
        update();
        try {
            holdForm = true;
            const saved = sessionStorage.getItem(options.storageKey);
            holdForm = Boolean(saved);
            const settings = await readConfig();
            currentSettings = settings;
            if (saved) {
                const previous = JSON.parse(saved);
                if (previous.cancelToken !== undefined &&
                    (typeof previous.cancelToken !== 'string' || previous.cancelToken.length > 2048)) {
                    throw new Error('Stored checkout cancellation token is invalid.');
                }
                if (previous.awaitingResponse !== undefined && typeof previous.awaitingResponse !== 'boolean') {
                    throw new Error('Stored checkout response status is invalid.');
                }
                const legacy = previous.config && previous.config.ticketPricingVersion === 1 &&
                    settings.ticketPricingVersion === 2 && previous.config.adultCents === 2600 &&
                    previous.config.childCents === 1600;
                if (!previous.request || !previous.config ||
                    !['production', 'sandbox'].includes(previous.config.environment) ||
                    (!legacy && (previous.config.adultCents !== settings.adultCents || previous.config.childCents !== settings.childCents)) ||
                    typeof previous.request.idempotencyKey !== 'string' ||
                    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(previous.request.idempotencyKey) ||
                    !Number.isSafeInteger(previous.request.adults) || !Number.isSafeInteger(previous.request.children) ||
                    !Number.isSafeInteger(previous.request.donationCents)) {
                    throw new Error('Stored checkout is incompatible. Close this tab and open a new one.');
                }
                adults.value = String(previous.request.adults);
                children.value = String(previous.request.children);
                donation.value = (previous.request.donationCents / 100).toFixed(2);
                previousCancelToken = previous.cancelToken;
                previousAwaitingResponse = previous.awaitingResponse === true;
                if (settings.ticketsEnabled && previous.config.ticketsEnabled) {
                    if (typeof previous.request.registrantName !== 'string' || typeof previous.request.registrantEmail !== 'string') {
                        throw new Error('Stored registration contact is invalid.');
                    }
                    registrantName.value = previous.request.registrantName;
                    registrantEmail.value = previous.request.registrantEmail;
                    if (confirmRegistrantEmail) confirmRegistrantEmail.value = previous.request.registrantEmail;
                }
                if (previous.request.couponCode) {
                    if (!coupon || (previous.request.couponCode !== 'Early Bird' && settings.couponEnabled !== true) ||
                        typeof previous.request.couponCode !== 'string' ||
                        typeof previous.request.registrantName !== 'string' || typeof previous.request.registrantEmail !== 'string') {
                        throw new Error('Stored coupon registration is incompatible.');
                    }
                    appliedCode = previous.request.couponCode;
                    coupon.value = appliedCode;
                    registrantName.value = previous.request.registrantName;
                    registrantEmail.value = previous.request.registrantEmail;
                    if (confirmRegistrantEmail) confirmRegistrantEmail.value = previous.request.registrantEmail;
                }
                if (!selection()) throw new Error('Stored selection is invalid.');
                if (previous.config.environment !== settings.environment) {
                    if (!options.cancelEndpoint) {
                        changeMode(settings);
                        update();
                        return;
                    }
                    pending = previous.request;
                    cancellationError = 'Payment environment changed. The previous checkout cannot be canceled from this payment mode; contact the organizer before making another payment. / 付款环境已更改，无法在当前环境取消之前的付款页面；再次付款前请联系主办方。';
                    blockCheckout = true;
                    config = settings;
                    status.textContent = cancellationError;
                    return;
                }
                const modeChanged = Boolean(previous.config.ticketsEnabled) !== Boolean(settings.ticketsEnabled);
                if (modeChanged && !options.cancelEndpoint) {
                    changeMode(settings);
                    status.textContent = 'Ticket registration has changed. Check Square for any previous payment before starting again. / 门票登记方式已更新，重新登记前请检查 Square 中之前的付款。';
                    update();
                    return;
                }
                pending = previous.request;
                cancellationError = !options.cancelEndpoint || previousCancelToken || previousAwaitingResponse ? '' :
                    'This earlier checkout cannot be canceled automatically. Its fields remain locked to prevent duplicate payment; contact the organizer. / 无法自动取消之前的付款页面。为避免重复扣款，表单保持锁定；请联系主办方。';
                blockCheckout = Boolean(options.cancelEndpoint) && !previousCancelToken && !previousAwaitingResponse;
                let confirmed = false;
                const hasBooking = !modeChanged && settings.ticketsEnabled && /^\/tickets\/[0-9a-f]{48}$/.test(previous.registrationPath);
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
                    pending = undefined;
                    holdForm = false;
                } else {
                    if (modeChanged && !previousCancelToken) {
                        cancellationError = 'Ticket registration has changed and the earlier checkout has no cancellation token. Its fields remain locked; contact the organizer before paying again. / 门票登记方式已更新，且之前的付款页面没有取消凭证。表单保持锁定，请联系主办方。';
                        blockCheckout = true;
                    }
                }
                if (booking && hasBooking && !confirmed) {
                    booking.href = previous.registrationPath;
                    booking.hidden = false;
                }
                config = settings;
            }
            if (!config) config = settings;
            if (pending && options.cancelEndpoint && !cancellationError && previousCancelToken) {
                status.textContent = 'Canceling your previous Square checkout… / 正在取消之前的 Square 付款页面…';
                const response = await fetch(options.cancelEndpoint, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ cancelToken: previousCancelToken }), signal: AbortSignal.timeout(25000)
                });
                const result = await response.json();
                if (!response.ok || result.cancelled !== true) {
                    blockCheckout = true;
                    throw new Error(result.error || 'Unable to cancel the previous Square checkout.');
                }
                sessionStorage.removeItem(options.storageKey);
                pending = undefined;
                holdForm = false;
                blockCheckout = false;
                config = currentSettings;
                if (booking) booking.hidden = true;
                if (result.individualCouponHeld === true) {
                    appliedCode = '';
                    coupon.value = '';
                    status.textContent = 'Previous checkout canceled. Your individual coupon remains reserved for organizer review; contact the organizer before using it again. / 之前的付款页面已取消。您的个人优惠码仍被保留待主办方核查，请联系主办方。';
                } else {
                    status.textContent = 'Previous Square checkout canceled. You can now edit your selection. / 之前的 Square 付款页面已取消，现在可以修改购票选择。';
                }
            } else if (pending && previousAwaitingResponse) {
                status.textContent = 'The previous checkout response was not saved. Continue to safely recover the same Square checkout. / 上次未能保存付款页面结果，请继续以安全方式恢复同一 Square 付款页面。';
            } else if (pending && !options.cancelEndpoint) {
                status.textContent = 'Resume your previous checkout or change the selection below. Your earlier Square checkout may still be payable; verify it is unpaid before starting another. / 可以继续上次付款或修改下方选择。之前的 Square 付款页面可能仍可付款，开始新付款前请先确认尚未付款。';
            } else if (pending) {
                status.textContent = cancellationError ||
                    'This earlier checkout cannot be canceled automatically. Its fields remain locked to prevent duplicate payment; contact the organizer. / 无法自动取消之前的付款页面。为避免重复扣款，表单保持锁定；请联系主办方。';
            } else status.textContent = settings.environment === 'sandbox'
                    ? 'Sandbox test only. No real payment or ticket. / 仅为沙盒测试，不会产生真实付款或出票。'
                    : 'Secure checkout and receipt provided by Square. / Square 提供安全付款服务和付款收据。';
        } catch (exception) {
            console.error('Checkout initialization failed:', exception.name);
            if (pending || holdForm) blockCheckout = true;
            status.textContent = pending || holdForm
                ? `${exception.message || 'Unable to cancel the previous Square checkout.'} / 无法取消之前的 Square 付款页面。为避免重复扣款，表单保持锁定；请重试或联系主办方。`
                : 'Checkout is unavailable. If you have an earlier checkout, check its registration or contact the organizer before starting again. / 无法付款。如果您有之前的订单，请先检查登记或联系主办方。';
        } finally {
            inFlight = false;
            lock(Boolean(pending) || holdForm);
            update();
        }
    }
    window.addEventListener('pageshow', event => {
        if (event.persisted) return initialize();
    });
    return initialize();
};
