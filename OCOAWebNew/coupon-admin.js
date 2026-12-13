'use strict';

(function () {
    const element = id => document.getElementById(id);
    const status = element('status');
    let coupons = [];

    async function request(path, body) {
        const response = await fetch(path, body === undefined ? { signal: AbortSignal.timeout(15000) } : {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000)
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Request failed. / 请求失败。');
        return result;
    }

    function showError(error) {
        console.error('Coupon management failed:', error.name);
        status.textContent = `${error.message} / 操作未完成，请重试。`;
    }

    async function load() {
        const result = await request('/api/staff/coupons');
        if (!Array.isArray(result.coupons)) throw new Error('Invalid coupon list.');
        coupons = result.coupons;
        const rows = coupons.map(coupon => {
            const row = document.createElement('p');
            const text = document.createElement('span');
            text.textContent = `${coupon.code} — ${coupon.status}${coupon.order_id ? ` — Square order: ${coupon.order_id}` : ''} `;
            row.append(text);
            const copy = document.createElement('button');
            copy.type = 'button';
            copy.textContent = 'Copy / 复制';
            copy.addEventListener('click', async () => {
                try {
                    await navigator.clipboard.writeText(coupon.code);
                    status.textContent = 'Coupon copied. / 优惠码已复制。';
                } catch (error) {
                    showError(error);
                }
            });
            row.append(copy);
            if (coupon.status === 'available') {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = 'Disable / 停用';
                button.addEventListener('click', async () => {
                    if (!window.confirm('Disable this coupon? / 停用此优惠码？')) return;
                    button.disabled = true;
                    try {
                        await request('/api/staff/coupons', { action: 'disable', code: coupon.code });
                        await load();
                        status.textContent = 'Coupon disabled. / 优惠码已停用。';
                    } catch (error) {
                        showError(error);
                        button.disabled = false;
                    }
                });
                row.append(button);
            }
            return row;
        });
        element('coupons').replaceChildren(...rows);
        element('login').hidden = true;
        element('manager').hidden = false;
    }

    element('login').addEventListener('submit', async event => {
        event.preventDefault();
        const password = element('password');
        try {
            await request('/api/staff/login', { password: password.value });
            await load();
            status.textContent = 'Signed in. / 已登录。';
        } catch (error) {
            showError(error);
        } finally {
            password.value = '';
        }
    });
    element('generate').addEventListener('submit', async event => {
        event.preventDefault();
        const button = event.submitter;
        button.disabled = true;
        try {
            const result = await request('/api/staff/coupons', { action: 'generate', count: Number(element('count').value) });
            if (!Array.isArray(result.codes)) throw new Error('Code generation was not confirmed. Refresh before retrying.');
            await load();
            status.textContent = `Generated ${result.codes.length} codes. / 已生成 ${result.codes.length} 个优惠码。`;
        } catch (error) {
            console.error('Coupon generation could not be confirmed:', error.name);
            status.textContent = 'Generation could not be confirmed. Refresh the list before trying again. / 无法确认是否已生成，请先刷新列表再重试。';
        } finally {
            button.disabled = false;
        }
    });
    element('refresh').addEventListener('click', async () => {
        try { await load(); status.textContent = 'Updated. / 已更新。'; } catch (error) { showError(error); }
    });
    element('export').addEventListener('click', () => {
        const csv = ['code,status', ...coupons.map(coupon => `${coupon.code},${coupon.status}`)].join('\r\n');
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = 'gala-coupons.csv';
        link.click();
        URL.revokeObjectURL(url);
    });
    element('logout').addEventListener('click', async () => {
        try {
            await request('/api/staff/logout', {});
            coupons = [];
            element('coupons').replaceChildren();
            element('manager').hidden = true;
            element('login').hidden = false;
            status.textContent = 'Signed out. / 已退出。';
        } catch (error) { showError(error); }
    });
    request('/api/staff/session').then(session => {
        if (session.authenticated) return load();
    }).catch(showError);
})();
