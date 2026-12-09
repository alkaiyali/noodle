// IndexedDB storage layer and multi-document manager for Noodle.
// Provides non-destructive diagram switching, naming, cloning, and autosave.

var DB_NAME = 'noodle-diagrams-db';
var DB_VERSION = 1;
var STORE_NAME = 'diagrams';
var ACTIVE_DOC_KEY = 'noodle-active-doc-id';

var activeDocumentId = 'default';
var activeDocumentTitle = 'My Diagram';
var dbInstance = null;

// All IndexedDB writes funnel through this chain so overlapping autosaves can
// never complete out of order (last call always wins).
var storageWriteQueue = Promise.resolve();

// updatedAt of the active document as last loaded/saved by THIS tab. Used to
// refuse overwriting a newer record written by another tab (see
// saveActiveDiagramState).
var knownDocUpdatedAt = 0;
var crossTabConflictDocId = null;

function queueStorageWrite(task) {
    storageWriteQueue = storageWriteQueue.then(task, task);
    return storageWriteQueue;
}

// ===== Cross-tab coordination =====
// BroadcastChannel tells the other tabs when this one saves the active diagram.
// Two tabs editing the same document would otherwise silently overwrite each
// other; we warn on the receiving side instead of merging.
var STORAGE_SYNC_CHANNEL_NAME = 'noodle-storage-sync';
var storageSyncChannel = null;
var lastForeignSaveWarningAt = 0;
var TAB_ID = 'tab_' + Math.random().toString(36).slice(2) + Date.now().toString(36);

function initStorageSync() {
    if (storageSyncChannel || typeof BroadcastChannel === 'undefined') return;
    try {
        storageSyncChannel = new BroadcastChannel(STORAGE_SYNC_CHANNEL_NAME);
    } catch (err) {
        storageSyncChannel = null;
        return;
    }
    storageSyncChannel.addEventListener('message', (event) => {
        const message = event.data || {};
        if (message.tabId === TAB_ID || message.type !== 'doc-saved') return;
        if (message.docId !== activeDocumentId) return;
        const now = Date.now();
        if (now - lastForeignSaveWarningAt < 30000) return;
        lastForeignSaveWarningAt = now;
        if (typeof showToast === 'function') {
            showToast('Another tab is editing this diagram. Edits may overwrite each other — use one tab per diagram.', 'warning', 7000);
        }
    });
}

function notifyStorageSyncSaved(docId) {
    if (!storageSyncChannel) return;
    try {
        storageSyncChannel.postMessage({ type: 'doc-saved', docId, tabId: TAB_ID, at: Date.now() });
    } catch (err) {}
}

function openDiagramsDB() {
    if (dbInstance) return Promise.resolve(dbInstance);
    return new Promise((resolve) => {
        if (!window.indexedDB) {
            resolve(null);
            return;
        }
        try {
            const req = window.indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: 'id' });
                }
            };
            req.onsuccess = (e) => {
                dbInstance = e.target.result;
                resolve(dbInstance);
            };
            req.onerror = () => resolve(null);
        } catch (err) {
            resolve(null);
        }
    });
}

async function initDocumentStorage() {
    initStorageSync();
    // Per-tab choice (sessionStorage) wins over the origin-global key so two
    // tabs on different documents don't retarget each other's reloads.
    let savedActiveId = null;
    try { savedActiveId = window.sessionStorage?.getItem(ACTIVE_DOC_KEY); } catch (e) {}
    if (!savedActiveId) savedActiveId = window.localStorage?.getItem(ACTIVE_DOC_KEY);
    if (savedActiveId) activeDocumentId = savedActiveId;

    const db = await openDiagramsDB();
    if (!db) {
        updateDocHeaderUI();
        return;
    }

    // Check if diagrams exist
    const allDocs = await getAllDiagramsFromDB();
    if (allDocs.length === 0) {
        // Migrate from localStorage 'graph-autosave-v1' if present
        let starterData = null;
        try {
            const raw = window.localStorage?.getItem('graph-autosave-v1');
            if (raw) starterData = JSON.parse(raw);
        } catch (e) {}

        const initialDoc = {
            id: 'default',
            title: 'My Diagram',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            nodeCount: starterData?.nodes ? Object.keys(starterData.nodes).length : 2,
            data: starterData || null
        };
        await putDiagramInDB(initialDoc);
        activeDocumentId = 'default';
        activeDocumentTitle = initialDoc.title;
        knownDocUpdatedAt = Number(initialDoc.updatedAt) || 0;
    } else {
        const found = allDocs.find(d => d.id === activeDocumentId) || allDocs[0];
        activeDocumentId = found.id;
        activeDocumentTitle = found.title || 'Untitled Diagram';
        knownDocUpdatedAt = Number(found.updatedAt) || 0;
    }

    updateDocHeaderUI();
}

