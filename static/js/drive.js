(() => {
    'use strict';

    const $ = sel => document.querySelector(sel);
    const $$ = sel => document.querySelectorAll(sel);

    let currentFolder = '';
    let allFolders = [];
    let selectMode = false;
    let selectedIds = new Set();
    let maxFileSizeMB = 500;
    let contextFileId = null;
    let contextFileUrl = null;
    let contextFileName = null;
    let contextFileCategory = null;
    let renameFileId = null;
    let renameFolderPath = null;
    let moveTargetFolder = '';
    let currentView = 'folder';
    let currentCategory = '';
    let expandedFolders = new Set();
    let currentFileList = [];
    let previewIndex = -1;
    let viewMode = localStorage.getItem('roccloud_view') || 'grid';
    let sortField = localStorage.getItem('roccloud_sort_field') || 'uploaded_at';
    let sortAsc = (localStorage.getItem('roccloud_sort_asc') || 'false') === 'true';

    // ── API ──────────────────────────────────────────────────────────────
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

    const FILE_ICONS = {
        image: 'fas fa-file-image', video: 'fas fa-file-video',
        audio: 'fas fa-file-audio', pdf: 'fas fa-file-pdf',
        text: 'fas fa-file-code', other: 'fas fa-file',
    };
    function getFileIcon(cat) { return FILE_ICONS[cat] || FILE_ICONS.other; }

    // ── Folder Tree ──────────────────────────────────────────────────────
    function buildFolderTree(paths) {
        const root = {};
        for (const p of paths) {
            let node = root;
            for (const part of p.split('/')) {
                if (!node[part]) node[part] = {};
                node = node[part];
            }
        }
        return root;
    }

    function renderFolderTree(tree, parentPath, depth) {
        let html = '';
        for (const name of Object.keys(tree).sort()) {
            const fullPath = parentPath ? parentPath + '/' + name : name;
            const hasChildren = Object.keys(tree[name]).length > 0;
            const isActive = currentFolder === fullPath;
            const isExpanded = expandedFolders.has(fullPath);
            const isAncestor = currentFolder.startsWith(fullPath + '/');
            const open = isExpanded || isAncestor;
            html += `<div class="tree-item">
                <div class="tree-row ${isActive ? 'active' : ''}" data-folder="${esc(fullPath)}" style="padding-left:${depth * 16 + 8}px">
                    <span class="tree-toggle ${hasChildren ? '' : 'no-children'}" data-path="${esc(fullPath)}">
                        <i class="fas fa-chevron-right ${open && hasChildren ? 'expanded' : ''}"></i>
                    </span>
                    <i class="fas fa-folder${open && hasChildren ? '-open' : ''} tree-folder-icon"></i>
                    <span class="tree-name">${esc(name)}</span>
                    <button class="folder-delete" data-path="${esc(fullPath)}" title="删除"><i class="fas fa-times"></i></button>
                </div>`;
            if (hasChildren && open)
                html += `<div class="tree-children">${renderFolderTree(tree[name], fullPath, depth + 1)}</div>`;
            html += '</div>';
        }
        return html;
    }

    function renderSidebarTree() {
        const container = $('#folderTree');
        container.innerHTML = renderFolderTree(buildFolderTree(allFolders), '', 0);
        container.querySelectorAll('.tree-row').forEach(row => {
            row.addEventListener('click', e => {
                if (e.target.closest('.folder-delete') || e.target.closest('.tree-toggle')) return;
                currentFolder = row.dataset.folder;
                currentView = 'folder'; currentCategory = '';
                updateNavHighlight(); loadFiles(); closeSidebar();
            });
        });
        container.querySelectorAll('.tree-toggle:not(.no-children)').forEach(toggle => {
            toggle.addEventListener('click', e => {
                e.stopPropagation();
                const p = toggle.dataset.path;
                expandedFolders.has(p) ? expandedFolders.delete(p) : expandedFolders.add(p);
                renderSidebarTree();
            });
        });
        container.querySelectorAll('.folder-delete').forEach(btn => {
            btn.addEventListener('click', async e => {
                e.stopPropagation();
                const path = btn.dataset.path;
                if (!confirm(`确定要删除文件夹 "${path}" 及其所有文件吗？`)) return;
                try {
                    await api('/api/delete_folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }) });
                    toast('文件夹已删除');
                    expandedFolders.delete(path);
                    if (currentFolder.startsWith(path)) currentFolder = '';
                    loadFiles();
                } catch (err) { toast(err.message, 'error'); }
            });
        });
    }

    function updateNavHighlight() {
        $('#navAll').classList.toggle('active', currentView === 'folder' && !currentFolder);
        $$('.category-item').forEach(item => item.classList.toggle('active', currentView === 'category' && item.dataset.category === currentCategory));
        $('#navMyShares').classList.toggle('active', currentView === 'shares');
        if (currentView !== 'shares') setFileToolbarVisible(true);
    }

    // ── Category ─────────────────────────────────────────────────────────
    async function loadCategoryStats() {
        try {
            const data = await api('/api/file_stats');
            for (const [key, label] of Object.entries({ image: 'Image', video: 'Video', audio: 'Audio', pdf: 'Pdf', text: 'Text', other: 'Other' })) {
                const el = $(`#count${label}`);
                if (el) el.textContent = data.counts[key] || 0;
            }
        } catch {}
    }

    $$('.category-item').forEach(item => {
        item.addEventListener('click', e => {
            e.preventDefault();
            currentView = 'category'; currentCategory = item.dataset.category; currentFolder = '';
            updateNavHighlight(); loadFilesByCategory(currentCategory); closeSidebar();
        });
    });

    $('#navAll').addEventListener('click', e => {
        e.preventDefault();
        currentView = 'folder'; currentCategory = ''; currentFolder = '';
        updateNavHighlight(); loadFiles(); closeSidebar();
    });

    async function loadFilesByCategory(category) {
        const data = await api(`/api/files_by_type?category=${encodeURIComponent(category)}`);
        const LABELS = { image: '图片', video: '视频', audio: '音频', pdf: 'PDF 文档', text: '文本/代码', other: '其他' };
        renderBreadcrumbCustom(LABELS[category] || category);
        renderFolders([]);
        renderFiles(data.files);
    }

    function renderBreadcrumbCustom(label) {
        const bc = $('#breadcrumb');
        bc.innerHTML = `<a href="#" data-reset>全部文件</a> <i class="fas fa-chevron-right"></i> <span class="breadcrumb-current">${esc(label)}</span>`;
        bc.querySelector('[data-reset]').addEventListener('click', e => {
            e.preventDefault(); currentView = 'folder'; currentCategory = ''; currentFolder = '';
            updateNavHighlight(); loadFiles();
        });
    }

    // ── Load Files ───────────────────────────────────────────────────────
    async function loadFiles() {
        const params = currentFolder ? `?folder=${encodeURIComponent(currentFolder)}` : '';
        const data = await api(`/api/files${params}`);
        allFolders = data.all_folders || [];
        renderBreadcrumb();
        renderFolders(data.folders);
        renderFiles(data.files);
        renderSidebarTree();
        loadCategoryStats();
    }

    function renderBreadcrumb() {
        const bc = $('#breadcrumb');
        const parts = currentFolder ? currentFolder.split('/') : [];
        let html = '<a href="#" data-folder="">全部文件</a>';
        let path = '';
        for (const p of parts) {
            path += (path ? '/' : '') + p;
            html += ` <i class="fas fa-chevron-right"></i> <a href="#" data-folder="${esc(path)}">${esc(p)}</a>`;
        }
        bc.innerHTML = html;
        bc.querySelectorAll('a').forEach(a => {
            a.addEventListener('click', e => {
                e.preventDefault(); currentFolder = a.dataset.folder;
                currentView = 'folder'; currentCategory = '';
                updateNavHighlight(); loadFiles();
            });
        });
    }

    // ── View Mode Toggle ──────────────────────────────────────────────────
    function applyViewMode() {
        const grid = $('#fileGrid');
        grid.classList.toggle('view-list', viewMode === 'list');
        grid.classList.toggle('view-grid', viewMode === 'grid');
        $$('.view-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === viewMode));
    }

    $$('.view-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            viewMode = btn.dataset.mode;
            localStorage.setItem('roccloud_view', viewMode);
            reloadCurrentView();
        });
    });

    // ── Sort ─────────────────────────────────────────────────────────────
    function applySortUI() {
        $('#sortField').value = sortField;
        const icon = $('#sortDirBtn').querySelector('i');
        icon.className = sortAsc ? 'fas fa-sort-amount-up' : 'fas fa-sort-amount-down';
    }

    function sortItems(items) {
        return [...items].sort((a, b) => {
            let cmp = 0;
            if (sortField === 'name') {
                cmp = a.name.localeCompare(b.name, 'zh');
            } else if (sortField === 'size') {
                cmp = (a.size || 0) - (b.size || 0);
            } else if (sortField === 'uploaded_at') {
                cmp = (a.uploaded_at || '').localeCompare(b.uploaded_at || '');
            } else if (sortField === 'category') {
                cmp = (a.category || '').localeCompare(b.category || '');
            }
            return sortAsc ? cmp : -cmp;
        });
    }

    function sortFolders(folders) {
        return [...folders].sort((a, b) => {
            const cmp = a.name.localeCompare(b.name, 'zh');
            return sortAsc ? cmp : -cmp;
        });
    }

    $('#sortField').addEventListener('change', () => {
        sortField = $('#sortField').value;
        localStorage.setItem('roccloud_sort_field', sortField);
        reloadCurrentView();
    });

    $('#sortDirBtn').addEventListener('click', () => {
        sortAsc = !sortAsc;
        localStorage.setItem('roccloud_sort_asc', String(sortAsc));
        applySortUI();
        reloadCurrentView();
    });

    applySortUI();

    function renderFolders(folders) {
        folders = sortFolders(folders);
        const grid = $('#fileGrid');
        if (viewMode === 'list') {
            grid.dataset.folders = folders.map(f => `
                <div class="file-card folder-card list-row" data-folder="${esc(f.path)}">
                    <div class="list-icon folder-thumb"><i class="fas fa-folder"></i></div>
                    <div class="list-name" title="${esc(f.name)}">${esc(f.name)}</div>
                    <div class="list-size">—</div>
                    <div class="list-date">—</div>
                </div>`).join('');
        } else {
            grid.dataset.folders = folders.map(f => `
                <div class="file-card folder-card" data-folder="${esc(f.path)}">
                    <div class="file-thumb folder-thumb"><i class="fas fa-folder"></i></div>
                    <div class="file-info"><span class="file-name" title="${esc(f.name)}">${esc(f.name)}</span></div>
                </div>`).join('');
        }
        renderGrid();
    }

    function renderFiles(files) {
        files = sortItems(files);
        currentFileList = files;
        const grid = $('#fileGrid');
        const empty = $('#emptyState');
        const isList = viewMode === 'list';
        const isSearch = currentView === 'search';
        if (isList) {
            grid.dataset.files = files.map(f => `
                <div class="file-card list-row ${selectMode ? 'selectable' : ''} ${selectedIds.has(f.id) ? 'selected' : ''}"
                     data-id="${f.id}" data-url="${f.url}" data-name="${esc(f.name)}" data-category="${f.category}">
                    ${selectMode ? `<div class="list-checkbox"><i class="fas fa-${selectedIds.has(f.id) ? 'check-square' : 'square'}"></i></div>` : ''}
                    <div class="list-icon"><i class="${getFileIcon(f.category)}"></i></div>
                    <div class="list-name" title="${esc(f.name)}">${esc(f.name)}${isSearch && f.folder ? `<span class="list-folder">/${esc(f.folder)}</span>` : ''}</div>
                    <div class="list-size">${f.human_size}</div>
                    <div class="list-date">${f.uploaded_at}</div>
                </div>`).join('');
        } else {
            grid.dataset.files = files.map(f => `
                <div class="file-card ${selectMode ? 'selectable' : ''} ${selectedIds.has(f.id) ? 'selected' : ''}"
                     data-id="${f.id}" data-url="${f.url}" data-name="${esc(f.name)}" data-category="${f.category}">
                    ${selectMode ? `<div class="file-checkbox"><i class="fas fa-${selectedIds.has(f.id) ? 'check-square' : 'square'}"></i></div>` : ''}
                    <div class="file-thumb ${f.category === 'image' ? 'thumb-image' : ''}">
                        ${f.category === 'image' ? `<img src="${f.url}" alt="${esc(f.name)}" loading="lazy">` : `<i class="${getFileIcon(f.category)}"></i>`}
                    </div>
                    <div class="file-info">
                        <span class="file-name" title="${esc(f.name)}">${esc(f.name)}</span>
                        <span class="file-meta">${isSearch && f.folder ? `<i class="fas fa-folder-open"></i> /${esc(f.folder)} · ` : ''}${f.human_size} · ${f.uploaded_at}</span>
                    </div>
                </div>`).join('');
        }
        grid.dataset.fileData = JSON.stringify(files);
        renderGrid();
        const fc = grid.querySelectorAll('.folder-card');
        const fCards = grid.querySelectorAll('.file-card:not(.folder-card)');
        if (fCards.length === 0 && fc.length === 0) {
            empty.innerHTML = '<i class="fas fa-cloud-upload-alt"></i><p>拖动文件到此处或点击上传文件</p>';
            empty.style.display = ''; grid.style.display = 'none';
        } else { empty.style.display = 'none'; grid.style.display = ''; }
    }

    function renderGrid() {
        const grid = $('#fileGrid');
        applyViewMode();
        const sortIcon = field => sortField === field ? (sortAsc ? ' <i class="fas fa-caret-up"></i>' : ' <i class="fas fa-caret-down"></i>') : '';
        const header = viewMode === 'list'
            ? `<div class="list-header"><div class="list-icon"></div><div class="list-name sort-col${sortField==='name'?' active':''}" data-sort="name">名称${sortIcon('name')}</div><div class="list-size sort-col${sortField==='size'?' active':''}" data-sort="size">大小${sortIcon('size')}</div><div class="list-date sort-col${sortField==='uploaded_at'?' active':''}" data-sort="uploaded_at">时间${sortIcon('uploaded_at')}</div></div>`
            : '';
        grid.innerHTML = header + (grid.dataset.folders || '') + (grid.dataset.files || '');
        grid.querySelectorAll('.sort-col').forEach(col => {
            col.addEventListener('click', () => {
                const field = col.dataset.sort;
                if (sortField === field) { sortAsc = !sortAsc; }
                else { sortField = field; sortAsc = true; }
                localStorage.setItem('roccloud_sort_field', sortField);
                localStorage.setItem('roccloud_sort_asc', String(sortAsc));
                applySortUI();
                reloadCurrentView();
            });
        });
        grid.querySelectorAll('.folder-card').forEach(card => {
            card.addEventListener('click', () => {
                currentFolder = card.dataset.folder; currentView = 'folder'; currentCategory = '';
                updateNavHighlight(); loadFiles();
            });
            card.addEventListener('contextmenu', e => {
                e.preventDefault();
                shareCtxFolderPath = card.dataset.folder;
                const menu = $('#folderContextMenu');
                menu.style.display = 'block';
                menu.style.left = Math.min(e.clientX, window.innerWidth - 200) + 'px';
                menu.style.top = Math.min(e.clientY, window.innerHeight - 200) + 'px';
            });
        });
        grid.querySelectorAll('.file-card:not(.folder-card)').forEach(card => {
            if (selectMode) {
                card.addEventListener('click', () => toggleSelect(card));
            } else {
                card.addEventListener('click', () => {
                    const id = parseInt(card.dataset.id);
                    const idx = currentFileList.findIndex(f => f.id === id);
                    if (idx >= 0) openPreview(idx);
                });
                card.addEventListener('contextmenu', e => { e.preventDefault(); showContextMenu(e, card); });
            }
        });
    }

    // ══════════════════════════════════════════════════════════════════════
    //  PREVIEW
    // ══════════════════════════════════════════════════════════════════════

    function openPreview(idx) {
        if (idx < 0 || idx >= currentFileList.length) return;
        previewIndex = idx;
        const f = currentFileList[idx];
        const overlay = $('#previewOverlay');
        const body = $('#previewBody');
        const title = $('#previewTitle');
        const dl = $('#previewDownload');

        title.textContent = f.name;
        dl.href = `/api/download/${f.id}`;
        body.innerHTML = '';
        overlay.style.display = 'flex';
        document.body.style.overflow = 'hidden';

        $('#previewPrev').style.visibility = idx > 0 ? '' : 'hidden';
        $('#previewNext').style.visibility = idx < currentFileList.length - 1 ? '' : 'hidden';

        const cat = f.category;
        if (cat === 'image') {
            body.innerHTML = `<img src="${f.url}" alt="${esc(f.name)}" class="preview-image">`;
        } else if (cat === 'video') {
            body.innerHTML = `<video src="${f.url}" controls autoplay class="preview-video"></video>`;
        } else if (cat === 'audio') {
            body.innerHTML = `
                <div class="preview-audio-wrap">
                    <i class="fas fa-music preview-audio-icon"></i>
                    <div class="preview-audio-name">${esc(f.name)}</div>
                    <audio src="${f.url}" controls autoplay class="preview-audio"></audio>
                </div>`;
        } else if (cat === 'pdf') {
            body.innerHTML = `<iframe src="${f.url}" class="preview-pdf"></iframe>`;
        } else if (cat === 'text') {
            body.innerHTML = '<div class="preview-loading"><i class="fas fa-spinner fa-spin"></i> 加载中...</div>';
            api(`/api/preview_text/${f.id}`).then(data => {
                body.innerHTML = `<pre class="preview-code">${esc(data.content)}</pre>`;
            }).catch(() => {
                body.innerHTML = `<div class="preview-unsupported"><i class="fas fa-file-code"></i><p>无法预览此文件</p>
                    <a href="/api/download/${f.id}" class="btn btn-primary"><i class="fas fa-download"></i> 下载文件</a></div>`;
            });
        } else {
            body.innerHTML = `
                <div class="preview-unsupported">
                    <i class="${getFileIcon(cat)} preview-unsupported-icon"></i>
                    <p class="preview-unsupported-name">${esc(f.name)}</p>
                    <p class="preview-unsupported-meta">${f.human_size}</p>
                    <a href="/api/download/${f.id}" class="btn btn-primary"><i class="fas fa-download"></i> 下载文件</a>
                </div>`;
        }
    }

    function closePreview() {
        $('#previewOverlay').style.display = 'none';
        document.body.style.overflow = '';
        const vid = $('#previewBody video');
        if (vid) vid.pause();
        const aud = $('#previewBody audio');
        if (aud) aud.pause();
    }

    $('#previewClose').addEventListener('click', closePreview);
    $('#previewOverlay').addEventListener('click', e => {
        if (e.target === $('#previewOverlay') || e.target === $('#previewBody')) closePreview();
    });
    $('#previewPrev').addEventListener('click', () => openPreview(previewIndex - 1));
    $('#previewNext').addEventListener('click', () => openPreview(previewIndex + 1));

    document.addEventListener('keydown', e => {
        if ($('#previewOverlay').style.display === 'none') return;
        if (e.key === 'Escape') closePreview();
        if (e.key === 'ArrowLeft') openPreview(previewIndex - 1);
        if (e.key === 'ArrowRight') openPreview(previewIndex + 1);
    });

    // ══════════════════════════════════════════════════════════════════════
    //  DRAG SELECT (rubber band)
    // ══════════════════════════════════════════════════════════════════════

    const fileArea = $('#fileArea');
    const selectBox = $('#selectBox');
    let dragSelect = { active: false, startX: 0, startY: 0 };

    fileArea.addEventListener('mousedown', e => {
        if (currentView === 'shares') return;
        if (e.button !== 0) return;
        if (e.target.closest('.file-card') || e.target.closest('.batch-toolbar') || e.target.closest('.select-box')) return;

        const rect = fileArea.getBoundingClientRect();
        dragSelect.active = true;
        dragSelect.startX = e.clientX - rect.left + fileArea.scrollLeft;
        dragSelect.startY = e.clientY - rect.top + fileArea.scrollTop;
        selectBox.style.display = 'none';
        e.preventDefault();
    });

    document.addEventListener('mousemove', e => {
        if (!dragSelect.active) return;
        const rect = fileArea.getBoundingClientRect();
        const curX = e.clientX - rect.left + fileArea.scrollLeft;
        const curY = e.clientY - rect.top + fileArea.scrollTop;

        const x1 = Math.min(dragSelect.startX, curX);
        const y1 = Math.min(dragSelect.startY, curY);
        const x2 = Math.max(dragSelect.startX, curX);
        const y2 = Math.max(dragSelect.startY, curY);
        const w = x2 - x1;
        const h = y2 - y1;

        if (w > 5 || h > 5) {
            selectBox.style.display = 'block';
            selectBox.style.left = x1 + 'px';
            selectBox.style.top = y1 + 'px';
            selectBox.style.width = w + 'px';
            selectBox.style.height = h + 'px';

            if (!selectMode) {
                selectMode = true;
                selectedIds.clear();
                $('#btnSelectMode').classList.add('active');
                $('#batchToolbar').style.display = '';
                updateBatchCount();
                $$('.file-card:not(.folder-card)').forEach(card => {
                    card.classList.add('selectable');
                    const cb = document.createElement('div');
                    cb.className = 'file-checkbox';
                    cb.innerHTML = '<i class="fas fa-square"></i>';
                    card.prepend(cb);
                    card.replaceWith(card.cloneNode(true));
                });
                $$('.file-card:not(.folder-card)').forEach(card => {
                    card.addEventListener('click', () => toggleSelect(card));
                });
            }

            highlightCardsInBox(x1, y1, x2, y2);
        }
    });

    document.addEventListener('mouseup', () => {
        if (!dragSelect.active) return;
        dragSelect.active = false;
        selectBox.style.display = 'none';
    });

    function highlightCardsInBox(bx1, by1, bx2, by2) {
        const areaRect = fileArea.getBoundingClientRect();
        selectedIds.clear();
        $$('.file-card:not(.folder-card)').forEach(card => {
            const cr = card.getBoundingClientRect();
            const cx1 = cr.left - areaRect.left + fileArea.scrollLeft;
            const cy1 = cr.top - areaRect.top + fileArea.scrollTop;
            const cx2 = cx1 + cr.width;
            const cy2 = cy1 + cr.height;
            const intersect = !(cx2 < bx1 || cx1 > bx2 || cy2 < by1 || cy1 > by2);
            const id = parseInt(card.dataset.id);
            const cb = card.querySelector('.file-checkbox i') || card.querySelector('.list-checkbox i');
            if (intersect) {
                selectedIds.add(id);
                card.classList.add('selected');
                if (cb) cb.className = 'fas fa-check-square';
            } else {
                card.classList.remove('selected');
                if (cb) cb.className = 'fas fa-square';
            }
        });
        updateBatchCount();
    }

    // ── Selection Mode ───────────────────────────────────────────────────
    function enterSelectMode() {
        selectMode = true; selectedIds.clear();
        $('#btnSelectMode').classList.add('active');
        $('#batchToolbar').style.display = '';
        updateBatchCount(); reloadCurrentView();
    }

    function exitSelectMode() {
        selectMode = false; selectedIds.clear();
        $('#btnSelectMode').classList.remove('active');
        $('#batchToolbar').style.display = 'none';
        reloadCurrentView();
    }

    function reloadCurrentView() {
        if (currentView === 'shares') { loadMyShares(); return; }
        if (currentView === 'search') doSearch(searchInput.value.trim());
        else if (currentView === 'category') loadFilesByCategory(currentCategory);
        else loadFiles();
    }

    function toggleSelect(card) {
        const id = parseInt(card.dataset.id);
        const cb = card.querySelector('.file-checkbox i') || card.querySelector('.list-checkbox i');
        if (selectedIds.has(id)) {
            selectedIds.delete(id); card.classList.remove('selected');
            if (cb) cb.className = 'fas fa-square';
        } else {
            selectedIds.add(id); card.classList.add('selected');
            if (cb) cb.className = 'fas fa-check-square';
        }
        updateBatchCount();
    }

    function updateBatchCount() { $('#batchCount').textContent = `已选 ${selectedIds.size} 个文件`; }

    $('#btnSelectMode').addEventListener('click', () => { selectMode ? exitSelectMode() : enterSelectMode(); });
    $('#btnCancelSelect').addEventListener('click', exitSelectMode);

    $('#btnSelectAll').addEventListener('click', () => {
        const cards = $$('.file-card:not(.folder-card)');
        const allSel = selectedIds.size === cards.length && cards.length > 0;
        if (allSel) {
            selectedIds.clear();
            cards.forEach(c => { c.classList.remove('selected'); const cb = c.querySelector('.file-checkbox i'); if (cb) cb.className = 'fas fa-square'; });
        } else {
            cards.forEach(c => { selectedIds.add(parseInt(c.dataset.id)); c.classList.add('selected'); const cb = c.querySelector('.file-checkbox i'); if (cb) cb.className = 'fas fa-check-square'; });
        }
        updateBatchCount();
    });

    // ── Batch Operations ─────────────────────────────────────────────────
    $('#btnBatchDelete').addEventListener('click', async () => {
        if (!selectedIds.size) { toast('请先选择文件', 'error'); return; }
        if (!confirm(`确定要删除选中的 ${selectedIds.size} 个文件吗？`)) return;
        try { await api('/api/batch_delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [...selectedIds] }) });
            toast(`已删除 ${selectedIds.size} 个文件`); exitSelectMode(); } catch (err) { toast(err.message, 'error'); }
    });

    $('#btnBatchMove').addEventListener('click', () => {
        if (!selectedIds.size) { toast('请先选择文件', 'error'); return; }
        openMoveModal();
    });

    function openMoveModal() {
        const list = $('#moveFolderList');
        list.innerHTML = ['<div class="move-folder-option" data-path=""><i class="fas fa-home"></i> 根目录</div>',
            ...allFolders.map(f => `<div class="move-folder-option" data-path="${esc(f)}"><i class="fas fa-folder"></i> ${esc(f)}</div>`)].join('');
        moveTargetFolder = ''; $('#moveFolderInput').value = '';
        list.querySelectorAll('.move-folder-option').forEach(opt => {
            opt.addEventListener('click', () => {
                list.querySelectorAll('.move-folder-option').forEach(o => o.classList.remove('active'));
                opt.classList.add('active'); moveTargetFolder = opt.dataset.path; $('#moveFolderInput').value = moveTargetFolder;
            });
        });
        $('#moveModal').classList.add('active');
    }

    $('#moveConfirm').addEventListener('click', async () => {
        try { await api('/api/batch_move', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [...selectedIds], folder: $('#moveFolderInput').value.trim() }) });
            toast('文件已移动'); closeModal('moveModal'); exitSelectMode(); } catch (err) { toast(err.message, 'error'); }
    });

    // ── Context Menu ─────────────────────────────────────────────────────
    let contextFileFolder = '';
    let shareCtxFolderPath = '';

    function showContextMenu(e, card) {
        contextFileId = parseInt(card.dataset.id);
        contextFileUrl = card.dataset.url;
        contextFileName = card.dataset.name;
        contextFileCategory = card.dataset.category;
        const f = currentFileList.find(f => f.id === contextFileId);
        contextFileFolder = f ? (f.folder || '') : '';
        $('#ctxLocate').style.display = currentView === 'search' ? '' : 'none';
        const menu = $('#contextMenu');
        menu.style.display = 'block';
        menu.style.left = Math.min(e.clientX, window.innerWidth - 200) + 'px';
        menu.style.top = Math.min(e.clientY, window.innerHeight - 200) + 'px';
    }

    document.addEventListener('click', () => {
        $('#contextMenu').style.display = 'none';
        if ($('#folderContextMenu')) $('#folderContextMenu').style.display = 'none';
        if ($('#shareLocateMenu')) $('#shareLocateMenu').style.display = 'none';
    });

    $('#shareLocateBtn').addEventListener('click', () => {
        const menu = $('#shareLocateMenu');
        const folder = menu.dataset.folder || '';
        if (menu.dataset.deleted === '1') {
            toast(`原始路径：${menu.dataset.fullPath || '/'}（已删除）`, 'warning');
            return;
        }
        currentView = 'folder';
        currentCategory = '';
        currentFolder = folder;
        if (folder) {
            const parts = folder.split('/');
            for (let i = 1; i <= parts.length; i++) expandedFolders.add(parts.slice(0, i).join('/'));
        }
        updateNavHighlight();
        loadFiles();
    });

    $$('.context-item').forEach(item => {
        item.addEventListener('click', async () => {
            const action = item.dataset.action;
            if (action === 'preview') {
                const idx = currentFileList.findIndex(f => f.id === contextFileId);
                if (idx >= 0) openPreview(idx);
            } else if (action === 'download') {
                const a = document.createElement('a'); a.href = `/api/download/${contextFileId}`; a.download = ''; a.click();
            } else if (action === 'locate') {
                searchInput.value = '';
                searchClear.style.display = 'none';
                currentView = 'folder';
                currentCategory = '';
                currentFolder = contextFileFolder.replace(/^\//, '');
                const parts = currentFolder.split('/');
                for (let i = 1; i <= parts.length; i++) expandedFolders.add(parts.slice(0, i).join('/'));
                updateNavHighlight();
                loadFiles();
            } else if (action === 'rename') {
                renameFileId = contextFileId;
                renameFolderPath = null;
                const input = $('#renameInput'); input.value = contextFileName;
                $('#renameModal').classList.add('active');
                setTimeout(() => { input.focus(); const d = contextFileName.lastIndexOf('.'); input.setSelectionRange(0, d > 0 ? d : contextFileName.length); }, 100);
            } else if (action === 'move') {
                selectedIds.clear(); selectedIds.add(contextFileId); openMoveModal();
            } else if (action === 'share') {
                openShareModal('file', contextFileId, contextFileName);
            } else if (action === 'shareFolder') {
                openShareModal('folder', null, shareCtxFolderPath);
            } else if (action === 'renameFolder') {
                const oldName = shareCtxFolderPath.includes('/') ? shareCtxFolderPath.split('/').pop() : shareCtxFolderPath;
                renameFolderPath = shareCtxFolderPath;
                const input = $('#renameInput');
                input.value = oldName;
                $('#renameModal').classList.add('active');
                setTimeout(() => { input.focus(); input.setSelectionRange(0, oldName.length); }, 100);
            } else if (action === 'deleteFolder') {
                if (!confirm(`确定要删除文件夹 "${shareCtxFolderPath}" 及其所有内容吗？`)) return;
                try {
                    await api('/api/delete_folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: shareCtxFolderPath }) });
                    toast('文件夹已删除');
                    expandedFolders.delete(shareCtxFolderPath);
                    if (currentFolder.startsWith(shareCtxFolderPath)) currentFolder = '';
                    reloadCurrentView();
                } catch (err) { toast(err.message, 'error'); }
            } else if (action === 'delete') {
                if (!confirm('确定要删除此文件吗？')) return;
                try { await api(`/api/delete_file/${contextFileId}`, { method: 'DELETE' }); toast('文件已删除'); reloadCurrentView(); } catch (err) { toast(err.message, 'error'); }
            }
        });
    });

    // ── Share ────────────────────────────────────────────────────────────
    let shareType = '';
    let shareFileId = null;

    let shareTargetName = '';

    function openShareModal(type, fileId, name) {
        shareType = type;
        shareFileId = fileId;
        shareTargetName = type === 'file' ? name : `/${name || '根目录'}`;
        $('#shareTarget').innerHTML = type === 'file'
            ? `<i class="fas fa-file"></i> ${name}`
            : `<i class="fas fa-folder"></i> /${name || '根目录'}`;
        $('#shareExpireVal').value = 60;
        $('#shareExpireUnit').value = '1';
        $('#shareResult').style.display = 'none';
        $('#shareModal').classList.add('active');
    }

    function closeShareModal() { $('#shareModal').classList.remove('active'); }
    $('#shareClose').addEventListener('click', closeShareModal);
    $('#shareOverlay').addEventListener('click', closeShareModal);

    $('#shareConfirm').addEventListener('click', async () => {
        const mins = parseInt($('#shareExpireVal').value) * parseInt($('#shareExpireUnit').value);
        if (!mins || mins < 1) { toast('请输入有效时间', 'error'); return; }
        const body = { expire_minutes: mins };
        if (shareType === 'file') body.file_id = shareFileId;
        else body.folder_path = shareCtxFolderPath || '';
        try {
            const d = await api('/api/share/create', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const url = location.origin + d.url;
            const username = document.querySelector('.user-name')?.textContent?.trim() || '';
            const copyText = `${username} 给您分享了文件，链接：${url}，口令：${d.passcode}，有效期至：${d.expires_at}`;
            $('#shareLinkInput').value = copyText;
            $('#shareExpireInfo').textContent = `有效期至 ${d.expires_at}`;
            $('#shareResult').style.display = '';
        } catch (err) { toast(err.message, 'error'); }
    });

    $('#shareCopyBtn').addEventListener('click', () => {
        const text = $('#shareLinkInput').value;
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        toast('已复制分享信息');
    });

    // ── My Shares ────────────────────────────────────────────────────────
    function setFileToolbarVisible(visible) {
        const d = visible ? '' : 'none';
        $('#sortControl').style.display = d;
        $('#viewToggle').style.display = d;
        $('#btnSelectMode').style.display = d;
        if (!visible && selectMode) exitSelectMode();
    }

    $('#navMyShares').addEventListener('click', e => {
        e.preventDefault();
        currentView = 'shares';
        currentCategory = '';
        setFileToolbarVisible(false);
        updateNavHighlight();
        loadMyShares();
        closeSidebar();
    });

    async function loadMyShares() {
        try {
            const d = await api('/api/share/list');
            renderBreadcrumbCustom('我的分享');
            const grid = $('#fileGrid');
            const empty = $('#emptyState');
            if (!d.shares.length) {
                grid.style.display = 'none';
                empty.style.display = '';
                empty.innerHTML = '<i class="fas fa-share-alt"></i><p>暂无分享</p>';
                return;
            }
            empty.style.display = 'none';
            grid.style.display = '';
            const username = document.querySelector('.user-name')?.textContent?.trim() || '';
            const sharesMap = {};
            d.shares.forEach(s => { sharesMap[s.id] = s; });
            grid.innerHTML = `<div class="shares-table">
                <div class="shares-header">
                    <span class="sh-name">分享内容</span>
                    <span class="sh-link">链接</span>
                    <span class="sh-passcode">口令</span>
                    <span class="sh-expire">有效期至</span>
                    <span class="sh-status">状态</span>
                    <span class="sh-actions">操作</span>
                </div>
                ${d.shares.map(s => `
                <div class="shares-row${s.is_expired || s.deleted ? ' expired' : ''}" data-locate-folder="${esc(s.locate_folder)}" data-full-path="${esc(s.full_path)}">
                    <span class="sh-name"><i class="fas fa-${s.is_folder ? 'folder' : 'file'}"></i> ${esc(s.name)}</span>
                    <span class="sh-link"><a href="${s.url}" target="_blank">${s.code}</a></span>
                    <span class="sh-passcode"><code>${esc(s.passcode)}</code></span>
                    <span class="sh-expire">${s.expires_at}</span>
                    <span class="sh-status">${s.deleted ? '<span class="badge-not-exist">不存在</span>' : s.is_expired ? '<span class="badge-expired">已过期</span>' : '<span class="badge-active-share">有效</span>'}</span>
                    <span class="sh-actions">
                        <button class="btn-action" data-locate-share="${esc(s.locate_folder)}" data-deleted="${s.deleted ? '1' : ''}" data-full-path="${esc(s.full_path)}" title="定位到所在目录"><i class="fas fa-crosshairs"></i></button>
                        <button class="btn-action" data-copy-share="${s.id}" title="复制分享信息"><i class="fas fa-copy"></i></button>
                        <button class="btn-action" data-renew-share="${s.id}" title="重设有效期"><i class="fas fa-clock"></i></button>
                        <button class="btn-action danger" data-del-share="${s.id}" title="删除分享"><i class="fas fa-trash"></i></button>
                    </span>
                </div>`).join('')}
            </div>`;
            function navigateToFolder(folder) {
                currentView = 'folder';
                currentCategory = '';
                currentFolder = folder;
                if (folder) {
                    const parts = folder.split('/');
                    for (let i = 1; i <= parts.length; i++) expandedFolders.add(parts.slice(0, i).join('/'));
                }
                updateNavHighlight();
                loadFiles();
            }
            grid.querySelectorAll('[data-locate-share]').forEach(btn => {
                btn.addEventListener('click', () => {
                    if (btn.dataset.deleted === '1') {
                        toast(`原始路径：${btn.dataset.fullPath}（已删除）`, 'warning');
                        return;
                    }
                    navigateToFolder(btn.dataset.locateShare);
                });
            });
            grid.querySelectorAll('.shares-row').forEach(row => {
                row.addEventListener('contextmenu', e => {
                    e.preventDefault();
                    const menu = $('#shareLocateMenu');
                    menu.dataset.folder = row.dataset.locateFolder;
                    menu.dataset.fullPath = row.dataset.fullPath;
                    menu.dataset.deleted = row.classList.contains('deleted') ? '1' : '';
                    menu.style.display = 'block';
                    menu.style.left = Math.min(e.clientX, window.innerWidth - 200) + 'px';
                    menu.style.top = Math.min(e.clientY, window.innerHeight - 200) + 'px';
                });
            });
            grid.querySelectorAll('[data-copy-share]').forEach(btn => {
                btn.addEventListener('click', () => {
                    const s = sharesMap[btn.dataset.copyShare];
                    if (!s) return;
                    const url = location.origin + s.url;
                    const text = `${username} 给您分享了文件，链接：${url}，口令：${s.passcode}，有效期至：${s.expires_at}`;
                    const ta = document.createElement('textarea');
                    ta.value = text;
                    ta.style.cssText = 'position:fixed;opacity:0';
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand('copy');
                    document.body.removeChild(ta);
                    toast('已复制分享信息');
                });
            });
            grid.querySelectorAll('[data-renew-share]').forEach(btn => {
                btn.addEventListener('click', () => {
                    renewShareId = parseInt(btn.dataset.renewShare);
                    $('#renewExpireVal').value = 60;
                    $('#renewExpireUnit').value = '1';
                    $('#renewModal').classList.add('active');
                });
            });
            grid.querySelectorAll('[data-del-share]').forEach(btn => {
                btn.addEventListener('click', async () => {
                    if (!confirm('确定取消此分享？')) return;
                    try {
                        await api(`/api/share/${btn.dataset.delShare}`, { method: 'DELETE' });
                        toast('分享已取消');
                        loadMyShares();
                    } catch (err) { toast(err.message, 'error'); }
                });
            });
        } catch (err) { toast(err.message, 'error'); }
    }

    // ── Renew Share ──────────────────────────────────────────────────────
    let renewShareId = null;

    $('#renewClose').addEventListener('click', () => closeModal('renewModal'));
    $('#renewOverlay').addEventListener('click', () => closeModal('renewModal'));
    $('#renewConfirm').addEventListener('click', async () => {
        const val = parseInt($('#renewExpireVal').value);
        const unit = parseInt($('#renewExpireUnit').value);
        const mins = val * unit;
        if (isNaN(mins) || mins < 0) { toast('请输入有效时间', 'error'); return; }
        try {
            const d = await api(`/api/share/${renewShareId}/renew`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ expire_minutes: mins }),
            });
            toast(d.paused ? '分享已暂停，可随时重新设置有效期恢复' : `有效期已更新至 ${d.expires_at}`);
            closeModal('renewModal');
            loadMyShares();
        } catch (err) { toast(err.message, 'error'); }
    });

    // ── Rename ───────────────────────────────────────────────────────────
    $('#renameConfirm').addEventListener('click', doRename);
    $('#renameInput').addEventListener('keydown', e => { if (e.key === 'Enter') doRename(); if (e.key === 'Escape') closeModal('renameModal'); });

    async function doRename() {
        const name = $('#renameInput').value.trim();
        if (!name) { toast('名称不能为空', 'error'); return; }
        try {
            if (renameFolderPath) {
                await api('/api/rename_folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: renameFolderPath, name }) });
                if (currentFolder === renameFolderPath) {
                    const parent = renameFolderPath.rsplit ? '' : (renameFolderPath.includes('/') ? renameFolderPath.substring(0, renameFolderPath.lastIndexOf('/')) : '');
                    currentFolder = parent ? `${parent}/${name}` : name;
                }
                expandedFolders.delete(renameFolderPath);
                renameFolderPath = null;
            } else {
                await api(`/api/rename_file/${renameFileId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
            }
            toast('重命名成功'); closeModal('renameModal'); reloadCurrentView();
        } catch (err) { toast(err.message, 'error'); }
    }

    // ── Upload ───────────────────────────────────────────────────────────
    function checkFileSizes(files) {
        const maxBytes = maxFileSizeMB * 1024 * 1024;
        const rejected = [];
        for (const f of files) {
            if (f.size > maxBytes) rejected.push(f.name);
        }
        if (rejected.length) {
            const limit = maxFileSizeMB >= 1024
                ? `${(maxFileSizeMB / 1024).toFixed(1)} GB`
                : `${maxFileSizeMB} MB`;
            toast(`${rejected.length} 个文件超过 ${limit} 限制：${rejected.slice(0, 3).join(', ')}${rejected.length > 3 ? '...' : ''}`, 'error');
        }
        return Array.from(files).filter(f => f.size <= maxBytes);
    }

    function humanSize(bytes) {
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
        return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    }

    const uploadOverlay = $('#uploadOverlay');
    const uploadProgressBar = $('#uploadProgressBar');
    const uploadPercent = $('#uploadPercent');
    const uploadSpeed = $('#uploadSpeed');
    const uploadLoaded = $('#uploadLoaded');
    const uploadFileName = $('#uploadFileName');
    const uploadTitle = $('#uploadTitle');

    function uploadWithProgress(form, fileNames) {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            let startTime = Date.now();
            let lastLoaded = 0;
            let lastTime = startTime;

            uploadFileName.textContent = fileNames.length === 1
                ? fileNames[0]
                : `${fileNames.length} 个文件`;
            uploadTitle.textContent = '上传中...';
            uploadProgressBar.style.width = '0%';
            uploadPercent.textContent = '0%';
            uploadSpeed.textContent = '';
            uploadLoaded.textContent = '';
            uploadOverlay.classList.add('active');

            xhr.upload.addEventListener('progress', e => {
                if (!e.lengthComputable) return;
                const pct = Math.round((e.loaded / e.total) * 100);
                uploadProgressBar.style.width = pct + '%';
                uploadPercent.textContent = pct + '%';

                const now = Date.now();
                const elapsed = (now - lastTime) / 1000;
                if (elapsed >= 0.3) {
                    const bytesPerSec = (e.loaded - lastLoaded) / elapsed;
                    uploadSpeed.textContent = humanSize(bytesPerSec) + '/s';
                    lastLoaded = e.loaded;
                    lastTime = now;
                }
                uploadLoaded.textContent = humanSize(e.loaded) + ' / ' + humanSize(e.total);
            });

            xhr.addEventListener('load', () => {
                uploadOverlay.classList.remove('active');
                try {
                    const data = JSON.parse(xhr.responseText);
                    if (xhr.status === 200) {
                        resolve(data);
                    } else if (xhr.status === 401) {
                        location.href = '/login';
                        reject(new Error('登录已过期，正在跳转登录页面...'));
                    } else {
                        reject(new Error(data.error || `HTTP ${xhr.status}`));
                    }
                } catch (e) {
                    reject(new Error(`服务器响应异常 (HTTP ${xhr.status})`));
                }
            });

            xhr.addEventListener('error', async () => {
                uploadOverlay.classList.remove('active');
                try {
                    const check = await fetch('/api/upload_limit');
                    if (check.status === 401) {
                        location.href = '/login';
                        reject(new Error('登录已过期，正在跳转登录页面...'));
                    } else {
                        reject(new Error('上传失败，请检查网络连接后重试'));
                    }
                } catch (e) {
                    reject(new Error('网络连接失败，请检查网络或刷新页面重试'));
                }
            });

            xhr.addEventListener('abort', () => {
                uploadOverlay.classList.remove('active');
                reject(new Error('上传已取消'));
            });

            xhr.open('POST', '/api/upload');
            xhr.send(form);
        });
    }

    api('/api/upload_limit').then(d => { maxFileSizeMB = d.max_file_size_mb; }).catch(() => {});

    $('#btnUpload').addEventListener('click', () => $('#fileInput').click());

    async function doUpload(files) {
        const valid = checkFileSizes(files);
        if (!valid.length) return;
        try {
            await api('/api/upload_limit');
        } catch (err) {
            toast(err.message, 'error');
            return;
        }
        const form = new FormData();
        form.append('folder', currentFolder);
        for (const f of valid) form.append('files', f);
        try {
            const res = await uploadWithProgress(form, valid.map(f => f.name));
            toast(res.message);
            loadFiles();
            loadCategoryStats();
        } catch (err) {
            toast(err.message, 'error');
        }
    }

    $('#fileInput').addEventListener('change', async e => {
        await doUpload(e.target.files);
        e.target.value = '';
    });

    fileArea.addEventListener('dragover', e => { e.preventDefault(); fileArea.classList.add('drag-over'); });
    fileArea.addEventListener('dragleave', () => fileArea.classList.remove('drag-over'));
    fileArea.addEventListener('drop', async e => {
        e.preventDefault(); fileArea.classList.remove('drag-over');
        await doUpload(e.dataTransfer.files);
    });

    // ── New Folder ───────────────────────────────────────────────────────
    $('#btnNewFolder').addEventListener('click', async () => {
        const name = prompt('请输入文件夹名称：');
        if (!name || !name.trim()) return;
        const path = currentFolder ? currentFolder + '/' + name.trim() : name.trim();
        try { await api('/api/new_folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }) });
            toast('文件夹已创建'); if (currentFolder) expandedFolders.add(currentFolder); loadFiles(); } catch (err) { toast(err.message, 'error'); }
    });

    // ── Modal Helpers ────────────────────────────────────────────────────
    function closeModal(id) { $(`#${id}`).classList.remove('active'); }
    $$('.modal-close').forEach(btn => btn.addEventListener('click', () => closeModal(btn.dataset.modal)));
    $$('.modal-overlay').forEach(ov => ov.addEventListener('click', () => ov.closest('.modal').classList.remove('active')));

    // ── Sidebar Toggle ───────────────────────────────────────────────────
    const sidebarOverlay = $('#sidebarOverlay');
    function closeSidebar() {
        $('#sidebar').classList.remove('open');
        if (sidebarOverlay) sidebarOverlay.classList.remove('active');
    }
    $('#sidebarToggle').addEventListener('click', () => {
        const open = $('#sidebar').classList.toggle('open');
        if (sidebarOverlay) sidebarOverlay.classList.toggle('active', open);
    });
    if (sidebarOverlay) sidebarOverlay.addEventListener('click', closeSidebar);

    // ── Search ────────────────────────────────────────────────────────────
    let searchTimer = null;
    const searchInput = $('#driveSearch');
    const searchClear = $('#driveSearchClear');

    searchInput.addEventListener('input', () => {
        clearTimeout(searchTimer);
        const q = searchInput.value.trim();
        searchClear.style.display = q ? '' : 'none';
        if (!q) {
            exitSearch();
            return;
        }
        searchTimer = setTimeout(() => doSearch(q), 300);
    });

    searchInput.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
            searchInput.value = '';
            searchClear.style.display = 'none';
            exitSearch();
        }
    });

    searchClear.addEventListener('click', () => {
        searchInput.value = '';
        searchClear.style.display = 'none';
        exitSearch();
    });

    async function doSearch(q) {
        currentView = 'search';
        const data = await api(`/api/search?q=${encodeURIComponent(q)}`);
        const bc = $('#breadcrumb');
        bc.innerHTML = `<a href="#" data-reset>全部文件</a><span class="breadcrumb-sep">/</span><span class="breadcrumb-current">搜索: "${esc(q)}" (${data.files.length} 个结果)</span>`;
        bc.querySelector('[data-reset]').addEventListener('click', e => {
            e.preventDefault();
            searchInput.value = '';
            searchClear.style.display = 'none';
            exitSearch();
        });
        renderFiles(data.files);
    }

    function exitSearch() {
        if (currentView !== 'search') return;
        currentView = 'folder';
        currentCategory = '';
        currentFolder = '';
        updateNavHighlight();
        loadFiles();
    }

    // ── Init ─────────────────────────────────────────────────────────────
    loadFiles();
})();
