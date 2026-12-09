// Declarative UI action binding and boot sequence.

var APP_ACTIONS = {
    'create-node': (actionEl) => createNode(actionEl.dataset.nodeType),
    'create-table': () => createTable(),
    'undo': () => undoHistory(),
    'redo': () => redoHistory(),
    'reset-zoom': () => resetZoom(),
    'toggle-snap-grid': () => toggleSnapGrid(),
    'toggle-dot-grid': () => toggleDotGrid(),
    'toggle-help': () => toggleHelpOverlay(),
    'zoom-out': () => zoomView(-0.1),
    'zoom-in': () => zoomView(0.1),
    'center-origin': () => centerViewOnOrigin(),
    'zoom-to-fit': () => zoomToFit(),
    'toggle-connect': () => toggleConnectMode(),
    'toggle-align-menu': () => toggleAlignMenu(),
    'toggle-layout-menu': () => toggleLayoutMenu(),
    'align-selected': (actionEl) => {
        alignSelectedNodes(actionEl.dataset.alignMode);
        hideAlignMenu();
    },
    'run-topological-layout': () => runTopologicalLayout(),
    'run-visual-tidy-layout': () => runVisualTidyLayout(),
    'rotate-layout-clockwise': () => rotateNodeLayoutClockwise(),
    'run-line-layout': (actionEl) => runLineLayout(actionEl.dataset.lineAxis),
    'apply-rich-format': (actionEl) => applyRichTextCommand(actionEl.dataset.richCommand, actionEl.dataset.richValue || ''),
    'insert-rich-checkbox': () => insertRichCheckbox(),
    'insert-rich-link': () => insertRichLink(),
    'insert-rich-image': () => requestRichImageInsert(),
    'apply-color': (actionEl) => applyColor(actionEl.dataset.colorTarget, actionEl.dataset.colorValue),
    'set-connection-type': (actionEl) => setSelectedConnectionType(actionEl.dataset.connectionType),
    'set-connection-style': (actionEl) => setSelectedConnectionStyle(actionEl.dataset.connectionStyle),
    'reset-node-size': () => {
        hideContextMenu();
        const targetIds = selectedNodes.size > 0 ? Array.from(selectedNodes) : (contextMenuNodeId ? [contextMenuNodeId] : []);
        if (!targetIds.length) return;
        targetIds.forEach(id => {
            const node = nodes[id];
            if (!node) return;
            if (node.type === 'group') {
                setNodeSize(node, GROUP_NODE_DEFAULT_SIZE.width, GROUP_NODE_DEFAULT_SIZE.height, { autosave: false });
            } else {
                setNodeSize(node, null, null, { autosave: false });
            }
        });
        saveHistoryState();
        updateToolbarColors();
        showToast(`Reset ${targetIds.length === 1 ? 'node' : targetIds.length + ' nodes'} to auto size`, 'info', 1500);
    },
    'prompt-node-size': async () => {
        hideContextMenu();
        const targetIds = Array.from(selectedNodes);
        if (!targetIds.length) return;
        const firstNode = nodes[targetIds[0]];
        if (!firstNode) return;
        const currentW = firstNode.width || firstNode.el.offsetWidth;
        const currentH = firstNode.height || firstNode.el.offsetHeight;
        const val = await showModalPrompt({
            title: 'Resize Node',
            defaultValue: `${currentW}x${currentH}`,
            placeholder: 'e.g. 240x120 or auto',
            confirmLabel: 'Apply'
        });
        if (!val) return;
        const trimmed = val.trim().toLowerCase();
        if (trimmed === 'auto') {
            targetIds.forEach(id => {
                const node = nodes[id];
                if (node?.type === 'group') setNodeSize(node, GROUP_NODE_DEFAULT_SIZE.width, GROUP_NODE_DEFAULT_SIZE.height, { autosave: false });
                else if (node) setNodeSize(node, null, null, { autosave: false });
            });
            saveHistoryState();
            updateToolbarColors();
            showToast('Reset node size to auto', 'info', 1500);
            return;
        }
        const match = trimmed.match(/^(\d+)\s*(?:x|X|,|\s)\s*(\d+)$/);
        if (!match) {
            showToast('Invalid format. Enter e.g. 240x120 or auto', 'error', 2500);
            return;
        }
        const parsedW = parseInt(match[1], 10);
        const parsedH = parseInt(match[2], 10);
        targetIds.forEach(id => {
            setNodeSize(id, parsedW, parsedH, { autosave: false });
        });
        saveHistoryState();
        updateToolbarColors();
        showToast(`Resized ${targetIds.length === 1 ? 'node' : targetIds.length + ' nodes'} to ${parsedW}×${parsedH}`, 'success', 1500);
    },
    'toggle-theme': () => toggleTheme(),
    'open-diagrams-modal': () => {
        hideSaveMenu();
        if (typeof openDiagramsModal === 'function') openDiagramsModal();
    },
    'toggle-save-menu': () => toggleSaveMenu(),
    'copy-share-link': () => copyShareLinkToClipboard(),
    'copy-json': () => copyJSONToClipboard(),
    'paste-json': () => pasteJSONFromClipboard(),
    'copy-mermaid': () => copyMermaidToClipboard(),
    'paste-mermaid': () => pasteMermaidFromClipboard(),
    'export-mermaid': () => exportMermaidFile(),
    'open-json-file-picker': () => openJSONFilePicker(),
    'export-json': () => exportJSON(),
    'export-svg': () => exportSVG(),
    'export-png': () => exportPNG(),
    'copy-image': () => copyImageToClipboard(),
    'open-templates-modal': () => openTemplatesModal(),
    'apply-table-action': (actionEl) => {
        hideContextMenu();
        applyTableAction(actionEl.dataset.tableAction, actionEl.dataset.tableId || null, actionEl);
    },
    'trigger-selection-action': (actionEl) => triggerAction(actionEl.dataset.selectionAction),
    'trigger-collapse-action': (actionEl) => triggerContextNodeCollapse(actionEl.dataset.collapseDirection, actionEl.dataset.collapseType),
    'toggle-ai-sidebar': () => toggleAISidebar(),
    'toggle-ai-settings': () => toggleAISettings(),
    'ai-new-chat': () => resetAIChat(),
    'toggle-fullscreen': () => toggleFullscreen(),
    'print-chart': () => window.print(),
    'toggle-toolbar-more': (actionEl) => {
        const toolbarEl = document.getElementById('toolbar');
        if (!toolbarEl) return;
        const expanded = toolbarEl.classList.toggle('toolbar-expanded');
        actionEl.setAttribute('aria-expanded', String(expanded));
        actionEl.classList.toggle('active', expanded);
    }
};