var memoryFallbackDiagrams = {
    'default': {
        id: 'default',
        title: 'My Diagram',
        updatedAt: Date.now()
    }
};

function putDiagramInDB(doc) {
    if (doc && doc.id) {
        memoryFallbackDiagrams[doc.id] = { ...doc };
    }
    return new Promise((resolve) => {
        if (!dbInstance) {
            resolve(true);
            return;
        }
        try {
            const tx = dbInstance.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            store.put(doc);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
        } catch (e) {
            resolve(false);
        }
    });
}

function getDiagramFromDB(id) {
    return new Promise((resolve) => {
        if (!dbInstance) {
            resolve(memoryFallbackDiagrams[id] || null);
            return;
        }
        try {
            const tx = dbInstance.transaction(STORE_NAME, 'readonly');
            const store = tx.objectStore(STORE_NAME);
            const req = store.get(id);
            req.onsuccess = () => resolve(req.result || memoryFallbackDiagrams[id] || null);
            req.onerror = () => resolve(memoryFallbackDiagrams[id] || null);
        } catch (e) {
            resolve(memoryFallbackDiagrams[id] || null);
        }
    });
}

function getAllDiagramsFromDB() {
    return new Promise((resolve) => {
        if (!dbInstance) {
            resolve(Object.values(memoryFallbackDiagrams));
            return;
        }
        try {
            const tx = dbInstance.transaction(STORE_NAME, 'readonly');
            const store = tx.objectStore(STORE_NAME);
            const req = store.getAll();
            req.onsuccess = () => {
                const results = req.result || [];
                resolve(results.length > 0 ? results : Object.values(memoryFallbackDiagrams));
            };
            req.onerror = () => resolve(Object.values(memoryFallbackDiagrams));
        } catch (e) {
            resolve(Object.values(memoryFallbackDiagrams));
        }
    });
}

function listAllDiagrams() {
    return getAllDiagramsFromDB();
}

function deleteDiagramFromDB(id) {
    delete memoryFallbackDiagrams[id];
    return new Promise((resolve) => {
        if (!dbInstance) {
            resolve(true);
            return;
        }
        try {
            const tx = dbInstance.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            store.delete(id);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
        } catch (e) {
            resolve(false);
        }
    });
}

async function saveActiveDiagramState(payload) {
    if (!payload) return false;
    const nodeCount = Array.isArray(payload.nodes) ? payload.nodes.length : 0;
    const doc = {
        id: activeDocumentId,
        title: activeDocumentTitle,
        updatedAt: Date.now(),
        nodeCount,
        data: payload
    };
    // Cross-tab guard: if the stored record is newer than what this tab last
    // loaded/saved, another tab wrote it — refuse to clobber their edits.
    if (knownDocUpdatedAt > 0) {
        try {
            const existing = await getDiagramFromDB(doc.id);
            if (existing && Number(existing.updatedAt) > knownDocUpdatedAt) {
                crossTabConflictDocId = doc.id;
                if (typeof setAutosaveStatus === 'function') setAutosaveStatus('Not saved — changed in another tab');
                if (typeof showToast === 'function') {
                    showToast('This diagram changed in another tab. Reload the page to load the latest version — this tab will not overwrite it.', 'error', 8000);
                }
                return false;
            }
        } catch (e) {}
    }
    const ok = await queueStorageWrite(() => putDiagramInDB(doc));
    if (ok === false) return false;
    knownDocUpdatedAt = doc.updatedAt;
    crossTabConflictDocId = null;
    // Per-tab only: writing the origin-global active-doc key on every save
    // would retarget other tabs' reloads to whichever document saved last.
    try {
        window.sessionStorage?.setItem(ACTIVE_DOC_KEY, doc.id);
    } catch (e) {}
    notifyStorageSyncSaved(doc.id);
    return true;
}

