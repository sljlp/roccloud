(() => {
    'use strict';

    const $ = sel => document.querySelector(sel);
    const $$ = sel => document.querySelectorAll(sel);
    let viewingUserId = null;
    let searchTimers = {};

    // ── API helper ──────────────────────────────────────────────────────
    async function api(url, opts = {}) {
        let res;
        try {
            res = await fetch(url, opts);
        } catch (e) {
            throw new Error('网络连接失败，请检查网络或刷新页面重试');
        }
        if (res.status === 401) {
            location.href = '/login';
            throw new Error('登录已过期，正在跳转登录页面...');
        }
        let data;
        try {
            data = await res.json();
        } catch (e) {
            throw new Error(`服务器响应异常 (HTTP ${res.status})`);
        }
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        return data;
    }

    function esc(str) {
        const d = document.createElement('div');
        d.textContent = str;
        return d.innerHTML;
    }

    function toast(msg, type = 'success') {
        const old = $('.flash-container');
        if (old) old.remove();
        const c = document.createElement('div');
        c.className = 'flash-container';
        const icon = type === 'success' ? 'check-circle' : 'exclamation-circle';
        c.innerHTML = `<div class="flash flash-${type}">
            <i class="fas fa-${icon}"></i> ${msg}
            <button class="flash-close" onclick="this.parentElement.parentElement.remove()">&times;</button>
        </div>`;
        document.body.appendChild(c);
        setTimeout(() => c.remove(), 3500);
    }

    // ── Panel switching ─────────────────────────────────────────────────
    const sidebarOverlayEl = $('#sidebarOverlay');
    function closeSidebar() {
        $('.sidebar').classList.remove('open');
        if (sidebarOverlayEl) sidebarOverlayEl.classList.remove('active');
    }

    $$('.nav-item[data-panel]').forEach(item => {
        item.addEventListener('click', e => {
            e.preventDefault();
            $$('.nav-item[data-panel]').forEach(n => n.classList.remove('active'));
            $$('.admin-panel').forEach(p => p.classList.remove('active'));
            item.classList.add('active');
            const panel = $(`#panel-${item.dataset.panel}`);
            if (panel) panel.classList.add('active');
            if (item.dataset.panel === 'dashboard') loadStats();
            if (item.dataset.panel === 'users') loadUsers();
            if (item.dataset.panel === 'files') { viewingUserId = null; loadAllFiles(); }
            if (item.dataset.panel === 'ips') loadIPs();
            if (item.dataset.panel === 'settings') loadSettings();
            closeSidebar();
        });
    });

    // ── Sidebar toggle (mobile) ─────────────────────────────────────────
    $$('.sidebar-toggle').forEach(btn => {
        btn.addEventListener('click', () => {
            const open = $('.sidebar').classList.toggle('open');
            if (sidebarOverlayEl) sidebarOverlayEl.classList.toggle('active', open);
        });
    });
    if (sidebarOverlayEl) sidebarOverlayEl.addEventListener('click', closeSidebar);

    // ── Dashboard Stats ─────────────────────────────────────────────────
    async function loadStats() {
        const d = await api('/admin/api/stats');
        $('#adminStats').innerHTML = `
            <div class="stat-card">
                <div class="stat-icon"><i class="fas fa-users"></i></div>
                <div class="stat-detail">
                    <div class="stat-value">${d.user_count}</div>
                    <div class="stat-label">注册用户</div>
                </div>
            </div>
            <div class="stat-card">
                <div class="stat-icon icon-files"><i class="fas fa-file-alt"></i></div>
                <div class="stat-detail">
                    <div class="stat-value">${d.file_count}</div>
                    <div class="stat-label">总文件数</div>
                </div>
            </div>
            <div class="stat-card">
                <div class="stat-icon icon-storage"><i class="fas fa-database"></i></div>
                <div class="stat-detail">
                    <div class="stat-value">${d.human_size}</div>
                    <div class="stat-label">占用空间</div>
                </div>
            </div>
            <div class="stat-card">
                <div class="stat-icon icon-admin"><i class="fas fa-user-shield"></i></div>
                <div class="stat-detail">
                    <div class="stat-value">${d.admin_count}</div>
                    <div class="stat-label">管理员</div>
                </div>
            </div>`;
    }

    // ── User Management ─────────────────────────────────────────────────
    async function loadUsers(search = '') {
        const params = search ? `?search=${encodeURIComponent(search)}` : '';
        const d = await api(`/admin/api/users${params}`);
        const tbody = $('#userTableBody');
        if (!d.users.length) {
            tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">暂无用户</td></tr>';
            return;
        }
        tbody.innerHTML = d.users.map(u => {
            const badges = [];
            if (u.is_admin) badges.push('<span class="badge badge-admin">管理员</span>');
            if (u.is_disabled) badges.push('<span class="badge badge-disabled">已禁用</span>');
            if (!u.is_disabled && !u.is_admin) badges.push('<span class="badge badge-active">正常</span>');
            return `<tr data-uid="${u.id}">
                <td>${u.id}</td>
                <td><strong>${esc(u.username)}</strong></td>
                <td>${esc(u.email)}</td>
                <td>${u.file_count}</td>
                <td>${u.human_size}</td>
                <td><code class="ip-code">${esc(u.last_login_ip)}</code></td>
                <td>${u.last_login_at}</td>
                <td>${badges.join(' ')}</td>
                <td class="action-cell">
                    <button class="btn-action" onclick="adminAction('files',${u.id})" title="查看文件">
                        <i class="fas fa-folder-open"></i>
                    </button>
                    <button class="btn-action" onclick="adminAction('toggleDisable',${u.id})" title="${u.is_disabled ? '启用' : '禁用'}">
                        <i class="fas fa-${u.is_disabled ? 'unlock' : 'ban'}"></i>
                    </button>
                    <button class="btn-action ${u.is_admin ? 'active-admin' : ''}" onclick="adminAction('toggleAdmin',${u.id},'${esc(u.username)}',${u.is_admin})" title="${u.is_admin ? '取消管理员' : '设为管理员'}">
                        <i class="fas fa-user-shield"></i>
                    </button>
                    <button class="btn-action" onclick="adminAction('resetPwd',${u.id},'${esc(u.username)}')" title="重置密码">
                        <i class="fas fa-key"></i>
                    </button>
                    <button class="btn-action danger" onclick="adminAction('deleteUser',${u.id},'${esc(u.username)}')" title="删除用户">
                        <i class="fas fa-trash"></i>
                    </button>
                </td>
            </tr>`;
        }).join('');
    }

    // ── File Management ─────────────────────────────────────────────────
    async function loadAllFiles(search = '') {
        viewingUserId = null;
        $('#filesPanelTitle').textContent = '全部文件';
        $('#btnBackAllFiles').style.display = 'none';
        const params = search ? `?search=${encodeURIComponent(search)}` : '';
        const d = await api(`/admin/api/files/all${params}`);
        renderFileTable(d.files, true);
    }

    async function loadUserFiles(userId, search = '') {
        viewingUserId = userId;
        $('#btnBackAllFiles').style.display = '';
        const params = search ? `?search=${encodeURIComponent(search)}` : '';
        const d = await api(`/admin/api/users/${userId}/files${params}`);
        $('#filesPanelTitle').textContent = `${d.user.username} 的文件`;
        renderFileTable(d.files, false);
    }

    let selectedFileIds = new Set();

    function renderFileTable(files, showOwner) {
        selectedFileIds.clear();
        updateFileBatchBar();
        const tbody = $('#fileTableBody');
        if ($('#fileSelectAll')) $('#fileSelectAll').checked = false;
        if (!files.length) {
            tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">暂无文件</td></tr>';
            return;
        }
        tbody.innerHTML = files.map(f => `
            <tr data-fid="${f.id}">
                <td class="td-check"><input type="checkbox" class="file-row-check" data-fid="${f.id}"></td>
                <td>
                    <div class="file-cell">
                        <i class="${getFileIcon(f.category)}"></i>
                        <span title="${esc(f.name)}">${esc(f.name)}</span>
                    </div>
                </td>
                <td>${showOwner && f.owner ? esc(f.owner) : '-'}</td>
                <td>${f.human_size}</td>
                <td><span class="badge badge-cat">${f.category}</span></td>
                <td>${f.uploaded_at}</td>
                <td class="action-cell">
                    <a href="/api/download/${f.id}" class="btn-action" title="下载">
                        <i class="fas fa-download"></i>
                    </a>
                    <button class="btn-action danger" onclick="adminAction('deleteFile',${f.id})" title="删除">
                        <i class="fas fa-trash"></i>
                    </button>
                </td>
            </tr>`).join('');

        tbody.querySelectorAll('.file-row-check').forEach(cb => {
            cb.addEventListener('change', () => {
                const fid = parseInt(cb.dataset.fid);
                if (cb.checked) selectedFileIds.add(fid);
                else selectedFileIds.delete(fid);
                updateFileBatchBar();
                const allCbs = tbody.querySelectorAll('.file-row-check');
                $('#fileSelectAll').checked = selectedFileIds.size === allCbs.length && allCbs.length > 0;
            });
        });
    }

    function updateFileBatchBar() {
        const bar = $('#fileBatchBar');
        if (selectedFileIds.size > 0) {
            bar.style.display = '';
            $('#fileBatchCount').textContent = `已选 ${selectedFileIds.size} 个文件`;
        } else {
            bar.style.display = 'none';
        }
    }

    const FILE_ICONS = {
        image: 'fas fa-file-image', video: 'fas fa-file-video',
        audio: 'fas fa-file-audio', pdf: 'fas fa-file-pdf',
        text: 'fas fa-file-code', other: 'fas fa-file',
    };
    function getFileIcon(cat) { return FILE_ICONS[cat] || FILE_ICONS.other; }

    // ── Actions ─────────────────────────────────────────────────────────
    window.adminAction = async function(action, id, extra) {
        try {
            if (action === 'files') {
                $$('.nav-item[data-panel]').forEach(n => n.classList.remove('active'));
                $$('.admin-panel').forEach(p => p.classList.remove('active'));
                $('[data-panel="files"]').classList.add('active');
                $('#panel-files').classList.add('active');
                loadUserFiles(id);

            } else if (action === 'toggleDisable') {
                await api(`/admin/api/users/${id}/toggle_disable`, { method: 'POST' });
                toast('用户状态已更新');
                loadUsers($('#userSearch').value);

            } else if (action === 'toggleAdmin') {
                const username = extra;
                const isCurrentlyAdmin = arguments[3];
                const msg = isCurrentlyAdmin
                    ? `确定要取消用户 "${username}" 的管理员权限吗？`
                    : `确定要将用户 "${username}" 设为管理员吗？\n管理员可以管理所有用户和文件，且不受 IP 限制。`;
                if (!confirm(msg)) return;
                const res = await api(`/admin/api/users/${id}/toggle_admin`, { method: 'POST' });
                toast(res.is_admin ? `"${username}" 已设为管理员` : `"${username}" 已取消管理员`);
                loadUsers($('#userSearch').value);
                loadStats();

            } else if (action === 'resetPwd') {
                $('#resetUsername').textContent = extra;
                $('#resetPassword').value = '';
                $('#resetModal').classList.add('active');
                $('#resetModal').dataset.userId = id;

            } else if (action === 'deleteUser') {
                if (!confirm(`确定要删除用户 "${extra}" 及其所有文件吗？此操作不可恢复！`)) return;
                await api(`/admin/api/users/${id}`, { method: 'DELETE' });
                toast('用户已删除');
                loadUsers($('#userSearch').value);
                loadStats();

            } else if (action === 'deleteFile') {
                if (!confirm('确定要删除此文件吗？')) return;
                await api(`/admin/api/files/${id}`, { method: 'DELETE' });
                toast('文件已删除');
                if (viewingUserId) loadUserFiles(viewingUserId, $('#fileSearch').value);
                else loadAllFiles($('#fileSearch').value);
            }
        } catch (err) {
            toast(err.message, 'error');
        }
    };

    // ── Password Reset Modal ────────────────────────────────────────────
    function closeResetModal() { $('#resetModal').classList.remove('active'); }
    $('#resetClose').addEventListener('click', closeResetModal);
    $('#resetOverlay').addEventListener('click', closeResetModal);
    $('#resetConfirm').addEventListener('click', async () => {
        const uid = $('#resetModal').dataset.userId;
        const pw = $('#resetPassword').value;
        try {
            await api(`/admin/api/users/${uid}/reset_password`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: pw }),
            });
            toast('密码已重置');
            closeResetModal();
        } catch (err) { toast(err.message, 'error'); }
    });

    // ── Search ──────────────────────────────────────────────────────────
    $('#userSearch').addEventListener('input', e => {
        clearTimeout(searchTimers.user);
        searchTimers.user = setTimeout(() => loadUsers(e.target.value), 300);
    });
    $('#fileSearch').addEventListener('input', e => {
        clearTimeout(searchTimers.file);
        searchTimers.file = setTimeout(() => {
            if (viewingUserId) loadUserFiles(viewingUserId, e.target.value);
            else loadAllFiles(e.target.value);
        }, 300);
    });

    $('#btnBackAllFiles').addEventListener('click', () => {
        $('#fileSearch').value = '';
        loadAllFiles();
    });

    // ── File Batch Operations ────────────────────────────────────────────
    $('#fileSelectAll').addEventListener('change', e => {
        const checked = e.target.checked;
        const cbs = $$('#fileTableBody .file-row-check');
        cbs.forEach(cb => {
            cb.checked = checked;
            const fid = parseInt(cb.dataset.fid);
            if (checked) selectedFileIds.add(fid);
            else selectedFileIds.delete(fid);
        });
        updateFileBatchBar();
    });

    $('#btnBatchDeleteFiles').addEventListener('click', async () => {
        if (!selectedFileIds.size) return;
        if (!confirm(`确定要删除选中的 ${selectedFileIds.size} 个文件吗？此操作不可恢复！`)) return;
        try {
            const d = await api('/admin/api/files/batch_delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: [...selectedFileIds] }),
            });
            toast(d.message);
            selectedFileIds.clear();
            updateFileBatchBar();
            if (viewingUserId) loadUserFiles(viewingUserId, $('#fileSearch').value);
            else loadAllFiles($('#fileSearch').value);
            loadStats();
        } catch (err) { toast(err.message, 'error'); }
    });

    $('#btnBatchDownload').addEventListener('click', () => {
        selectedFileIds.forEach(fid => {
            const a = document.createElement('a');
            a.href = `/api/download/${fid}`;
            a.download = '';
            a.click();
        });
    });

    $('#btnBatchCancel').addEventListener('click', () => {
        selectedFileIds.clear();
        $$('#fileTableBody .file-row-check').forEach(cb => cb.checked = false);
        $('#fileSelectAll').checked = false;
        updateFileBatchBar();
    });

    // ── IP Whitelist Management ─────────────────────────────────────────
    async function loadIPs() {
        const [ipData, curData] = await Promise.all([
            api('/admin/api/allowed_ips'),
            api('/admin/api/current_ip'),
        ]);
        $('#currentIpDisplay').textContent = curData.ip;

        const status = $('#ipStatus');
        if (ipData.restriction_active) {
            status.innerHTML = '<span class="badge badge-admin"><i class="fas fa-lock"></i> IP 限制已开启</span>';
        } else {
            status.innerHTML = '<span class="badge badge-active"><i class="fas fa-unlock"></i> 允许所有 IP</span>';
        }

        const tbody = $('#ipTableBody');
        if (!ipData.ips.length) {
            tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">白名单为空 — 所有 IP 均可访问</td></tr>';
            return;
        }
        tbody.innerHTML = ipData.ips.map(ip => `
            <tr>
                <td><code class="ip-code">${esc(ip.ip)}</code></td>
                <td>${esc(ip.label) || '<span style="color:var(--text-muted)">-</span>'}</td>
                <td>${ip.created_at}</td>
                <td class="action-cell">
                    <button class="btn-action danger" onclick="adminAction('deleteIp',${ip.id})" title="删除">
                        <i class="fas fa-trash"></i>
                    </button>
                </td>
            </tr>`).join('');
    }

    if ($('#btnAddIp')) {
        $('#btnAddIp').addEventListener('click', async () => {
            const ip = $('#newIpAddr').value.trim();
            const label = $('#newIpLabel').value.trim();
            if (!ip) { toast('请输入 IP 地址', 'error'); return; }
            try {
                await api('/admin/api/allowed_ips', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ip, label }),
                });
                toast('IP 已添加到白名单');
                $('#newIpAddr').value = '';
                $('#newIpLabel').value = '';
                loadIPs();
            } catch (err) { toast(err.message, 'error'); }
        });
    }

    if ($('#btnAddCurrentIp')) {
        $('#btnAddCurrentIp').addEventListener('click', async () => {
            const curIp = $('#currentIpDisplay').textContent;
            if (!curIp || curIp === '加载中...') return;
            try {
                await api('/admin/api/allowed_ips', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ip: curIp, label: '当前管理员 IP' }),
                });
                toast('当前 IP 已添加到白名单');
                loadIPs();
            } catch (err) { toast(err.message, 'error'); }
        });
    }

    if ($('#btnClearIps')) {
        $('#btnClearIps').addEventListener('click', async () => {
            if (!confirm('确定要清空白名单吗？清空后所有 IP 都可以访问。')) return;
            try {
                await api('/admin/api/allowed_ips/clear', { method: 'POST' });
                toast('白名单已清空');
                loadIPs();
            } catch (err) { toast(err.message, 'error'); }
        });
    }

    const _origAdminAction = window.adminAction;
    window.adminAction = async function(action, id, extra) {
        if (action === 'deleteIp') {
            if (!confirm('确定要删除此 IP？')) return;
            try {
                await api(`/admin/api/allowed_ips/${id}`, { method: 'DELETE' });
                toast('IP 已删除');
                loadIPs();
            } catch (err) { toast(err.message, 'error'); }
        } else {
            return _origAdminAction(action, id, extra);
        }
    };

    // ── Settings ─────────────────────────────────────────────────────────
    async function loadSettings() {
        try {
            const d = await api('/admin/api/config');
            const input = $('#cfgMaxFileSize');
            input.value = d.max_file_size_mb;
            const hint = $('#cfgCurrentLimit');
            if (d.max_file_size_mb >= 1024) {
                hint.textContent = `当前限制：${(d.max_file_size_mb / 1024).toFixed(1)} GB`;
            } else {
                hint.textContent = `当前限制：${d.max_file_size_mb} MB`;
            }
        } catch (err) { toast(err.message, 'error'); }
    }

    if ($('#btnSaveMaxFileSize')) {
        $('#btnSaveMaxFileSize').addEventListener('click', async () => {
            const val = parseInt($('#cfgMaxFileSize').value);
            if (!val || val < 1) { toast('请输入有效的大小（最小 1 MB）', 'error'); return; }
            try {
                const d = await api('/admin/api/config', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ max_file_size_mb: val }),
                });
                toast(d.message);
                loadSettings();
            } catch (err) { toast(err.message, 'error'); }
        });
    }

    // ── Init ────────────────────────────────────────────────────────────
    loadStats();
})();