function bindAppActions() {
    document.addEventListener('click', (event) => {
        const actionEl = event.target.closest('[data-action]');
        if (!actionEl) return;
        if (actionEl.classList.contains('disabled')) return;

        const action = actionEl.dataset.action;
        if ((action === 'create-node' || action === 'create-table') && actionEl.dataset.toolbarDraggable === 'true' && suppressNextToolbarCreateAction) {
            suppressNextToolbarCreateAction = false;
            return;
        }

        const handler = APP_ACTIONS[action];
        if (!handler) {
            console.warn(`Unhandled data-action: ${action}`);
            return;
        }
        handler(actionEl);
        if (actionEl.closest('#layoutMenuPanel')) hideLayoutMenu();
    });

    document.querySelectorAll('[data-toolbar-draggable="true"]').forEach(buttonEl => {
        buttonEl.addEventListener('pointerdown', startToolbarItemDrag);
        buttonEl.addEventListener('pointerup', (e) => {
            finishToolbarItemDrag(e);
        });
        buttonEl.addEventListener('pointercancel', (e) => {
            finishToolbarItemDrag(e, { cancelled: true });
        });
    });

    fileInput.addEventListener('change', importJSON);
}

function bindCustomColorInputs() {
    const fillInput = document.getElementById('customFillColorInput');
    const textInput = document.getElementById('customTextColorInput');
    if (fillInput) {
        fillInput.addEventListener('change', () => applyColor('bgColor', fillInput.value));
    }
    if (textInput) {
        textInput.addEventListener('change', () => applyColor('textColor', textInput.value));
    }
}