// IndexedDB is the source of truth on boot; the localStorage mirror is only a
// fallback for older sessions and quota-constrained browsers.
async function restoreActiveDocumentFromStore() {
    if (typeof getDiagramFromDB !== 'function' || typeof restoreGraphPayload !== 'function') return false;
    const doc = await getDiagramFromDB(activeDocumentId);
    if (!doc || !doc.data || !Array.isArray(doc.data.nodes) || !Array.isArray(doc.data.connections)) return false;
    knownDocUpdatedAt = Number(doc.updatedAt) || 0;
    // The localStorage mirror is written synchronously on unload while the
    // IndexedDB write is queued and may not finish before teardown, so the
    // mirror can be newer than the stored record. Prefer whichever is newer.
    try {
        const mirrorKey = typeof AUTO_SAVE_STORAGE_KEY === 'string' ? AUTO_SAVE_STORAGE_KEY : null;
        const rawMirror = mirrorKey ? window.localStorage?.getItem(mirrorKey) : null;
        if (rawMirror) {
            const mirror = JSON.parse(rawMirror);
            const mirrorAt = Number(mirror?.camera?.at) || 0;
            const mirrorDocMatches = !mirror?.docId || mirror.docId === activeDocumentId;
            if (mirrorAt > knownDocUpdatedAt && mirrorDocMatches
                && Array.isArray(mirror.nodes) && Array.isArray(mirror.connections)) {
                knownDocUpdatedAt = mirrorAt;
                restoreGraphPayload(mirror, true);
                return true;
            }
        }
    } catch (e) {}
    restoreGraphPayload(doc.data, true);
    return true;
}

async function switchDiagram(id, options = {}) {
    if (id === activeDocumentId) return;
    // Save current diagram first (skipped when switching away from a deleted
    // document, whose record must not be resurrected by this save).
    if (options.saveCurrent !== false && typeof getGraphExportPayload === 'function') {
        await saveActiveDiagramState(getGraphExportPayload());
    }

    const doc = await getDiagramFromDB(id);
    if (!doc) {
        showToast('Diagram not found.', 'error');
        return;
    }

    activeDocumentId = doc.id;
    activeDocumentTitle = doc.title || 'Untitled Diagram';
    knownDocUpdatedAt = Number(doc.updatedAt) || 0;
    try {
        window.sessionStorage?.setItem(ACTIVE_DOC_KEY, activeDocumentId);
    } catch (e) {}

    updateDocHeaderUI();

    // resetHistory: the outgoing document's undo snapshots must not leak
    // into this document (undo would restore the wrong diagram).
    if (doc.data && typeof restoreGraphPayload === 'function') {
        restoreGraphPayload(doc.data, true);
    } else if (typeof createDefaultStarterGraph === 'function') {
        createDefaultStarterGraph();
    }
    showToast(`Opened "${activeDocumentTitle}"`, 'info', 2000);
}

async function createNewDiagram(title = 'Untitled Diagram') {
    if (typeof getGraphExportPayload === 'function') {
        await saveActiveDiagramState(getGraphExportPayload());
    }

    const newId = 'doc_' + Date.now();
    const newDoc = {
        id: newId,
        title: title || 'Untitled Diagram',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        nodeCount: 2,
        data: null
    };
    await putDiagramInDB(newDoc);
    activeDocumentId = newId;
    activeDocumentTitle = newDoc.title;
    knownDocUpdatedAt = Number(newDoc.updatedAt) || 0;
    try {
        window.sessionStorage?.setItem(ACTIVE_DOC_KEY, activeDocumentId);
    } catch (e) {}

    updateDocHeaderUI();
    if (typeof createDefaultStarterGraph === 'function') {
        createDefaultStarterGraph();
    }
    showToast(`Created "${activeDocumentTitle}"`, 'success', 2500);
}

