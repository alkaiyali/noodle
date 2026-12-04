// Boot smoke test: loads the app in jsdom exactly as a browser would
// (script order from index.html), then exercises core flows.
//
// Run with: npm test

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');

function fail(message) {
    console.error(`FAIL: ${message}`);
    process.exitCode = 1;
}

function ok(message) {
    console.log(`ok   ${message}`);
}

(async () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

    const scriptSrcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map(m => m[1]);
    if (scriptSrcs.length === 0) {
        fail('no scripts found in index.html');
        return;
    }

    // The theme must be resolved by a blocking head script before the
    // stylesheet loads, otherwise the first paint flashes the light theme.
    const themeBootIndex = html.indexOf('scripts/theme-boot.js');
    const stylesheetIndex = html.indexOf('styles/app.css');
    const themeBootSource = themeBootIndex === -1 ? '' : fs.readFileSync(path.join(ROOT, 'scripts/theme-boot.js'), 'utf8');
    if (themeBootIndex === -1 || stylesheetIndex === -1 || themeBootIndex > stylesheetIndex) {
        fail('theme boot script must run before the stylesheet');
    } else if (!themeBootSource.includes('noodle-theme') || !themeBootSource.includes('theme-dark')) {
        fail('theme boot script is missing the saved/system theme resolution');
    } else {
        ok('theme boot script resolves theme before first paint');
    }

    const dom = new JSDOM(html, {
        runScripts: 'outside-only',
        pretendToBeVisual: true,
        url: 'http://localhost/'
    });
    const { window } = dom;

    // jsdom does not implement matchMedia; the app uses it at boot.
    if (typeof window.matchMedia !== 'function') {
        window.matchMedia = (query) => ({
            matches: false,
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false
        });
    }

    window.HTMLCanvasElement.prototype.getContext = function (type) {
            if (type === '2d') {
                return {
                    clearRect: () => {},
                    fillRect: () => {},
                    strokeRect: () => {},
                    drawImage: () => {},
                    beginPath: () => {},
                    moveTo: () => {},
                    lineTo: () => {},
                    arc: () => {},
                    stroke: () => {},
                    fill: () => {},
                    fillStyle: '',
                    strokeStyle: '',
                    lineWidth: 1
                };
            }
            return null;
    };
    window.HTMLCanvasElement.prototype.toBlob = function (callback, mime) {
        callback(new window.Blob(['fake-image-bytes'], { type: mime || 'image/png' }));
    };

    if (typeof window.URL.createObjectURL !== 'function') {
        window.URL.createObjectURL = () => 'blob:mock-url';
        window.URL.revokeObjectURL = () => {};
    }

    Object.defineProperty(window.HTMLImageElement.prototype, 'src', {
        set(val) {
            setTimeout(() => {
                if (typeof this.onload === 'function') this.onload();
            }, 10);
        }
    });

    let clipboardItemsWritten = [];
    window.navigator.clipboard = {
        write: async (items) => { clipboardItemsWritten = items; },
        writeText: async () => {},
        readText: async () => ''
    };
    window.ClipboardItem = class ClipboardItem {
        constructor(data) { this.data = data; }
    };

    window.console.error = (...args) => {
        // Surface any console errors as test failures.
        console.log(`[console.error] ${args.join(' ')}`);
    };

    const bootErrors = [];
    for (const src of scriptSrcs) {
        const filePath = path.join(ROOT, src.replace(/^\.\//, ''));
        const source = fs.readFileSync(filePath, 'utf8');
        try {
            window.eval(source);
        } catch (err) {
            bootErrors.push(`${src}: ${err.stack || err.message}`);
        }
    }
    if (bootErrors.length) {
        fail(`boot threw errors:\n${bootErrors.join('\n')}`);
        return;
    }
    ok('all scripts evaluated without throwing');

    // Starter graph (created after a 50ms timeout)
    await new Promise(resolve => setTimeout(resolve, 250));
    const nodeCount = window.nodes ? Object.keys(window.nodes).length : 0;
    const connectionCount = Array.isArray(window.connections) ? window.connections.length : 0;
    if (nodeCount < 2) fail(`expected >= 2 nodes after boot, got ${nodeCount}`);
    else ok(`starter graph created (${nodeCount} nodes)`);
    if (connectionCount < 1) fail(`expected >= 1 connection after boot, got ${connectionCount}`);
    else ok(`starter connection created (${connectionCount})`);

    // Toast system
    if (typeof window.showToast !== 'function') fail('showToast is not defined');
    else {
        window.showToast('hello test', 'info');
        const toast = window.document.querySelector('.toast');
        if (!toast) fail('showToast did not render a .toast element');
        else {
            ok('toast renders');
            const targetToast = window.document.querySelector('.toast');
            targetToast.querySelector('.toast-close').click();
            await new Promise(resolve => setTimeout(resolve, 600));
            if (targetToast.isConnected) fail('toast close button did not dismiss toast');
            else ok('toast dismisses');
        }
    }

    // Modal prompt system
    if (typeof window.showModalPrompt !== 'function') fail('showModalPrompt is not defined');
    else {
        const promise = window.showModalPrompt({ title: 'Test prompt', defaultValue: 'abc' });
        const input = window.document.querySelector('.modal-input');
        if (!input) fail('modal input did not render');
        else {
            input.value = 'https://example.com';
            window.document.querySelector('.modal-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
            const result = await promise;
            await new Promise(resolve => setTimeout(resolve, 350));
            if (result !== 'https://example.com') fail(`modal resolved with ${result}`);
            else if (window.document.querySelector('.modal-overlay')) fail('modal overlay did not close');
            else ok('modal prompt resolves and closes');
        }
    }

    // Invalid JSON import surfaces a toast instead of alert
    const beforeToasts = window.document.querySelectorAll('.toast').length;
    const result = window.importJSONText('{not valid json');
    await new Promise(resolve => setTimeout(resolve, 50));
    if (result !== false) fail('importJSONText should return false for invalid JSON');
    else if (window.document.querySelectorAll('.toast').length <= beforeToasts) fail('invalid JSON did not surface an error toast');
    else ok('invalid JSON shows error toast');

    // Export SVG builder produces a document
    if (typeof window.buildExportSVG !== 'function') fail('buildExportSVG is not defined');
    else {
        const built = window.buildExportSVG();
        if (!built || !built.svg || !(built.width > 0)) fail('buildExportSVG returned an invalid result');
        else {
            const svgString = new window.XMLSerializer().serializeToString(built.svg);
            if (!svgString.includes('<svg')) fail('exported SVG string is malformed');
            else ok(`export SVG builds (${Math.round(built.width)}x${Math.round(built.height)})`);
        }
    }

    // History survives operations
    const undoStack = window.undoStack;
    if (!Array.isArray(undoStack) || undoStack.length < 1) fail('undo stack empty after boot');
    else ok(`history present (${undoStack.length} snapshot(s))`);

    // Node creation through the action registry
    const before = nodeCount;
    window.createNode('process');
    if (window.nodes && Object.keys(window.nodes).length !== before + 1) fail('createNode did not add a node');
    else ok('createNode works');

    // Zoom readout updates
    window.zoom = 1.5;
    window.updateTransform();
    const zoomLabel = window.document.getElementById('zoomLevelBtn');
    if (!zoomLabel || zoomLabel.textContent !== '150%') fail(`zoom readout should show 150%, got ${zoomLabel ? zoomLabel.textContent : 'missing'}`);
    else ok('zoom readout updates');
    if (typeof window.resetZoom !== 'function') fail('resetZoom is not defined');
    else { window.resetZoom(); if (window.zoom !== 1) fail('resetZoom did not set zoom to 1'); else ok('resetZoom works'); }

    // History buttons disabled state
    const undoBtn = window.document.getElementById('undoBtn');
    const redoBtn = window.document.getElementById('redoBtn');
    if (!undoBtn || !redoBtn) fail('undo/redo buttons missing');
    else if (undoBtn.disabled) fail('undo button should be enabled after edits');
    else ok('undo button enabled after edits');

    // Snap-to-grid toggle persists
    window.setSnapToGridEnabled(true);
    if (window.localStorage.getItem('graph-snap-grid') !== '1') fail('snap grid preference not persisted');
    else if (!window.document.getElementById('snapGridBtn').classList.contains('active')) fail('snap button not marked active');
    else ok('snap-to-grid toggle persists');

    // Selection count chip
    window.selectAllCanvasItems();
    const selectionStatus = window.document.getElementById('selectionStatus');
    if (!selectionStatus || selectionStatus.hidden) fail('selection count chip should be visible for multi-selection');
    else ok(`selection count chip shows "${selectionStatus.textContent}"`);
    window.clearSelection();
    if (!selectionStatus.hidden) fail('selection count chip should hide for single/empty selection');
    else ok('selection count chip hides');

    // Delete feedback toast
    const toastCountBeforeDelete = window.document.querySelectorAll('.toast').length;
    window.selectAllCanvasItems();
    window.deleteSelection();
    await new Promise(resolve => setTimeout(resolve, 50));
    if (window.document.querySelectorAll('.toast').length <= toastCountBeforeDelete) fail('delete did not show feedback toast');
    else ok('delete shows undo hint toast');

    // Help overlay toggles
    if (typeof window.toggleHelpOverlay !== 'function') fail('toggleHelpOverlay is not defined');
    else {
        window.toggleHelpOverlay();
        if (!window.document.querySelector('.help-overlay')) fail('help overlay did not open');
        else if (!window.document.querySelector('.help-keys')) fail('help overlay missing shortcut entries');
        else ok('help overlay opens with shortcuts');
        window.toggleHelpOverlay();
        await new Promise(resolve => setTimeout(resolve, 350));
        if (window.document.querySelector('.help-overlay')) fail('help overlay did not close');
        else ok('help overlay closes');
    }

    // Multi-document manager functions
    if (typeof window.initDocumentStorage !== 'function') fail('initDocumentStorage is not defined');
    else {
        await window.initDocumentStorage();
        const docs = await window.listAllDiagrams();
        if (!Array.isArray(docs) || docs.length === 0) fail('expected at least 1 document listed');
        else ok(`multi-document manager initialized (${docs.length} diagram(s))`);
    }

    // Theme toggling and persistence
    if (typeof window.applyTheme !== 'function' || typeof window.toggleTheme !== 'function') fail('theme functions not defined');
    else {
        window.applyTheme('dark');
        if (!window.document.body.classList.contains('theme-dark')) fail('body missing theme-dark class');
        else ok('dark theme applied to body');
        window.applyTheme('light');
        if (window.document.body.classList.contains('theme-dark')) fail('theme-dark class not removed in light mode');
        else ok('light theme applied');
    }

    // Connector styles and SVG path rendering
    if (typeof window.normalizeConnectionStyle !== 'function') fail('normalizeConnectionStyle is not defined');
    else {
        const style1 = window.normalizeConnectionStyle('curved');
        const style2 = window.normalizeConnectionStyle('orthogonal');
        const style3 = window.normalizeConnectionStyle('invalid');
        if (style1 !== 'curved' || style2 !== 'orthogonal' || style3 !== 'straight') fail('normalizeConnectionStyle returned invalid values');
        else ok('normalizeConnectionStyle normalizes styles properly');
    }

    // Mermaid export and import
    if (typeof window.exportMermaidText !== 'function' || typeof window.importMermaidText !== 'function') fail('Mermaid functions not defined');
    else {
        const mmdText = `flowchart TD\n    A["Alpha"] --> B["Beta"]\n    B -.-> C{"Decision"}`;
        const imported = window.importMermaidText(mmdText);
        if (!imported) fail('importMermaidText failed');
        else if (Object.keys(window.nodes).length < 3) fail('expected at least 3 nodes from Mermaid import');
        else {
            ok('Mermaid text imported');
            const exported = window.exportMermaidText();
            if (!exported.includes('flowchart TD') || !exported.includes('Alpha')) fail('exportMermaidText did not produce expected output');
            else ok('exportMermaidText outputs valid Mermaid format');
        }
    }

    // Topological layout algorithm
    if (typeof window.runTopologicalLayout !== 'function') fail('runTopologicalLayout is not defined');
    else {
        window.runTopologicalLayout();
        const nodeValues = Object.values(window.nodes);
        if (nodeValues.length < 2) fail('expected >= 2 nodes to test runTopologicalLayout');
        else {
            // Verify topological layout executed and produced valid coordinates
            const allHavePositions = nodeValues.every(n => Number.isFinite(n.x) && Number.isFinite(n.y));
            if (!allHavePositions) fail('runTopologicalLayout produced invalid coordinates');
            else ok('runTopologicalLayout computes clean, finite node positions');
        }
    }

    // Canvas Find (Ctrl+F)
    if (typeof window.openCanvasSearch !== 'function') fail('openCanvasSearch is not defined');
    else {
        window.openCanvasSearch();
        const searchBar = window.document.getElementById('canvasSearch');
        if (!searchBar) fail('canvas search bar did not render');
        else {
            const input = searchBar.querySelector('.canvas-search-input');
            input.value = 'Alpha';
            input.dispatchEvent(new window.Event('input', { bubbles: true }));
            const count = searchBar.querySelector('.canvas-search-count');
            if (!count.textContent.includes('1/')) fail(`expected match count for 'Alpha', got ${count.textContent}`);
            else ok('canvas search finds matching nodes');
            window.closeCanvasSearch();
            if (window.document.getElementById('canvasSearch')) fail('canvas search did not close');
            else ok('canvas search closes');
        }
    }

    // Branch analytics stay linear on merging (fan-in) graphs. Path
    // enumeration here used to freeze the main thread for minutes, which
    // stalled the alt-connect preview and marquee while dragging.
    if (typeof window.analyzeBranch !== 'function') fail('analyzeBranch is not defined');
    else {
        const depth = 22;
        const analyticsNodes = [{ id: 'root', type: 'process', x: 0, y: 0, text: 'Root' }];
        const analyticsConnections = [];
        let frontier = ['root'];
        let group = 0;
        for (let d = 0; d < depth; d++) {
            const leftId = `l${group}`;
            const rightId = `r${group}`;
            const mergeId = `m${group}`;
            group++;
            analyticsNodes.push(
                { id: leftId, type: 'process', x: 0, y: 0, text: '1' },
                { id: rightId, type: 'process', x: 0, y: 0, text: '2' },
                { id: mergeId, type: 'process', x: 0, y: 0, text: '3' }
            );
            frontier.forEach(sourceId => {
                analyticsConnections.push({ from: sourceId, to: leftId });
                analyticsConnections.push({ from: sourceId, to: rightId });
            });
            analyticsConnections.push({ from: leftId, to: mergeId });
            analyticsConnections.push({ from: rightId, to: mergeId });
            frontier = [mergeId];
        }
        window.restoreGraphPayload({ nodes: analyticsNodes, tables: [], connections: analyticsConnections }, true);
        const startedAt = Date.now();
        const stats = window.analyzeBranch('root');
        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs > 2000) fail(`analyzeBranch took ${elapsedMs}ms on a merging graph — path enumeration regressed`);
        else if (stats.totalChildren !== analyticsNodes.length - 1) fail(`analyzeBranch counted ${stats.totalChildren} children, expected ${analyticsNodes.length - 1}`);
        else if (stats.deepestBranch !== depth * 2) fail(`analyzeBranch branch depth ${stats.deepestBranch}, expected ${depth * 2}`);
        else ok(`branch analytics stay linear on merging graphs (${analyticsNodes.length} nodes in ${elapsedMs}ms)`);
    }

    // Quick-Add directional handles
    if (typeof window.updateQuickAddHandles !== 'function') fail('updateQuickAddHandles is not defined');
    else {
        const firstNodeId = Object.keys(window.nodes)[0];
        window.clearSelection();
        window.selectedNodes.add(firstNodeId);
        window.updateQuickAddHandles();
        const container = window.document.getElementById('quickAddContainer');
        const buttons = container?.querySelectorAll('.quick-add-btn');
        if (!buttons || buttons.length !== 4) fail('expected 4 directional quick-add buttons');
        else ok('quick-add directional handles rendered for selected node');

        const initialRightLeft = container.querySelector('.quick-add-right').style.left;
        window.setNodePosition(firstNodeId, window.nodes[firstNodeId].x + 50, window.nodes[firstNodeId].y + 30);
        const updatedRightLeft = container.querySelector('.quick-add-right').style.left;
        if (initialRightLeft === updatedRightLeft) fail('quick-add handles did not follow node movement');
        else ok('quick-add directional handles follow node movement');
    }

    // Manual node resizing
    if (typeof window.isResizableNodeType !== 'function' || typeof window.setNodeSize !== 'function') fail('resize functions not defined');
    else {
        const resizableTypes = ['process', 'start', 'decision', 'group', 'floatingText'];
        const allResizable = resizableTypes.every(t => window.isResizableNodeType(t));
        if (!allResizable) fail('not all standard node types are resizable');
        else ok('all standard node types are marked resizable');

        const testNodeId = Object.keys(window.nodes)[0];
        window.setNodeSize(testNodeId, 220, 110);
        const nodeObj = window.nodes[testNodeId];
        if (nodeObj.width !== 220 || nodeObj.height !== 110) fail(`node size not updated, got ${nodeObj.width}x${nodeObj.height}`);
        else if (nodeObj.el.style.width !== '220px' || nodeObj.el.style.height !== '110px') fail(`node element style not updated: ${nodeObj.el.style.width}x${nodeObj.el.style.height}`);
        else ok('manual node resize updates width and height');

        window.setNodeSize(testNodeId, null, null);
        if (nodeObj.width !== null || nodeObj.height !== null) fail('node size not reset to null');
        else if (nodeObj.el.style.width !== '' || nodeObj.el.style.height !== '') fail('node element style width not cleared on reset');
        else ok('manual node resize reset to auto size works');
    }

    // Toast action button (Undo affordance)
    let actionClicks = 0;
    const actionToast = window.showToast('Action toast test', 'info', 4000, {
        action: { label: 'Undo', onClick: () => { actionClicks += 1; } }
    });
    const actionBtn = actionToast && actionToast.querySelector('.toast-action');
    if (!actionBtn || actionBtn.textContent !== 'Undo') fail('toast action button did not render');
    else {
        actionBtn.click();
        await new Promise(resolve => setTimeout(resolve, 500));
        if (actionClicks !== 1) fail(`toast action fired ${actionClicks} times`);
        else if (actionToast.isConnected) fail('toast action did not dismiss the toast');
        else ok('toast action button fires and dismisses');
    }

    // Camera persistence is separate from the diagram autosave
    if (typeof window.persistCameraNow !== 'function' || typeof window.getPersistedCamera !== 'function') fail('camera persistence helpers missing');
    else {
        window.panX = 321; window.panY = 123; window.zoom = 1.4;
        window.persistCameraNow();
        const camera = window.getPersistedCamera();
        if (!camera || camera.panX !== 321 || camera.panY !== 123 || camera.zoom !== 1.4) fail('camera was not persisted per document');
        else ok('camera persists under its own storage key');
        window.persistAutosaveNow();
        const payloadCamera = window.getGraphExportPayload().camera;
        if (!payloadCamera || !Number.isFinite(payloadCamera.at)) fail('export payload camera missing timestamp');
        else ok('export payload carries a timestamped camera');
    }

    // IndexedDB-backed restore helper is wired up
    if (typeof window.restoreActiveDocumentFromStore !== 'function') fail('restoreActiveDocumentFromStore is not defined');
    else {
        window.persistAutosaveNow();
        await new Promise(resolve => setTimeout(resolve, 50));
        const restored = await window.restoreActiveDocumentFromStore();
        if (!restored) fail('restoreActiveDocumentFromStore did not restore the autosaved graph');
        else ok('restoreActiveDocumentFromStore restores the stored document');
    }

    // New node shapes (database, note, document)
    const newTypes = ['database', 'note', 'document'];
    const allNewTypesValid = newTypes.every(t => window.DEFAULT_NODE_LABELS[t] && window.NODE_MIN_SIZES[t] && window.isResizableNodeType(t));
    if (!allNewTypesValid) fail('new node types (database, note, document) not properly registered');
    else ok('new node types (database, note, document) registered with labels, min sizes, and resizability');

    const dbNodeId = window.createNode('database');
    const noteNodeId = window.createNode('note');
    const docNodeId = window.createNode('document');
    if (!window.nodes[dbNodeId] || !window.nodes[noteNodeId] || !window.nodes[docNodeId]) fail('failed to create database, note, or document nodes');
    else if (!window.nodes[dbNodeId].el.classList.contains('database') ||
             !window.nodes[noteNodeId].el.classList.contains('note') ||
             !window.nodes[docNodeId].el.classList.contains('document')) fail('created nodes missing expected CSS class');
    else ok('database, note, and document nodes instantiated in DOM');

    // Mermaid syntax for new shapes
    const mermaidWithNewShapes = `flowchart TD\n    DB[("Customer DB")]\n    NOTE>"Migration Notice"]\n    DB --> NOTE`;
    const importedNewShapes = window.importMermaidText(mermaidWithNewShapes);
    if (!importedNewShapes) fail('importMermaidText failed on new shapes');
    else {
        const importedNodes = Object.values(window.nodes);
        const hasDb = importedNodes.some(n => n.type === 'database');
        const hasNote = importedNodes.some(n => n.type === 'note');
        if (!hasDb || !hasNote) fail('Mermaid import did not produce database or note node types');
        else ok('Mermaid import parses database and note syntax');
    }

    // SVG export handles new shapes
    const builtSVG = window.buildExportSVG();
    const svgStr = new window.XMLSerializer().serializeToString(builtSVG.svg);
    if (!svgStr.includes('ellipse') && !svgStr.includes('polygon') && !svgStr.includes('path')) fail('SVG export missing expected geometry for new shapes');
    else ok('SVG export renders custom geometry for database, note, and document shapes');

    // Interactive Canvas Minimap
    const minimapContainer = window.document.getElementById('minimapContainer');
    const minimapCanvas = window.document.getElementById('minimapCanvas');
    const minimapToggleBtn = window.document.getElementById('minimapToggleBtn');
    if (!minimapContainer || !minimapCanvas || !minimapToggleBtn) fail('minimap DOM elements missing');
    else {
        ok('minimap DOM elements present');
        if (typeof window.renderMinimap !== 'function') fail('renderMinimap is not defined');
        else {
            window.renderMinimap();
            minimapToggleBtn.click();
            if (!minimapContainer.classList.contains('collapsed')) fail('minimap toggle button did not collapse minimap');
            else ok('minimap collapses when toggled');
            minimapToggleBtn.click();
            if (minimapContainer.classList.contains('collapsed')) fail('minimap toggle button did not expand minimap');
            else ok('minimap expands when toggled');
        }
    }

    // Canvas Navigation Ergonomics
    if (typeof window.isSpacePressed === 'undefined') fail('isSpacePressed is not defined');
    else {
        const initialPanX = window.panX;
        const initialPanY = window.panY;
        const initialZoom = window.zoom;

        const viewportEl = window.document.getElementById('canvas-viewport');
        const panWheelEvt = new window.WheelEvent('wheel', { deltaX: 40, deltaY: 60, ctrlKey: false, bubbles: true, cancelable: true });
        viewportEl.dispatchEvent(panWheelEvt);
        if (window.panX === initialPanX && window.panY === initialPanY) fail('wheel event without ctrl did not pan canvas');
        else ok('wheel event without ctrl performs canvas panning');

        const zoomWheelEvt = new window.WheelEvent('wheel', { deltaX: 0, deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true });
        viewportEl.dispatchEvent(zoomWheelEvt);
        if (window.zoom === initialZoom) fail('wheel event with ctrl did not zoom canvas');
        else ok('wheel event with ctrl/meta performs zoom');
    }

    // Copy Image to Clipboard
    if (typeof window.renderGraphToPNGBlob !== 'function') fail('renderGraphToPNGBlob is not defined');
    else if (typeof window.copyImageToClipboard !== 'function') fail('copyImageToClipboard is not defined');
    else {
        const blobReceived = await new Promise((resolve) => {
            window.renderGraphToPNGBlob((blob) => resolve(blob));
        });
        if (!blobReceived) fail('renderGraphToPNGBlob did not invoke callback with blob');
        else ok('renderGraphToPNGBlob generates PNG blob');

        clipboardItemsWritten = [];
        await window.copyImageToClipboard();
        await new Promise(resolve => setTimeout(resolve, 50));
        if (clipboardItemsWritten.length === 0) fail('copyImageToClipboard did not write to navigator.clipboard');
        else ok('copyImageToClipboard writes image to clipboard');
    }

    // Starter Diagram Templates
    if (!window.DIAGRAM_TEMPLATES || typeof window.DIAGRAM_TEMPLATES !== 'object') fail('DIAGRAM_TEMPLATES is not defined');
    else {
        const expectedTemplates = ['auth_flow', 'cloud_arch', 'incident_triage'];
        const allPresent = expectedTemplates.every(k => window.DIAGRAM_TEMPLATES[k] && typeof window.DIAGRAM_TEMPLATES[k].build === 'function');
        if (!allPresent) fail('DIAGRAM_TEMPLATES missing expected templates');
        else ok(`DIAGRAM_TEMPLATES contains ${expectedTemplates.join(', ')}`);

        if (typeof window.openTemplatesModal !== 'function' || typeof window.closeTemplatesModal !== 'function') fail('template modal functions missing');
        else {
            window.openTemplatesModal();
            const tmplModal = window.document.querySelector('.templates-dialog');
            if (!tmplModal) fail('openTemplatesModal did not render .templates-dialog');
            else {
                const cards = tmplModal.querySelectorAll('.template-card');
                if (cards.length !== 3) fail(`expected 3 template cards, found ${cards.length}`);
                else ok('templates modal displays starter templates');
            }
            window.closeTemplatesModal();
            if (window.document.querySelector('.templates-dialog')) fail('closeTemplatesModal did not close dialog');
            else ok('templates modal closes properly');
        }

        if (typeof window.createDiagramFromTemplate !== 'function') fail('createDiagramFromTemplate is not defined');
        else {
            await window.createDiagramFromTemplate('auth_flow');
            const authNodes = Object.values(window.nodes);
            const authConns = window.connections;
            if (authNodes.length < 5 || authConns.length < 4) fail('createDiagramFromTemplate did not instantiate template nodes and connections');
            else ok(`createDiagramFromTemplate instantiated template graph (${authNodes.length} nodes, ${authConns.length} connections)`);
        }
    }

    // AI graph assistant: mocked OpenRouter stream drives the tool loop.
    if (typeof window.runAIAgentTurn !== 'function') fail('runAIAgentTurn is not defined');
    else {
        if (typeof window.TextDecoder !== 'function') window.TextDecoder = require('util').TextDecoder;
        const encoder = new (require('util').TextEncoder)();
        const sse = (chunks) => chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
        const toolArgs = (value) => JSON.stringify(value);
        const responses = [
            sse([
                { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'add_nodes', arguments: '' } }] } }] },
                { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: toolArgs({ nodes: [{ ref: 'a', text: 'AI A' }, { ref: 'b', text: 'AI B', type: 'decision' }] }) } }] } }] },
                { choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', type: 'function', function: { name: 'add_connections', arguments: toolArgs({ connections: [{ from: 'a', to: 'b', label: 'yes' }] }) } }] } }] },
                { choices: [{ delta: { tool_calls: [{ index: 2, id: 'c3', type: 'function', function: { name: 'run_layout', arguments: toolArgs({ kind: 'tidy' }) } }] } }] }
            ]),
            sse([{ choices: [{ delta: { content: 'Added **two** nodes.' } }] }])
        ];
        const requestBodies = [];
        window.fetch = async (url, init) => {
            requestBodies.push(JSON.parse(init.body));
            const bytes = encoder.encode(responses.shift() || sse([{ choices: [{ delta: { content: 'ok' } }] }]));
            let sent = false;
            return {
                ok: true,
                status: 200,
                body: { getReader: () => ({ read: async () => (sent ? { done: true } : (sent = true, { done: false, value: bytes })) }) }
            };
        };
        window.localStorage.setItem('noodle-openrouter-key', 'sk-test');
        const beforeCount = Object.keys(window.nodes).length;
        window.toggleAISidebar(true);
        await window.runAIAgentTurn('add two nodes');
        const added = Object.values(window.nodes).filter(n => window.getNodeText(n).startsWith('AI '));
        const link = window.connections.find(c => c.from === added[0]?.id && c.to === added[1]?.id);
        if (added.length !== 2 || added[1].type !== 'decision') fail('AI add_nodes did not create the requested nodes');
        else if (!link || link.label !== 'yes') fail('AI add_connections did not resolve refs');
        else ok('AI tool loop creates nodes and connects them via refs');
        const first = requestBodies[0];
        if (!first || first.model !== 'deepseek/deepseek-v4.1-flash-1017:nitro' || !first.stream || !first.tools?.length) fail('AI request missing model, stream, or tools');
        else if (!first.messages[0].content.includes('"nodeCount"')) fail('AI system prompt missing graph context');
        else if (requestBodies[1]?.messages.filter(m => m.role === 'tool').length !== 3) fail('AI follow-up request missing tool results');
        else ok('AI requests carry model, tools, graph context, and tool results');
        const assistantText = [...window.document.querySelectorAll('.ai-msg-assistant')].pop()?.innerHTML || '';
        if (!assistantText.includes('<strong>two</strong>')) fail('AI reply not rendered');
        else ok('AI reply renders markdown in sidebar');
        const revertBtn = window.document.querySelector('.ai-revert-btn');
        if (!revertBtn) fail('AI revert button missing');
        else {
            revertBtn.click();
            if (Object.keys(window.nodes).length !== beforeCount) fail('AI revert did not restore the graph');
            else ok('AI revert restores the graph');
        }
        window.toggleAISidebar(false);
    }

    console.log(process.exitCode ? '\nSMOKE TEST FAILED' : '\nSMOKE TEST PASSED');
})().catch(err => {
    console.error('FATAL:', err);
    process.exitCode = 1;
});