// Collapse the bottom toolbar in steps (labels → overflow menu) only when it
// actually doesn't fit, so it adapts to zoom, side panels and window size.
function fitToolbar() {
    const toolbarEl = document.getElementById('toolbar');
    const stackEl = document.getElementById('toolbarStack');
    if (!toolbarEl || !stackEl) return;
    const expanded = toolbarEl.classList.contains('toolbar-expanded');
    toolbarEl.classList.remove('toolbar-compact', 'toolbar-collapsed', 'toolbar-expanded');
    const available = stackEl.clientWidth;
    const fits = () => !available || toolbarEl.scrollWidth <= available;
    if (!fits()) {
        toolbarEl.classList.add('toolbar-compact');
        if (!fits()) toolbarEl.classList.add('toolbar-collapsed');
    }
    // The overflow group stays open across refits until "More" is toggled again.
    const keepExpanded = expanded;
    toolbarEl.classList.toggle('toolbar-expanded', keepExpanded);
    const moreBtn = document.getElementById('toolbarMoreBtn');
    if (moreBtn) {
        moreBtn.setAttribute('aria-expanded', String(keepExpanded));
        moreBtn.classList.toggle('active', keepExpanded);
    }
}

let fitToolbarFrame = 0;
function scheduleFitToolbar() {
    if (fitToolbarFrame) return;
    fitToolbarFrame = requestAnimationFrame(() => {
        fitToolbarFrame = 0;
        fitToolbar();
    });
}

window.addEventListener('resize', scheduleFitToolbar);
if (document.fonts?.ready) document.fonts.ready.then(scheduleFitToolbar);
scheduleFitToolbar();

if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => invalidateGridSize()).observe(viewport);
    const toolbarStackEl = document.getElementById('toolbarStack');
    if (toolbarStackEl) new ResizeObserver(scheduleFitToolbar).observe(toolbarStackEl);
}

// devicePixelRatio changes (browser zoom, moving between monitors) also fire
// resize, so the grid canvas is re-measured either way.
window.addEventListener('resize', () => {
    invalidateGridSize();
    drawConnections();
    Object.values(tables).forEach(table => queueTableStructureHandleLayout(table));
    if (activeTableSummaryMenu?.tableId) positionTableSummaryMenu(activeTableSummaryMenu.tableId);
    positionSaveMenu();
    positionAlignMenu();
    positionLayoutMenu();
    syncAnalyticsCardLayout();
});

window.addEventListener('beforeunload', persistAutosaveNow);

function createDefaultStarterGraph() {
    // Start from a truly empty canvas: this runs for brand-new documents and
    // for documents with no stored data, where the previous diagram may
    // still be on screen and must not be merged into the new one.
    Object.values(nodes).forEach(n => n.el.remove());
    Object.values(tables).forEach(table => table.el.remove());
    nodes = Object.create(null);
    tables = Object.create(null);
    connections = [];
    collapsedSequenceNodes = new Set();
    collapsedDependencyNodes = new Set();
    nodeIdCounter = 0;
    tableIdCounter = 0;
    // Stack the starter pair vertically around the view centre so they never overlap.
    const centerX = ((window.innerWidth / 2) - panX) / zoom - 60;
    const centerY = ((window.innerHeight / 2) - panY) / zoom;
    const startId = createNode('start', null, centerX, centerY - 110, null, '#ffffff', '#0f172a', false);
    setTimeout(() => {
        const processId = createNode('process', null, centerX, centerY + 30, null, '#ffffff', '#0f172a', false);
        // Centre the pill over the box so the starter arrow runs straight down.
        const startNode = nodes[startId];
        const processNode = nodes[processId];
        if (startNode && processNode) {
            const startWidth = getElementRenderSize(startNode.el).w;
            const processWidth = getElementRenderSize(processNode.el).w;
            setNodePosition(startNode, processNode.x + (processWidth - startWidth) / 2, startNode.y);
        }
        connections.push(normalizeConnection({ from: startId, to: processId }));
        updateVisibility();
        clearSelection();
        resetSessionHistory();
        saveHistoryState();
        if (typeof scheduleAutosave === 'function') scheduleAutosave();
    }, 50);
}

bindAppActions();
bindCustomColorInputs();
if (typeof initAISidebar === 'function') initAISidebar();
setSnapToGridEnabled(isSnapToGridEnabled());
setDotGridEnabled(isDotGridEnabled());
if (typeof initMinimap === 'function') initMinimap();
if (typeof getSavedTheme === 'function' && typeof applyTheme === 'function') {
    applyTheme(getSavedTheme());
}
var documentStorageReady = null;
if (typeof initDocumentStorage === 'function') {
    documentStorageReady = initDocumentStorage().catch(() => {});
}