async function duplicateCurrentDiagram() {
    if (typeof getGraphExportPayload === 'function') {
        await saveActiveDiagramState(getGraphExportPayload());
    }

    const newId = 'doc_' + Date.now();
    const payload = typeof getGraphExportPayload === 'function' ? getGraphExportPayload() : null;
    const newDoc = {
        id: newId,
        title: `${activeDocumentTitle} (Copy)`,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        nodeCount: payload?.nodes ? Object.keys(payload.nodes).length : 2,
        data: payload
    };
    await putDiagramInDB(newDoc);
    activeDocumentId = newId;
    activeDocumentTitle = newDoc.title;
    knownDocUpdatedAt = Number(newDoc.updatedAt) || 0;
    try {
        window.sessionStorage?.setItem(ACTIVE_DOC_KEY, activeDocumentId);
    } catch (e) {}

    updateDocHeaderUI();
    showToast(`Duplicated to "${activeDocumentTitle}"`, 'success', 2500);
}

async function renameCurrentDiagram(newTitle) {
    const trimmed = (newTitle || '').trim();
    if (!trimmed) return;
    activeDocumentTitle = trimmed;
    updateDocHeaderUI();
    if (typeof getGraphExportPayload === 'function') {
        await saveActiveDiagramState(getGraphExportPayload());
    }
    showToast(`Renamed to "${activeDocumentTitle}"`, 'success', 2000);
}

async function deleteDiagram(id) {
    const allDocs = await getAllDiagramsFromDB();
    if (allDocs.length <= 1) {
        showToast('Cannot delete the only diagram.', 'warning');
        return;
    }

    const deleted = await deleteDiagramFromDB(id);
    if (deleted === false) {
        showToast('Could not delete the diagram — the storage write failed.', 'error', 4000);
        return;
    }
    if (id === activeDocumentId) {
        const remaining = allDocs.filter(d => d.id !== id);
        await switchDiagram(remaining[0].id, { saveCurrent: false });
    }
    showToast('Diagram deleted.', 'info', 2000);
}

function updateDocHeaderUI() {
    const titleLabel = document.getElementById('docTitleLabel');
    if (titleLabel) {
        titleLabel.textContent = activeDocumentTitle;
    }
}

// Diagram switcher: a dropdown anchored under the header button.
var diagramsModalEl = null;
var diagramsMenuCleanup = null;

