'use strict';

(function () {
    const element = id => document.getElementById(id);
    const status = element('status');
    const staffStatus = element('staffStatus');
    const match = /^\/(ticket|tickets)\/([0-9a-f]{48})$/.exec(location.pathname);
    let authenticated = false;
    let ticket;
    let booking;
    let timer;
    let polls = 0;
    let warningOnly = false;
    let speechAttempt = 0;

    async function request(path, body) {
        const response = await fetch(path, body === undefined
            ? { signal: AbortSignal.timeout(15000) }
            : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
                signal: AbortSignal.timeout(20000) });
        const result = await response.json();
        if (!response.ok) {
            const error = new Error(result.error || 'Request could not be confirmed. / 无法确认请求。');
            error.status = response.status;
            throw error;
        }
        return result;
    }

    function staffControls() {
        const correctable = booking && ['free', 'paid'].includes(booking.state) && booking.email_state === 'failed' &&
            (booking.email_provider || 'resend') === 'resend';
        element('staffSection').hidden = warningOnly || (!ticket && !correctable && !authenticated);
        element('staffLogin').hidden = authenticated;
        element('logout').hidden = !authenticated;
        element('checkIn').hidden = !authenticated || !ticket || !['free', 'paid'].includes(ticket.state) || Boolean(ticket.checked_in_at);
        element('emailCorrection').hidden = !authenticated || !correctable;
    }

    function playWarning() {
        const audioStatus = element('warningAudioStatus');
        if (typeof window === 'undefined' || !window.speechSynthesis ||
            typeof window.SpeechSynthesisUtterance !== 'function') {
            element('warningAudio').disabled = true;
            audioStatus.textContent = 'Spoken warnings are not supported on this device. / 此设备不支持语音警告。';
            return;
        }
        const attempt = ++speechAttempt;
        try {
            const speech = new window.SpeechSynthesisUtterance('This ticket has been used or invalid');
            speech.lang = 'en-US';
            speech.onstart = () => {
                if (attempt === speechAttempt && warningOnly) audioStatus.textContent = '';
            };
            speech.onerror = () => {
                if (attempt === speechAttempt && warningOnly) {
                    audioStatus.textContent = 'Sound could not play. Tap Play warning. / 无法播放声音，请点击播放警告。';
                }
            };
            window.speechSynthesis.cancel();
            window.speechSynthesis.speak(speech);
        } catch (error) {
            console.error('Unable to play ticket warning:', error.name);
            audioStatus.textContent = 'Sound could not play. Tap Play warning. / 无法播放声音，请点击播放警告。';
        }
    }

    function showWarning(message, checkedIn = false) {
        warningOnly = true;
        element('ticketPage').className = 'warning-only';
        status.className = checkedIn ? 'error checked-warning' : 'error';
        status.textContent = message;
        element('warningIcon').hidden = false;
        element('warningAudio').hidden = false;
        element('warningAudio').disabled = false;
        element('warningAudioStatus').hidden = false;
        element('warningAudioStatus').textContent = 'If you do not hear sound, tap Play warning. / 如无声音，请点击播放警告。';
        staffControls();
        playWarning();
    }

    function stateMessage(state, checkedIn) {
        if (state === 'pending') return 'Payment is not yet confirmed. No admission tickets have been issued. / 尚未确认付款，未生成入场门票。';
        if (state === 'refund_review') return 'Tickets are blocked following a refund. Contact the organizer. / 退款后门票已暂停使用，请联系主办方。';
        if (state === 'cancelled') return 'Registration is cancelled. These tickets cannot be used. / 登记已取消，门票不能使用。';
        if (checkedIn) return 'This ticket has already been checked in. / 此门票已登记入场。';
        return 'Confirmed admission. Show each ticket QR to staff. / 入场登记已确认，请向工作人员出示每张门票二维码。';
    }

    function emailMessage(state) {
        if (state === 'accepted') return 'Ticket email accepted by the email provider. Check your inbox and spam folder; delivery is not confirmed here. / 邮件服务已接收门票邮件，请检查收件箱及垃圾邮件，此处不能确认投递结果。';
        if (state === 'failed') return 'Ticket email could not be confirmed and will be retried. You can download your QR codes below. / 无法确认门票邮件发送，将重试；可在下方下载二维码。';
        if (state === 'review') return 'Email needs organizer review. Save this page and download your ticket QR codes. / 邮件需要主办方检查，请保存本页并下载门票二维码。';
        if (['pending', 'sending'].includes(state)) return 'Ticket email is queued. You can also download the QR codes below. / 门票邮件已排队，也可在下方下载二维码。';
        return '';
    }

    function card(item) {
        if (!/^[0-9a-f]{48}$/.test(item.token) || !['adult', 'child'].includes(item.kind) || !Number.isInteger(item.ordinal)) {
            throw new Error('Invalid ticket data. / 门票数据无效。');
        }
        const section = document.createElement('article');
        section.className = 'ticket';
        const heading = document.createElement('h2');
        heading.textContent = `${item.kind === 'adult' ? 'Adult / 成人' : 'Child / 儿童'} · ${item.ordinal}`;
        const used = document.createElement('p');
        used.textContent = item.checked_in_at ? 'Already checked in / 已登记入场' : 'Not yet checked in / 尚未登记入场';
        const image = document.createElement('img');
        image.src = `/api/tickets/${item.token}/qr.png`;
        image.alt = `Ticket ${item.ordinal} QR code / 门票二维码`;
        image.width = image.height = 320;
        const download = document.createElement('a');
        download.href = image.src;
        download.download = `gala-${item.kind}-${item.ordinal}.png`;
        download.textContent = 'Download QR / 下载二维码';
        section.append(heading, used, image, download);
        return section;
    }

    async function load() {
        clearTimeout(timer);
        warningOnly = false;
        speechAttempt++;
        element('ticketPage').className = '';
        status.className = '';
        element('warningIcon').hidden = true;
        element('warningAudio').hidden = true;
        element('warningAudioStatus').hidden = true;
        ticket = undefined;
        element('checkIn').hidden = true;
        element('staffSection').hidden = true;
        element('summary').textContent = '';
        try {
            if (!match) throw new Error('Invalid ticket link. / 门票链接无效。');
            const single = match[1] === 'ticket';
            const result = await request(single ? `/api/tickets/${match[2]}` : `/api/registrations/${match[2]}`);
            if (!['pending', 'free', 'paid', 'refund_review', 'cancelled'].includes(result.state) ||
                !['sandbox', 'production'].includes(result.environment)) throw new Error('Invalid registration status. / 登记状态无效。');
            element('sandboxNotice').hidden = result.environment !== 'sandbox';
            status.textContent = stateMessage(result.state, single && result.checked_in_at);
            element('ticketList').replaceChildren();
            element('staffSection').hidden = false;
            if (single) {
                element('refresh').hidden = false;
                ticket = result;
                if (result.checked_in_at) {
                    showWarning('Has been checked in\nor invalid ticket\n\n\n已登记入场\n或门票无效', true);
                    return;
                }
                if (!['free', 'paid'].includes(result.state)) {
                    showWarning(`Invalid ticket / 门票无效\n${stateMessage(result.state, false)}`);
                    return;
                }
                element('summary').textContent = `${result.kind === 'adult' ? 'Adult / 成人' : 'Child / 儿童'} · ${result.ordinal}`;
            } else {
                booking = result;
                if (!Array.isArray(result.tickets)) throw new Error('Tickets could not be loaded. / 无法加载门票。');
                element('summary').textContent = `Adults / 成人: ${result.adults}; Children / 儿童: ${result.children}; Total / 总额: $${(result.expected_cents / 100).toFixed(2)}; Square: ${result.order_id || 'pending'}`;
                element('emailStatus').textContent = emailMessage(result.email_state);
                if (['free', 'paid'].includes(result.state)) {
                    if (result.tickets.length !== result.adults + result.children) throw new Error('Ticket set is incomplete. Contact the organizer. / 门票不完整，请联系主办方。');
                    const cards = result.tickets.map(card);
                    element('ticketList').append(...cards);
                }
                element('refresh').hidden = ['free', 'paid'].includes(result.state);
                if ((result.state === 'pending' || ['pending', 'sending', 'failed'].includes(result.email_state)) && polls++ < 120) {
                    timer = setTimeout(load, 5000);
                }
            }
            try {
                const session = await request('/api/staff/session');
                if (typeof session.authenticated !== 'boolean') throw new Error('Invalid staff session. / 工作人员会话无效。');
                authenticated = session.authenticated;
            } catch (error) {
                authenticated = false;
                console.error('Unable to verify staff session:', error.name);
                staffStatus.textContent = error.message;
            }
            staffControls();
        } catch (error) {
            console.error('Unable to load tickets:', error.name);
            element('refresh').hidden = Boolean(match && match[1] === 'tickets' && element('ticketList').children.length);
            status.className = 'error';
            status.textContent = error.message;
            if (match && match[1] === 'ticket' && error.status === 404) showWarning('Invalid ticket / 门票无效');
        }
    }

    element('staffLogin').addEventListener('submit', async event => {
        event.preventDefault();
        const password = element('staffPassword');
        try {
            const result = await request('/api/staff/login', { password: password.value });
            if (result.authenticated !== true) throw new Error('Staff sign-in was not confirmed. / 无法确认登录。');
            authenticated = true;
            staffControls();
            staffStatus.textContent = ticket
                ? 'Staff signed in. Check the ticket status before marking admission. / 工作人员已登录，请核对门票状态后登记入场。'
                : 'Staff signed in. Review Resend logs before correcting a rejected email. / 工作人员已登录，更正被拒绝的邮件前请检查 Resend 发送记录。';
        } catch (error) {
            console.error('Staff sign-in failed:', error.name);
            staffStatus.textContent = error.message;
        } finally {
            password.value = '';
        }
    });
    element('checkIn').addEventListener('click', async () => {
        const button = element('checkIn');
        button.disabled = true;
        try {
            await request(`/api/tickets/${match[2]}/check-in`, {});
            await load();
            staffStatus.textContent = 'Admission recorded. / 已记录入场。';
        } catch (error) {
            console.error('Check-in failed:', error.name);
            await load();
            staffStatus.textContent = error.message;
        } finally {
            button.disabled = false;
        }
    });
    element('emailCorrection').addEventListener('submit', async event => {
        event.preventDefault();
        const button = element('correctEmailButton');
        button.disabled = true;
        try {
            const result = await request(`/api/registrations/${match[2]}/email-correction`, {
                email: element('ticketEmail').value,
                previousAttemptsRejected: element('previousAttemptsRejected').checked
            });
            if (result.emailState !== 'pending') throw new Error('Email correction was not confirmed. / 无法确认邮件更正。');
            element('ticketEmail').value = '';
            element('previousAttemptsRejected').checked = false;
            polls = 0;
            await load();
            staffStatus.textContent = 'Existing tickets queued for the corrected recipient. Check the email status and inbox. / 原门票已排队发送至更正后的邮箱，请检查邮件状态和收件箱。';
        } catch (error) {
            console.error('Ticket email correction failed:', error.name);
            staffStatus.textContent = error.message;
        } finally {
            button.disabled = false;
        }
    });
    element('logout').addEventListener('click', async () => {
        try {
            await request('/api/staff/logout', {});
            authenticated = false;
            staffControls();
            staffStatus.textContent = 'Staff signed out. / 工作人员已退出。';
        } catch (error) {
            console.error('Staff sign-out failed:', error.name);
            staffStatus.textContent = error.message;
        }
    });
    element('warningAudio').addEventListener('click', playWarning);
    element('refresh').addEventListener('click', load);
    load();
})();
