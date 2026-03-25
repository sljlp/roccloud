(() => {
    'use strict';

    function switchTab(name) {
        document.querySelectorAll('.auth-tab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
        const tab = document.querySelector(`.auth-tab[data-tab="${name}"]`);
        const panel = document.getElementById('tab-' + name);
        if (tab) tab.classList.add('active');
        if (panel) panel.classList.add('active');
    }

    // ── Tab switching (login page) ──────────────────────────────────────
    document.querySelectorAll('.auth-tab').forEach(tab => {
        tab.addEventListener('click', () => switchTab(tab.dataset.tab));
    });

    // ── In-page tab links (e.g. "forgot password?" link) ────────────────
    document.querySelectorAll('[data-switch-tab]').forEach(link => {
        link.addEventListener('click', e => {
            e.preventDefault();
            switchTab(link.dataset.switchTab);
        });
    });

    // ── Send verification code ──────────────────────────────────────────
    document.querySelectorAll('.btn-send-code').forEach(btn => {
        btn.addEventListener('click', async () => {
            const emailInput = document.getElementById(btn.dataset.emailInput);
            const email = emailInput ? emailInput.value.trim() : '';
            const purpose = btn.dataset.purpose || 'register';

            if (!email || !email.includes('@')) {
                showToast('请输入有效的邮箱地址', 'error');
                if (emailInput) emailInput.focus();
                return;
            }

            btn.disabled = true;
            btn.textContent = '发送中...';

            try {
                const res = await fetch('/api/send_code', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email, purpose }),
                });
                const data = await res.json();

                if (res.ok) {
                    showToast(data.message || '验证码已发送', 'success');
                    startCountdown(btn, 60);
                } else {
                    showToast(data.error || '发送失败', 'error');
                    btn.disabled = false;
                    btn.textContent = '发送验证码';
                }
            } catch {
                showToast('网络错误，请重试', 'error');
                btn.disabled = false;
                btn.textContent = '发送验证码';
            }
        });
    });

    // ── Forgot password form ────────────────────────────────────────────
    const forgotForm = document.getElementById('forgotForm');
    if (forgotForm) {
        forgotForm.addEventListener('submit', async e => {
            e.preventDefault();
            const email = document.getElementById('forgotEmail').value.trim();
            const code = document.getElementById('forgotCode').value.trim();
            const password = document.getElementById('forgotPassword').value;

            if (!email || !code || !password) {
                showToast('请填写所有字段', 'error');
                return;
            }
            if (password.length < 6) {
                showToast('密码至少需要6位', 'error');
                return;
            }

            const submitBtn = forgotForm.querySelector('button[type="submit"]');
            submitBtn.disabled = true;

            try {
                const res = await fetch('/api/reset_password', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email, code, password }),
                });
                const data = await res.json();

                if (res.ok) {
                    showToast(data.message || '密码重置成功', 'success');
                    forgotForm.reset();
                    setTimeout(() => switchTab('login'), 1500);
                } else {
                    showToast(data.error || '重置失败', 'error');
                }
            } catch {
                showToast('网络错误，请重试', 'error');
            } finally {
                submitBtn.disabled = false;
            }
        });
    }

    function startCountdown(btn, seconds) {
        let remaining = seconds;
        btn.textContent = `${remaining}s`;
        btn.disabled = true;
        const timer = setInterval(() => {
            remaining--;
            if (remaining <= 0) {
                clearInterval(timer);
                btn.textContent = '发送验证码';
                btn.disabled = false;
            } else {
                btn.textContent = `${remaining}s`;
            }
        }, 1000);
    }

    function showToast(message, type) {
        const existing = document.querySelector('.flash-container');
        if (existing) existing.remove();

        const container = document.createElement('div');
        container.className = 'flash-container';
        const icon = type === 'success' ? 'check-circle' : 'exclamation-circle';
        container.innerHTML = `
            <div class="flash flash-${type}">
                <i class="fas fa-${icon}"></i>
                ${message}
                <button class="flash-close" onclick="this.parentElement.parentElement.remove()">&times;</button>
            </div>`;
        document.body.appendChild(container);
        setTimeout(() => container.remove(), 4000);
    }
})();