function formatDiagramEditedTime(timestamp) {
    const time = timestamp || Date.now();
    const diff = Math.max(0, Date.now() - time);
    const minute = 60 * 1000, hour = 60 * minute, day = 24 * hour;
    if (diff < minute) return 'Edited just now';
    if (diff < hour) return `Edited ${Math.floor(diff / minute)}m ago`;
    if (diff < day) return `Edited ${Math.floor(diff / hour)}h ago`;
    if (diff < 2 * day) return 'Edited yesterday';
    if (diff < 7 * day) return `Edited ${Math.floor(diff / day)}d ago`;
    return `Edited ${new Date(time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

var DIAGRAM_MARK_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#14b8a6', '#f43f5e'];
function getDiagramMarkColor(id) {
    let hash = 0;
    String(id || '').split('').forEach(ch => { hash = (hash * 31 + ch.charCodeAt(0)) | 0; });
    return DIAGRAM_MARK_COLORS[Math.abs(hash) % DIAGRAM_MARK_COLORS.length];
}

function makeMenuIcon(paths) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    paths.forEach(d => {
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', d);
        svg.appendChild(path);
    });
    return svg;
}

var DIAGRAM_MENU_ICONS = {
    check: ['M20 6 9 17l-5-5'],
    copy: ['M8 8h11a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1z', 'M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3'],
    trash: ['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12', 'M9 7V4h6v3'],
    plus: ['M12 5v14', 'M5 12h14'],
    template: ['M4 4h7v7H4z', 'M13 4h7v4h-7z', 'M13 10h7v10h-7z', 'M4 13h7v7H4z'],
    search: ['M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z', 'm20 20-4-4']
};

function positionDiagramsMenu() {
    if (!diagramsModalEl) return;
    const anchor = document.getElementById('docMenuBtn');
    const rect = anchor ? anchor.getBoundingClientRect() : { left: 16, bottom: 60 };
    const width = diagramsModalEl.offsetWidth;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    diagramsModalEl.style.left = `${left}px`;
    diagramsModalEl.style.top = `${rect.bottom + 8}px`;
}

async function openDiagramsModal() {
    if (diagramsModalEl && diagramsModalEl.isConnected) {
        closeDiagramsModal();
        return;
    }

    const allDocs = await getAllDiagramsFromDB();
    if (allDocs.length === 0) {
        allDocs.push({
            id: activeDocumentId,
            title: activeDocumentTitle,
            updatedAt: Date.now(),
            nodeCount: Object.keys(nodes || {}).length
        });
    }
    allDocs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    const anchorBtn = document.getElementById('docMenuBtn');
    diagramsModalEl = document.createElement('div');
    diagramsModalEl.className = 'diagrams-menu';
    diagramsModalEl.setAttribute('role', 'dialog');
    diagramsModalEl.setAttribute('aria-label', 'Switch diagram');

    const switchTo = (doc) => {
        closeDiagramsModal();
        if (doc.id !== activeDocumentId) switchDiagram(doc.id);
    };

    // Search (only worth showing once the list gets long).
    let searchInput = null;
    if (allDocs.length > 5) {
        const searchWrap = document.createElement('label');
        searchWrap.className = 'diagrams-menu-search';
        searchWrap.appendChild(makeMenuIcon(DIAGRAM_MENU_ICONS.search));
        searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.placeholder = 'Find a diagram…';
        searchInput.setAttribute('aria-label', 'Find a diagram');
        searchWrap.appendChild(searchInput);
        diagramsModalEl.appendChild(searchWrap);
    }

    const sectionLabel = document.createElement('div');
    sectionLabel.className = 'diagrams-menu-label';
    sectionLabel.textContent = `Diagrams · ${allDocs.length}`;
    diagramsModalEl.appendChild(sectionLabel);

    const list = document.createElement('div');
    list.className = 'diagrams-list';
    list.setAttribute('role', 'listbox');

    allDocs.forEach(doc => {
        const isActive = doc.id === activeDocumentId;
        const title = doc.title || 'Untitled';
        const item = document.createElement('div');
        item.className = `diagram-item${isActive ? ' active' : ''}`;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(isActive));
        item.dataset.search = title.toLowerCase();

        const info = document.createElement('div');
        info.className = 'diagram-info';
        info.setAttribute('role', 'button');
        info.setAttribute('tabindex', '0');
        info.title = isActive ? `${title} (current)` : `Open ${title}`;

        const mark = document.createElement('span');
        mark.className = 'diagram-mark';
        mark.style.setProperty('--mark-color', getDiagramMarkColor(doc.id));
        mark.textContent = (title.trim()[0] || '?').toUpperCase();

        const text = document.createElement('span');
        text.className = 'diagram-text';
        const nameRow = document.createElement('span');
        nameRow.className = 'diagram-name';
        nameRow.textContent = title;
        const metaRow = document.createElement('span');
        metaRow.className = 'diagram-meta';
        const count = doc.nodeCount || 0;
        metaRow.textContent = `${count} node${count === 1 ? '' : 's'} · ${formatDiagramEditedTime(doc.updatedAt)}`;
        text.appendChild(nameRow);
        text.appendChild(metaRow);

        info.appendChild(mark);
        info.appendChild(text);
        info.addEventListener('click', () => switchTo(doc));
        info.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                switchTo(doc);
            }
        });

        const actions = document.createElement('div');
        actions.className = 'diagram-actions';

        const dupBtn = document.createElement('button');
        dupBtn.type = 'button';
        dupBtn.className = 'diagram-action-btn';
        dupBtn.title = 'Duplicate';
        dupBtn.setAttribute('aria-label', `Duplicate ${title}`);
        dupBtn.appendChild(makeMenuIcon(DIAGRAM_MENU_ICONS.copy));
        dupBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            closeDiagramsModal();
            if (doc.id !== activeDocumentId) await switchDiagram(doc.id);
            await duplicateCurrentDiagram();
        });
        actions.appendChild(dupBtn);

        if (allDocs.length > 1) {
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'diagram-action-btn danger';
            delBtn.title = 'Delete';
            delBtn.setAttribute('aria-label', `Delete ${title}`);
            delBtn.appendChild(makeMenuIcon(DIAGRAM_MENU_ICONS.trash));
            delBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                if (confirm(`Delete "${title}"?`)) {
                    await deleteDiagram(doc.id);
                    closeDiagramsModal();
                    openDiagramsModal();
                }
            });
            actions.appendChild(delBtn);
        }

        item.appendChild(info);
        item.appendChild(actions);
        if (isActive) {
            const check = document.createElement('span');
            check.className = 'diagram-check';
            check.appendChild(makeMenuIcon(DIAGRAM_MENU_ICONS.check));
            item.appendChild(check);
        }
        list.appendChild(item);
    });
    diagramsModalEl.appendChild(list);

    const empty = document.createElement('div');
    empty.className = 'diagrams-menu-empty';
    empty.textContent = 'No diagrams match.';
    empty.hidden = true;
    diagramsModalEl.appendChild(empty);

    if (searchInput) {
        searchInput.addEventListener('input', () => {
            const query = searchInput.value.trim().toLowerCase();
            let shown = 0;
            list.querySelectorAll('.diagram-item').forEach(item => {
                const match = !query || item.dataset.search.includes(query);
                item.hidden = !match;
                if (match) shown++;
            });
            empty.hidden = shown > 0;
        });
    }

    const footer = document.createElement('div');
    footer.className = 'diagrams-menu-footer';
    const makeFooterItem = (label, icon, className, onClick) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `diagrams-menu-action ${className}`;
        btn.appendChild(makeMenuIcon(icon));
        const span = document.createElement('span');
        span.textContent = label;
        btn.appendChild(span);
        btn.addEventListener('click', onClick);
        footer.appendChild(btn);
        return btn;
    };
    makeFooterItem('New blank diagram', DIAGRAM_MENU_ICONS.plus, 'new-doc-btn', async () => {
        closeDiagramsModal();
        const title = prompt('Enter diagram name:', 'Untitled Diagram');
        if (title !== null) await createNewDiagram(title);
    });
    makeFooterItem('Start from a template', DIAGRAM_MENU_ICONS.template, 'template-doc-btn', () => {
        closeDiagramsModal();
        openTemplatesModal();
    });
    diagramsModalEl.appendChild(footer);

    document.body.appendChild(diagramsModalEl);
    positionDiagramsMenu();
    if (anchorBtn) {
        anchorBtn.setAttribute('aria-expanded', 'true');
        anchorBtn.classList.add('active');
    }

    const onPointerDown = (e) => {
        if (!diagramsModalEl) return;
        if (diagramsModalEl.contains(e.target)) return;
        // The header button toggles the menu itself.
        if (anchorBtn && anchorBtn.contains(e.target)) return;
        closeDiagramsModal();
    };
    const onKeyDown = (e) => {
        if (e.key === 'Escape') {
            e.stopPropagation();
            closeDiagramsModal();
            if (anchorBtn) anchorBtn.focus();
        }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', positionDiagramsMenu);
    diagramsMenuCleanup = () => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('resize', positionDiagramsMenu);
        if (anchorBtn) {
            anchorBtn.setAttribute('aria-expanded', 'false');
            anchorBtn.classList.remove('active');
        }
    };

    // Focus the menu itself so Tab moves into it without a ring on the current row.
    diagramsModalEl.tabIndex = -1;
    if (searchInput) searchInput.focus();
    else diagramsModalEl.focus({ preventScroll: true });
}

function closeDiagramsModal() {
    if (diagramsMenuCleanup) { diagramsMenuCleanup(); diagramsMenuCleanup = null; }
    if (!diagramsModalEl || !diagramsModalEl.isConnected) { diagramsModalEl = null; return; }
    diagramsModalEl.remove();
    diagramsModalEl = null;
}

// ===== Diagram Templates =====
var templatesModalEl = null;

var DIAGRAM_TEMPLATES = {
    auth_flow: {
        title: 'User Authentication Flow',
        description: 'Login form, credential check, session issuance, and database audit.',
        build: () => ({
            nodes: [
                { id: 't_start', type: 'start', x: 240, y: 80, text: 'User Enters Credentials', bgColor: '#dcfce7', textColor: '#166534' },
                { id: 't_decision', type: 'decision', x: 230, y: 190, text: 'Valid Credentials?', bgColor: '#fef3c7', textColor: '#92400e' },
                { id: 't_error', type: 'process', x: 470, y: 200, text: 'Show Error & Rate Limit', bgColor: '#ffe4e6', textColor: '#9f1239' },
                { id: 't_session', type: 'process', x: 230, y: 340, text: 'Issue JWT & Session Cookie', bgColor: '#e0f2fe', textColor: '#075985' },
                { id: 't_db', type: 'database', x: 230, y: 460, text: 'Update User Last Login', bgColor: '#f1f5f9', textColor: '#334155' },
                { id: 't_end', type: 'start', x: 240, y: 570, text: 'Redirect to Dashboard', bgColor: '#dcfce7', textColor: '#166534' }
            ],
            tables: [],
            connections: [
                { from: 't_start', to: 't_decision', type: 'sequence', label: 'Submit form' },
                { from: 't_decision', to: 't_error', type: 'sequence', label: 'No' },
                { from: 't_error', to: 't_start', type: 'sequence', label: 'Retry' },
                { from: 't_decision', to: 't_session', type: 'sequence', label: 'Yes' },
                { from: 't_session', to: 't_db', type: 'sequence', label: 'Audit' },
                { from: 't_db', to: 't_end', type: 'sequence', label: 'Success' }
            ]
        })
    },
    cloud_arch: {
        title: 'Cloud Microservices Architecture',
        description: 'Web client, API gateway, auth and core microservices with DB and cache.',
        build: () => ({
            nodes: [
                { id: 'c_client', type: 'start', x: 100, y: 150, text: 'Web / Mobile Client', bgColor: '#e0f2fe', textColor: '#0369a1' },
                { id: 'c_gateway', type: 'process', x: 310, y: 150, text: 'API Gateway / WAF', bgColor: '#f3e8ff', textColor: '#6b21a8' },
                { id: 'c_auth', type: 'process', x: 530, y: 80, text: 'Auth Microservice', bgColor: '#dcfce7', textColor: '#15803d' },
                { id: 'c_core', type: 'process', x: 530, y: 220, text: 'Core Application API', bgColor: '#fef3c7', textColor: '#a16207' },
                { id: 'c_db', type: 'database', x: 760, y: 180, text: 'Primary PostgreSQL', bgColor: '#ffffff', textColor: '#0f172a' },
                { id: 'c_cache', type: 'database', x: 760, y: 290, text: 'Redis Cache Layer', bgColor: '#ffe4e6', textColor: '#be123c' },
                { id: 'c_note', type: 'note', x: 730, y: 60, text: '5m TTL on cached sessions', bgColor: '#fef9c3', textColor: '#713f12' }
            ],
            tables: [],
            connections: [
                { from: 'c_client', to: 'c_gateway', type: 'sequence', label: 'HTTPS' },
                { from: 'c_gateway', to: 'c_auth', type: 'sequence', label: 'Verify token' },
                { from: 'c_gateway', to: 'c_core', type: 'sequence', label: 'Route request' },
                { from: 'c_core', to: 'c_db', type: 'dependency', label: 'Read/Write' },
                { from: 'c_core', to: 'c_cache', type: 'dependency', label: 'Check cache' },
                { from: 'c_cache', to: 'c_note', type: 'dependency', label: '' }
            ]
        })
    },
    incident_triage: {
        title: 'Incident Triage & Response',
        description: 'Alert response, health checks, rollback branch, and post-mortem document.',
        build: () => ({
            nodes: [
                { id: 'i_alert', type: 'start', x: 220, y: 80, text: 'High Latency Alert', bgColor: '#ffe4e6', textColor: '#9f1239' },
                { id: 'i_check', type: 'decision', x: 210, y: 190, text: 'Service Healthy?', bgColor: '#fef3c7', textColor: '#854d0e' },
                { id: 'i_rollback', type: 'process', x: 450, y: 190, text: 'Rollback Deployment', bgColor: '#fee2e2', textColor: '#b91c1c' },
                { id: 'i_logs', type: 'process', x: 210, y: 320, text: 'Inspect Trace Logs & Metrics', bgColor: '#e0f2fe', textColor: '#0369a1' },
                { id: 'i_doc', type: 'document', x: 210, y: 440, text: 'Incident Post-Mortem Doc', bgColor: '#ffffff', textColor: '#334155' },
                { id: 'i_resolved', type: 'start', x: 220, y: 560, text: 'Incident Resolved', bgColor: '#dcfce7', textColor: '#15803d' }
            ],
            tables: [],
            connections: [
                { from: 'i_alert', to: 'i_check', type: 'sequence', label: 'Page on-call' },
                { from: 'i_check', to: 'i_rollback', type: 'sequence', label: 'Degraded' },
                { from: 'i_check', to: 'i_logs', type: 'sequence', label: 'Online' },
                { from: 'i_rollback', to: 'i_doc', type: 'sequence', label: 'Document fix' },
                { from: 'i_logs', to: 'i_doc', type: 'sequence', label: 'Root cause' },
                { from: 'i_doc', to: 'i_resolved', type: 'sequence', label: 'Close ticket' }
            ]
        })
    }
};

async function createDiagramFromTemplate(templateKey) {
    const tmpl = DIAGRAM_TEMPLATES[templateKey];
    if (!tmpl) return;
    if (typeof getGraphExportPayload === 'function') {
        await saveActiveDiagramState(getGraphExportPayload());
    }

    const templateData = tmpl.build();
    const newId = 'doc_' + Date.now();
    const newDoc = {
        id: newId,
        title: tmpl.title,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        nodeCount: templateData.nodes ? templateData.nodes.length : 0,
        data: templateData
    };
    await putDiagramInDB(newDoc);
    activeDocumentId = newId;
    activeDocumentTitle = newDoc.title;
    knownDocUpdatedAt = Number(newDoc.updatedAt) || 0;
    try {
        window.sessionStorage?.setItem(ACTIVE_DOC_KEY, activeDocumentId);
    } catch (e) {}

    updateDocHeaderUI();
    if (typeof restoreGraphPayload === 'function') {
        restoreGraphPayload(templateData, true);
    }
    if (typeof centerViewOnOrigin === 'function') centerViewOnOrigin();
    if (typeof showToast === 'function') {
        showToast(`Loaded template: ${tmpl.title}`, 'success', 2500);
    }
}

function openTemplatesModal() {
    if (templatesModalEl && templatesModalEl.isConnected) {
        closeTemplatesModal();
        return;
    }

    templatesModalEl = document.createElement('div');
    templatesModalEl.className = 'modal-overlay';
    templatesModalEl.setAttribute('role', 'dialog');
    templatesModalEl.setAttribute('aria-modal', 'true');
    templatesModalEl.setAttribute('aria-label', 'Diagram Templates');

    const dialog = document.createElement('div');
    dialog.className = 'modal-dialog templates-dialog';

    const header = document.createElement('div');
    header.className = 'modal-title';
    header.textContent = 'Diagram Templates';

    const list = document.createElement('div');
    list.className = 'templates-list';

    Object.entries(DIAGRAM_TEMPLATES).forEach(([key, tmpl]) => {
        const card = document.createElement('div');
        card.className = 'template-card';

        const info = document.createElement('div');
        info.className = 'template-info';

        const title = document.createElement('div');
        title.className = 'template-title';
        title.textContent = tmpl.title;

        const desc = document.createElement('div');
        desc.className = 'template-desc';
        desc.textContent = tmpl.description;

        info.appendChild(title);
        info.appendChild(desc);

        const useBtn = document.createElement('button');
        useBtn.type = 'button';
        useBtn.className = 'mini-btn use-template-btn';
        useBtn.textContent = 'Use Template';
        useBtn.addEventListener('click', async () => {
            closeTemplatesModal();
            await createDiagramFromTemplate(key);
        });

        card.appendChild(info);
        card.appendChild(useBtn);
        list.appendChild(card);
    });

    const footer = document.createElement('div');
    footer.className = 'modal-actions';
    const closeBtn = document.createElement('button');
    closeBtn.className = 'modal-btn modal-btn-primary';
    closeBtn.type = 'button';
    closeBtn.textContent = 'Cancel';
    closeBtn.addEventListener('click', closeTemplatesModal);
    footer.appendChild(closeBtn);

    dialog.appendChild(header);
    dialog.appendChild(list);
    dialog.appendChild(footer);
    templatesModalEl.appendChild(dialog);
    document.body.appendChild(templatesModalEl);

    templatesModalEl.addEventListener('pointerdown', (e) => {
        if (e.target === templatesModalEl) closeTemplatesModal();
    });
}

function closeTemplatesModal() {
    if (!templatesModalEl || !templatesModalEl.isConnected) return;
    templatesModalEl.remove();
    templatesModalEl = null;
}