async function bootInitialGraphContent() {
    // Shared links win over local content; with no share token in the URL the
    // stored session loads next.
    try {
        if (typeof getShareEncodedFromUrl === 'function' && getShareEncodedFromUrl()
            && typeof loadSharedGraphFromUrl === 'function') {
            if (await loadSharedGraphFromUrl()) return true;
        }
    } catch (err) {}

    // Wait for the document manager so activeDocumentId is resolved before we
    // read IndexedDB, then fall back to the legacy localStorage mirror.
    if (documentStorageReady) {
        try { await documentStorageReady; } catch (err) {}
    }
    try {
        if (typeof restoreActiveDocumentFromStore === 'function' && await restoreActiveDocumentFromStore()) {
            showToast('Restored your last session.', 'success', 4000);
            return true;
        }
    } catch (err) {}
    const restoredFromAutosave = loadAutosavedGraph();
    if (restoredFromAutosave) {
        showToast('Restored your last session from autosave.', 'success', 5000);
        return true;
    }
    createDefaultStarterGraph();
    try {
        if (!window.localStorage?.getItem('graph-seen-intro')) {
            window.localStorage?.setItem('graph-seen-intro', '1');
            window.setTimeout(() => {
                showToast('Tip: drag shapes from the toolbar onto the canvas — press ? for shortcuts.', 'info', 7000);
            }, 500);
        }
    } catch (err) {}
    return false;
}

bootInitialGraphContent();

function toggleFullscreen() {
    var isFullscreen = Boolean(document.fullscreenElement);
    var fullscreenBtn = document.getElementById('fullscreenBtn');
    if (!isFullscreen) {
        document.documentElement.requestFullscreen().catch(function () {});
    } else {
        document.exitFullscreen().catch(function () {});
    }
}

function updateFullscreenUI() {
    var isFullscreen = Boolean(document.fullscreenElement);
    document.body.classList.toggle('app-fullscreen', isFullscreen);
    var fullscreenBtn = document.getElementById('fullscreenBtn');
    if (fullscreenBtn) {
        fullscreenBtn.setAttribute('aria-pressed', String(isFullscreen));
        fullscreenBtn.title = isFullscreen ? 'Exit Fullscreen' : 'Fullscreen';
        var icon = fullscreenBtn.querySelector('#fullscreenIcon');
        if (icon) {
            icon.innerHTML = isFullscreen
                ? '<path d="M4 14h6v6"></path><path d="m3 21 7-7"></path><path d="M20 10h-6V4"></path><path d="m21 3-7 7"></path>'
                : '<path d="M15 3h6v6"></path><path d="m21 3-7 7"></path><path d="M9 21H3v-6"></path><path d="m3 21 7-7"></path>';
        }
    }
}

document.addEventListener('fullscreenchange', updateFullscreenUI);

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    var serviceWorkerUpdateReload = false;

    function promptServiceWorkerUpdate(registration) {
        showToast('A new version of Noodle is ready.', 'info', 12000, {
            action: {
                label: 'Reload',
                onClick: function () {
                    serviceWorkerUpdateReload = true;
                    if (registration.waiting) {
                        registration.waiting.postMessage({ type: 'SKIP_WAITING' });
                    } else {
                        window.location.reload();
                    }
                }
            }
        });
    }

    navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (!serviceWorkerUpdateReload) return;
        serviceWorkerUpdateReload = false;
        window.location.reload();
    });

    navigator.serviceWorker.register('sw.js').then(function (registration) {
        if (registration.waiting && navigator.serviceWorker.controller) {
            promptServiceWorkerUpdate(registration);
        }
        registration.addEventListener('updatefound', function () {
            var installing = registration.installing;
            if (!installing) return;
            installing.addEventListener('statechange', function () {
                if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                    promptServiceWorkerUpdate(registration);
                }
            });
        });
    }).catch(function () {});
}

window.addEventListener('offline', function () {
    showToast('You are offline — Noodle keeps working and saves locally.', 'info', 5000);
});

window.addEventListener('online', function () {
    showToast("You're back online.", 'success', 3000);
});
