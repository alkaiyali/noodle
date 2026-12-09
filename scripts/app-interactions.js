// Canvas, selection, clipboard, and connection interactions.

    var pendingRichTextImageNodeId = null;
    var activeToolbarDrag = null;
    var activeNodeResize = null;
    var suppressNextToolbarCreateAction = false;
    var gestureState = null;
    var longPressState = null;
    var dragStartNodePosition = null;
    var LONG_PRESS_DURATION_MS = 520;
    var LONG_PRESS_MOVE_THRESHOLD_PX = 12;
    var nudgeHistoryPending = false;
    var nudgeHistoryClearTimer = null;

    // Drag tracking for DRAG_NODE / DRAG_TABLE. Movement is measured
    // CUMULATIVELY from pointer-down (not per-event deltas, which let slow
    // drags move the node without ever crossing the drag threshold), and
    // grid snap is applied to the absolute target so slow drags don't have
    // each small step snapped back to the start line.
    var dragPointerStart = null;
    var dragLastAppliedPoint = null;
    var dragStartSnapBounds = null;
    var dragLastTargetDelta = { dx: 0, dy: 0 };

    function beginDragTracking(e) {
        dragPointerStart = { x: e.clientX, y: e.clientY };
        dragLastAppliedPoint = { x: e.clientX, y: e.clientY };
        dragStartSnapBounds = getSelectionSnapBounds();
        dragLastTargetDelta = { dx: 0, dy: 0 };
        lastPoint = { x: e.clientX, y: e.clientY };
    }

    function resetDragTracking() {
        dragPointerStart = null;
        dragLastAppliedPoint = null;
        dragStartSnapBounds = null;
        dragLastTargetDelta = { dx: 0, dy: 0 };
    }

    // Applies pointer movement for an in-progress node/table drag. Returns
    // true when the drag is active (threshold crossed). Sub-threshold
    // movement is NOT applied and is folded into the first applied step.
    function applyDragMovement(e) {
        if (!dragPointerStart || !dragLastAppliedPoint) beginDragTracking(e);
        const cumClientDx = e.clientX - dragPointerStart.x;
        const cumClientDy = e.clientY - dragPointerStart.y;
        if (!isDragging && Math.abs(cumClientDx) <= 2 && Math.abs(cumClientDy) <= 2) return false;
        if (!isDragging) {
            isDragging = true;
            clearTextSelection();
        }
        const cumDx = cumClientDx / zoom;
        const cumDy = cumClientDy / zoom;
        let targetDx = cumDx;
        let targetDy = cumDy;
        if (isSnapToGridEnabled() && dragStartSnapBounds && !isPointOverDeleteBar(e.clientX, e.clientY)) {
            const nextLeft = dragStartSnapBounds.left + targetDx;
            targetDx += Math.round(nextLeft / SNAP_GRID_SIZE) * SNAP_GRID_SIZE - nextLeft;
            const nextTop = dragStartSnapBounds.top + targetDy;
            targetDy += Math.round(nextTop / SNAP_GRID_SIZE) * SNAP_GRID_SIZE - nextTop;
        }
        const dx = targetDx - dragLastTargetDelta.dx;
        const dy = targetDy - dragLastTargetDelta.dy;
        dragLastTargetDelta = { dx: targetDx, dy: targetDy };
        dragLastAppliedPoint = { x: e.clientX, y: e.clientY };
        lastPoint = { x: e.clientX, y: e.clientY };
        if (dx || dy) moveDraggedSelection(dx, dy);
        return true;
    }

    // Arrow-key nudge bursts record ONE history snapshot, taken AFTER the
    // burst (plus final group-membership sync), so undo/redo step exactly
    // over the nudged position instead of overshooting it.
    function finalizeNudgeMove() {
        if (!nudgeHistoryPending) return;
        nudgeHistoryPending = false;
        if (nudgeHistoryClearTimer) {
            clearTimeout(nudgeHistoryClearTimer);
            nudgeHistoryClearTimer = null;
        }
        if (typeof syncAllNodeGroupMembership === 'function') {
            syncAllNodeGroupMembership({ autosave: false });
        }
        saveHistoryState();
    }
    var renderedConnectionGroups = [];
    // Matches both the SVG connection group and its HTML label; both carry data-connection-index.
    var CONNECTION_HIT_SELECTOR = '.connection-group, .connection-label';
    var connectionsRafId = null;
    var connectPreviewLine = null;
    var pendingRightMenuTimer = null;
    var pendingRightMenuState = null;

    function getDroppedOnNodeId(draggedNodeId) {
        const dragged = nodes[draggedNodeId];
        if (!dragged) return null;
        const draggedSize = getElementRenderSize(dragged.el);
        const cx = dragged.x + draggedSize.w / 2;
        const cy = dragged.y + draggedSize.h / 2;
        for (const [id, node] of Object.entries(nodes)) {
            if (id === draggedNodeId) continue;
            if (node.el.style.display === 'none') continue;
            const nx = node.x, ny = node.y;
            const size = getElementRenderSize(node.el);
            const nw = size.w, nh = size.h;
            if (cx >= nx && cx <= nx + nw && cy >= ny && cy <= ny + nh) return id;
        }
        return null;
    }

    function swapNodePositionsAndConnections(nodeIdA, nodeIdB, originalPosA) {
        const nodeA = nodes[nodeIdA];
        const nodeB = nodes[nodeIdB];
        if (!nodeA || !nodeB) return;
        const posA = originalPosA || { x: nodeA.x, y: nodeA.y };
        setNodePosition(nodeA, nodeB.x, nodeB.y);
        setNodePosition(nodeB, posA.x, posA.y);
        connections.forEach(conn => {
            let changed = false;
            if (conn.from === nodeIdA) { conn.from = nodeIdB; changed = true; }
            else if (conn.from === nodeIdB) { conn.from = nodeIdA; changed = true; }
            if (conn.to === nodeIdA) { conn.to = nodeIdB; changed = true; }
            else if (conn.to === nodeIdB) { conn.to = nodeIdA; changed = true; }
            if (changed) normalizeConnection(conn);
        });
    }

    function zoomView(delta) {
        const newZoom = Math.min(Math.max(zoom + delta, 0.2), 3);
        const centerX = window.innerWidth / 2; const centerY = window.innerHeight / 2;
        panX = centerX - (centerX - panX) * (newZoom / zoom);
        panY = centerY - (centerY - panY) * (newZoom / zoom);
        zoom = newZoom; updateTransform();
    }

    // Ctrl/Cmd + wheel zoom: accumulate a target zoom and ease toward it over a
    // few frames (anchored at the cursor) instead of jumping per wheel notch.
    const wheelZoom = { target: 1, anchorX: 0, anchorY: 0, frame: 0, applied: null };
    const pinchGesture = { total: 0, active: false, lastTime: 0 };
    const PINCH_DEAD_ZONE = 6;

    // Trackpads fire several wheel/pinch events per frame. Update the camera
    // state on every event but apply it (transform + grid repaint) once per
    // frame, so the canvas never does more than one full redraw per frame.
    let wheelViewFrame = 0;
    function requestWheelViewUpdate() {
        if (wheelViewFrame) return;
        wheelViewFrame = requestAnimationFrame(() => {
            wheelViewFrame = 0;
            updateTransform();
        });
    }

    function stepWheelZoom() {
        wheelZoom.frame = 0;
        // Something else (fit, buttons, pinch) changed the zoom: abandon the animation.
        if (zoom !== wheelZoom.applied) return;
        const diff = Math.log(wheelZoom.target / zoom);
        const newZoom = Math.abs(diff) < 0.002 ? wheelZoom.target : zoom * Math.exp(diff * 0.3);
        panX = wheelZoom.anchorX - (wheelZoom.anchorX - panX) * (newZoom / zoom);
        panY = wheelZoom.anchorY - (wheelZoom.anchorY - panY) * (newZoom / zoom);
        zoom = newZoom;
        wheelZoom.applied = zoom;
        updateTransform();
        if (zoom !== wheelZoom.target) wheelZoom.frame = requestAnimationFrame(stepWheelZoom);
    }

    viewport.addEventListener('wheel', (e) => {
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) {
            // Normalize line/page deltas to pixels and cap big mouse-wheel notches.
            const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewport.clientHeight : 1;
            const delta = Math.max(-100, Math.min(100, e.deltaY * unit));
            // Trackpad pinch (and precision scrolling) arrives as a fast stream of
            // small pixel deltas: follow the fingers directly with a higher gain
            // instead of easing, which feels sluggish and laggy for pinches.
            // Touchpads also report a slight finger spread during a two-finger pan
            // as a tiny pinch: ignore a gesture until its total pinch passes a
            // small dead zone, so panning doesn't jitter the zoom.
            if (e.deltaMode === 0 && Math.abs(delta) < 50) {
                if (wheelZoom.frame) { cancelAnimationFrame(wheelZoom.frame); wheelZoom.frame = 0; }
                const now = performance.now();
                if (now - pinchGesture.lastTime > 200) { pinchGesture.total = 0; pinchGesture.active = false; }
                pinchGesture.lastTime = now;
                if (!pinchGesture.active) {
                    pinchGesture.total += delta;
                    if (Math.abs(pinchGesture.total) < PINCH_DEAD_ZONE) return;
                    pinchGesture.active = true;
                }
                const newZoom = clampZoomValue(zoom * Math.exp(-delta * 0.006));
                panX = e.clientX - (e.clientX - panX) * (newZoom / zoom);
                panY = e.clientY - (e.clientY - panY) * (newZoom / zoom);
                zoom = newZoom;
                wheelZoom.applied = zoom;
                requestWheelViewUpdate();
                return;
            }
            const base = wheelZoom.frame && zoom === wheelZoom.applied ? wheelZoom.target : zoom;
            wheelZoom.target = clampZoomValue(base * Math.exp(-delta * 0.0015));
            wheelZoom.anchorX = e.clientX;
            wheelZoom.anchorY = e.clientY;
            wheelZoom.applied = zoom;
            if (!wheelZoom.frame) stepWheelZoom();
        } else {
            panX -= e.deltaX;
            panY -= e.deltaY;
            requestWheelViewUpdate();
        }
    }, { passive: false });

    function clearNodeSelection() {
        selectedNodes.forEach(id => { if (nodes[id]) nodes[id].el.classList.remove('selected'); });
        selectedNodes.clear();
        // Sweep orphaned .selected classes: nodes hidden by collapse are
        // removed from the set in updateVisibility without losing the class,
        // and iterating the (now empty) set above would miss them forever.
        document.querySelectorAll('.node.selected').forEach(el => el.classList.remove('selected'));
    }

    function getSelectedConnectionEntries() {
        return Array.from(selectedConnectionIndexes)
            .sort((a, b) => a - b)
            .map(index => ({ index, connection: connections[index] }))
            .filter(entry => entry.connection);
    }

    function getSingleSelectedConnectionIndex() {
        const selectedEntries = getSelectedConnectionEntries();
        return selectedEntries.length === 1 ? selectedEntries[0].index : null;
    }

    function clearConnectionSelection({ preserveEditor = false } = {}) {
        if (!preserveEditor) finishConnectionLabelEditing(true, true);
        selectedConnectionIndexes.clear();
    }

    function clearSelection() {
        clearNodeSelection();
        clearTableSelection();
        clearConnectionSelection();
        updateToolbarColors();
        drawConnections();
    }

    function selectAllCanvasItems() {
        clearSelection();
        Object.keys(nodes).forEach(id => {
            if (!nodes[id]) return;
            selectedNodes.add(id);
            nodes[id].el.classList.add('selected');
        });
        Object.keys(tables).forEach(id => {
            if (!tables[id]) return;
            selectedTableIds.add(id);
            tables[id].el.classList.add('selected');
        });
        activeTableContext = getDefaultActiveTableContext();
        activeTableAdditionalCellContexts = [];
        syncActiveTableSelectionUI();
        updateToolbarColors();
        drawConnections();
    }

    function clampZoomValue(nextZoom) {
        const zoomValue = Number(nextZoom);
        if (!Number.isFinite(zoomValue)) return 1;
        return Math.min(Math.max(zoomValue, 0.2), 3);
    }

    function trackActivePointer(e) {
        activePointers.set(e.pointerId, {
            clientX: e.clientX,
            clientY: e.clientY,
            pointerType: e.pointerType || 'mouse'
        });
    }

    function updateTrackedPointer(e) {
        if (!activePointers.has(e.pointerId)) return;
        trackActivePointer(e);
    }

    function getTouchPointers() {
        return Array.from(activePointers.entries())
            .map(([pointerId, pointer]) => ({ pointerId, ...pointer }))
            .filter(pointer => pointer.pointerType === 'touch');
    }

    function getPointerCentroid(pointers) {
        if (!pointers.length) return { x: 0, y: 0 };
        const sum = pointers.reduce((acc, pointer) => ({
            x: acc.x + pointer.clientX,
            y: acc.y + pointer.clientY
        }), { x: 0, y: 0 });
        return {
            x: sum.x / pointers.length,
            y: sum.y / pointers.length
        };
    }

    function getPointerDistance(pointers) {
        if (pointers.length < 2) return 0;
        const [firstPointer, secondPointer] = pointers;
        return Math.hypot(secondPointer.clientX - firstPointer.clientX, secondPointer.clientY - firstPointer.clientY);
    }

    function cancelLongPress(pointerId = null) {
        if (!longPressState) return;
        if (pointerId !== null && longPressState.pointerId !== pointerId) return;
        window.clearTimeout(longPressState.timerId);
        longPressState = null;
    }

    function queueLongPressContextMenu(e) {
        cancelLongPress();
        if (e.pointerType !== 'touch' || e.button !== 0) return;
        longPressState = {
            pointerId: e.pointerId,
            target: e.target,
            startX: e.clientX,
            startY: e.clientY,
            clientX: e.clientX,
            clientY: e.clientY,
            timerId: window.setTimeout(() => {
                if (!longPressState || longPressState.pointerId !== e.pointerId) return;
                hasPanned = false;
                pendingNodeEditId = null;
                isDragging = false;
                selectionBoxUI.style.display = 'none';
                currentMode = 'IDLE';
                clearConnectPreview();
                setCanvasSelectionSuppressed(false);
                openContextMenuAtTarget(longPressState.target, longPressState.clientX, longPressState.clientY);
                cancelLongPress();
            }, LONG_PRESS_DURATION_MS)
        };
    }

    function updateLongPressFromMove(e) {
        if (!longPressState || longPressState.pointerId !== e.pointerId) return;
        longPressState.clientX = e.clientX;
        longPressState.clientY = e.clientY;
        if (Math.hypot(e.clientX - longPressState.startX, e.clientY - longPressState.startY) > LONG_PRESS_MOVE_THRESHOLD_PX) {
            cancelLongPress(e.pointerId);
        }
    }

    function beginTouchGesture() {
        const touchPointers = getTouchPointers();
        if (touchPointers.length < 2) return false;
        cancelLongPress();
        clearDeleteDropZoneState();
        clearConnectPreview();
        clearTextSelection();
        selectionBoxUI.style.display = 'none';
        pendingNodeEditId = null;
        isDragging = false;
        hasPanned = false;
        currentMode = 'GESTURE';
        gestureState = {
            lastCentroid: getPointerCentroid(touchPointers),
            lastDistance: Math.max(getPointerDistance(touchPointers), 1)
        };
        setCanvasSelectionSuppressed(true);
        return true;
    }

    function updateTouchGesture() {
        if (currentMode !== 'GESTURE' || !gestureState) return false;
        const touchPointers = getTouchPointers();
        if (touchPointers.length < 2) return false;

        const centroid = getPointerCentroid(touchPointers);
        const distance = Math.max(getPointerDistance(touchPointers), 1);
        panX += centroid.x - gestureState.lastCentroid.x;
        panY += centroid.y - gestureState.lastCentroid.y;

        const nextZoom = clampZoomValue(zoom * (distance / Math.max(gestureState.lastDistance, 1)));
        if (nextZoom !== zoom) {
            const scale = nextZoom / zoom;
            panX = centroid.x - (centroid.x - panX) * scale;
            panY = centroid.y - (centroid.y - panY) * scale;
            zoom = nextZoom;
        }

        gestureState.lastCentroid = centroid;
        gestureState.lastDistance = distance;
        hasPanned = true;
        updateTransform();
        return true;
    }

    function endTouchGesture() {
        gestureState = null;
        if (currentMode === 'GESTURE') currentMode = 'IDLE';
        if (activePointers.size === 0) setCanvasSelectionSuppressed(false);
    }

    function isPointInsideRect(clientX, clientY, rect) {
        return Boolean(rect) && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
    }

    function isPointOverElement(element, clientX, clientY) {
        return element ? isPointInsideRect(clientX, clientY, element.getBoundingClientRect()) : false;
    }

    function getConnectionIndexAtClientPosition(clientX, clientY, ignoredElement = null) {
        const previousPointerEvents = ignoredElement ? ignoredElement.style.pointerEvents : '';
        if (ignoredElement) ignoredElement.style.pointerEvents = 'none';
        const hitElement = document.elementFromPoint(clientX, clientY);
        if (ignoredElement) ignoredElement.style.pointerEvents = previousPointerEvents;

        const connectionEl = hitElement?.closest?.(CONNECTION_HIT_SELECTOR);
        if (!connectionEl) return null;

        const connectionIndex = Number(connectionEl.dataset.connectionIndex);
        return Number.isInteger(connectionIndex) && connections[connectionIndex] ? connectionIndex : null;
    }

    function isPointOverDeleteBar(clientX, clientY) {
        return isPointOverElement(toolbar, clientX, clientY);
    }

    function isPointOverToolbarControl(clientX, clientY) {
        const targetEl = document.elementFromPoint(clientX, clientY);
        return Boolean(targetEl?.closest('#toolbarStack') || targetEl?.closest('#saveMenuPanel') || targetEl?.closest('#alignMenuPanel') || targetEl?.closest('#context-menu'));
    }

    function updateDeleteDropZoneState(isActive, isHover = false) {
        if (!toolbarStack) return;
        toolbarStack.classList.toggle('delete-drop-ready', isActive);
        toolbarStack.classList.toggle('delete-drop-hover', isActive && isHover);
    }

    function clearDeleteDropZoneState() {
        updateDeleteDropZoneState(false, false);
    }

    function createToolbarDragPreview(sourceButton) {
        const previewEl = document.createElement('div');
        previewEl.className = 'toolbar-drag-preview';
        previewEl.innerHTML = sourceButton.innerHTML;
        document.body.appendChild(previewEl);
        return previewEl;
    }

    function removeToolbarDragPreview() {
        if (!activeToolbarDrag?.previewEl) return;
        activeToolbarDrag.previewEl.remove();
        activeToolbarDrag.previewEl = null;
    }

    function positionToolbarDragPreview(clientX, clientY) {
        if (!activeToolbarDrag?.previewEl) return;
        activeToolbarDrag.previewEl.style.left = `${clientX}px`;
        activeToolbarDrag.previewEl.style.top = `${clientY}px`;
    }

    function getCanvasPointFromClient(clientX, clientY) {
        return {
            x: (clientX - panX) / zoom,
            y: (clientY - panY) / zoom
        };
    }

    function createToolbarItemAtClientPosition(dragState, clientX, clientY) {
        const canvasPoint = getCanvasPointFromClient(clientX, clientY);
        if (dragState.action === 'create-table') {
            const tableId = createTable(null, canvasPoint.x, canvasPoint.y, '', '#ffffff', '#0f172a', false);
            const table = tables[tableId];
            if (!table) return false;
            setTablePosition(table, canvasPoint.x, canvasPoint.y);
            saveHistoryState();
            return true;
        }

        const nodeId = createNode(dragState.nodeType, null, canvasPoint.x, canvasPoint.y, null, null, null, false);
        const node = nodes[nodeId];
        if (!node) return false;
        setNodePosition(node, canvasPoint.x, canvasPoint.y);
        if (isGroupNode(nodeId)) syncAllNodeGroupMembership({ autosave: false });
        else syncNodeGroupMembership(nodeId, { autosave: false });
        drawConnections();
        saveHistoryState();
        return true;
    }

    function getToolbarDragClientPoint(e, dragState) {
        const fallbackX = dragState?.lastX ?? dragState?.startX ?? 0;
        const fallbackY = dragState?.lastY ?? dragState?.startY ?? 0;
        return {
            x: Number.isFinite(e?.clientX) ? e.clientX : fallbackX,
            y: Number.isFinite(e?.clientY) ? e.clientY : fallbackY
        };
    }

    function isValidToolbarDropTarget(clientX, clientY) {
        if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return false;
        if (clientX < 0 || clientY < 0 || clientX > window.innerWidth || clientY > window.innerHeight) return false;

        const hitElement = document.elementFromPoint(clientX, clientY);
        if (!hitElement) return isPointOverElement(viewport, clientX, clientY);
        if (hitElement.closest('#toolbarStack') || hitElement.closest('#saveMenuPanel') || hitElement.closest('#alignMenuPanel') || hitElement.closest('#context-menu')) {
            return false;
        }
        return Boolean(hitElement.closest('#canvas-viewport') || isPointOverElement(viewport, clientX, clientY));
    }

    function finishToolbarItemDrag(e, { cancelled = false } = {}) {
        if (!activeToolbarDrag || activeToolbarDrag.pointerId !== e.pointerId) return false;
        const dragState = activeToolbarDrag;
        const dropPoint = getToolbarDragClientPoint(e, dragState);
        if (dragState.buttonEl?.hasPointerCapture?.(dragState.pointerId)) {
            dragState.buttonEl.releasePointerCapture(dragState.pointerId);
        }

        if (!cancelled && dragState.hasDragged && isValidToolbarDropTarget(dropPoint.x, dropPoint.y)) {
            createToolbarItemAtClientPosition(dragState, dropPoint.x, dropPoint.y);
        }

        removeToolbarDragPreview();
        activeToolbarDrag = null;
        setCanvasSelectionSuppressed(false);
        clearDeleteDropZoneState();
        if (dragState.hasDragged) {
            suppressNextToolbarCreateAction = true;
            clearTextSelection();
        }
        return true;
    }

    function startToolbarItemDrag(e) {
        if (e.button !== 0) return;
        const buttonEl = e.currentTarget;
        if (!(buttonEl instanceof HTMLElement)) return;
        hideContextMenu();
        hideSaveMenu();
        hideAlignMenu();
        commitActiveInlineEditors(buttonEl);
        suppressNextToolbarCreateAction = false;
        activeToolbarDrag = {
            pointerId: e.pointerId,
            buttonEl,
            action: buttonEl.dataset.action || '',
            nodeType: buttonEl.dataset.nodeType || '',
            startX: e.clientX,
            startY: e.clientY,
            lastX: e.clientX,
            lastY: e.clientY,
            hasDragged: false,
            previewEl: null
        };
        if (buttonEl.setPointerCapture) {
            buttonEl.setPointerCapture(e.pointerId);
        }
    }

    function getDraggedNodeIds() {
        const draggedNodeIds = new Set();
        const pendingNodeIds = Array.from(selectedNodes);

        while (pendingNodeIds.length) {
            const nodeId = pendingNodeIds.pop();
            if (!nodes[nodeId] || draggedNodeIds.has(nodeId)) continue;

            draggedNodeIds.add(nodeId);
            getGroupDescendantIds(nodeId).forEach(descendantId => {
                if (!draggedNodeIds.has(descendantId)) pendingNodeIds.push(descendantId);
            });
            getCollapsedDescendantIds(nodeId).forEach(descendantId => {
                if (!draggedNodeIds.has(descendantId)) pendingNodeIds.push(descendantId);
            });
        }

        return Array.from(draggedNodeIds);
    }

    function getOwnedSelectedNodeIds() {
        const ownedNodeIds = new Set(selectedNodes);
        selectedNodes.forEach(nodeId => {
            if (!isGroupNode(nodeId)) return;
            getGroupDescendantIds(nodeId).forEach(descendantId => ownedNodeIds.add(descendantId));
        });
        return Array.from(ownedNodeIds);
    }

    function handleNodeResizePointerDown(e) {
        e.stopPropagation();
        if (e.button === 2) return;

        const handleEl = e.currentTarget;
        const nodeEl = handleEl instanceof HTMLElement ? handleEl.closest('.node') : null;
        const nodeId = nodeEl?.id || '';
        const node = nodes[nodeId];
        if (!node || !isResizableNodeType(node.type)) return;

        hideContextMenu();
        hideSaveMenu();
        hideAlignMenu();
        commitActiveInlineEditors(handleEl);
        e.preventDefault();
        clearTextSelection();
        setCanvasSelectionSuppressed(true);

        if (!selectedNodes.has(nodeId) || selectedNodes.size !== 1 || selectedTableIds.size !== 0) {
            clearSelection();
            addToSelection(nodeId);
        }

        if (e.pointerType === 'touch') {
            trackActivePointer(e);
        }

        activeNodeResize = {
            pointerId: e.pointerId,
            nodeId,
            startClientX: e.clientX,
            startClientY: e.clientY,
            startWidth: node.width || node.el.offsetWidth,
            startHeight: node.height || node.el.offsetHeight,
            didResize: false
        };
        currentMode = 'RESIZE_NODE';
        isDragging = false;
        pendingNodeEditId = null;
        handleEl.setPointerCapture?.(e.pointerId);
    }

    function handleNodeResizeDblClick(e) {
        e.stopPropagation();
        const handleEl = e.currentTarget;
        const nodeEl = handleEl instanceof HTMLElement ? handleEl.closest('.node') : null;
        const nodeId = nodeEl?.id || '';
        const node = nodes[nodeId];
        if (!node || !isResizableNodeType(node.type)) return;
        if (node.type === 'group') {
            setNodeSize(node, GROUP_NODE_DEFAULT_SIZE.width, GROUP_NODE_DEFAULT_SIZE.height, { recordHistory: true });
            showToast('Reset group to default size', 'info', 1500);
        } else {
            setNodeSize(node, null, null, { recordHistory: true });
            showToast('Reset node to auto size', 'info', 1500);
        }
    }

    function isTemporaryConnectShortcut(e) {
        return !isConnectMode && e.altKey;
    }

    function setConnectPreview(fromId, clientX, clientY) {
        connectPreview = { fromId, clientX, clientY };
        drawConnections();
    }

    function clearConnectPreview() {
        if (!connectPreview) return;
        connectPreview = null;
        drawConnections();
    }

    function getConnectionEndpoint(endpointId) {
        if (Object.hasOwn(nodes, endpointId)) return nodes[endpointId];
        if (Object.hasOwn(tables, endpointId)) return tables[endpointId];
        return null;
    }

    function isConnectableEndpoint(endpointId) {
        if (Object.hasOwn(nodes, endpointId)) return nodes[endpointId].type !== 'floatingText';
        return Object.hasOwn(tables, endpointId);
    }

    function getSelectedConnection() {
        const selectedIndex = getSingleSelectedConnectionIndex();
        return Number.isInteger(selectedIndex) ? connections[selectedIndex] || null : null;
    }

    function updateConnectionLabel(index, label, recordHistory = false) {
        const connection = connections[index];
        const normalizedLabel = normalizeConnectionLabel(label);
        if (!connection || connection.label === normalizedLabel) return false;
        connection.label = normalizedLabel;
        drawConnections();
        if (recordHistory) saveHistoryState();
        else scheduleAutosave();
        return true;
    }

    var defaultConnectorStyle = 'straight';

    function setSelectedConnectionStyle(style) {
        const normalized = ['curved', 'orthogonal'].includes(style) ? style : 'straight';
        if (selectedConnectionIndexes.size === 0) {
            defaultConnectorStyle = normalized;
            showToast(`Connector style: ${normalized}`, 'info', 1500);
            return;
        }
        let changed = false;
        selectedConnectionIndexes.forEach(idx => {
            const conn = connections[idx];
            if (conn && conn.style !== normalized) {
                conn.style = normalized;
                changed = true;
            }
        });
        if (changed) {
            drawConnections();
            updateToolbarColors();
            saveHistoryState();
            showToast(`Connection route: ${normalized}`, 'info', 1500);
        }
    }

    function getConnectionRenderMetrics(connectionOrIndex) {
        const connection = typeof connectionOrIndex === 'number' ? connections[connectionOrIndex] : connectionOrIndex;
        if (!connection) return null;
        const nFrom = getConnectionEndpoint(connection.from);
        const nTo = getConnectionEndpoint(connection.to);
        if (!nFrom || !nTo) return null;
        if (nFrom.el.style.display === 'none' || nTo.el.style.display === 'none') return null;

        const sCX = nFrom.x + getElementRenderSize(nFrom.el).w / 2;
        const sCY = nFrom.y + getElementRenderSize(nFrom.el).h / 2;
        const eCX = nTo.x + getElementRenderSize(nTo.el).w / 2;
        const eCY = nTo.y + getElementRenderSize(nTo.el).h / 2;
        const start = getEdgePoint(nFrom, eCX, eCY);
        const end = getEdgePoint(nTo, sCX, sCY);

        const routeStyle = connection.style || defaultConnectorStyle || 'straight';
        let pathData;
        let labelX = (start.x + end.x) / 2;
        let labelY = ((start.y + end.y) / 2) - 12;

        if (routeStyle === 'curved') {
            const dx = end.x - start.x;
            const dy = end.y - start.y;
            const cx1 = start.x + dx * 0.5;
            const cy1 = start.y;
            const cx2 = start.x + dx * 0.5;
            const cy2 = end.y;
            pathData = `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} C ${cx1.toFixed(1)} ${cy1.toFixed(1)}, ${cx2.toFixed(1)} ${cy2.toFixed(1)}, ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
            labelX = (start.x + cx1 * 3 + cx2 * 3 + end.x) / 8;
            labelY = (start.y + cy1 * 3 + cy2 * 3 + end.y) / 8 - 12;
        } else if (routeStyle === 'orthogonal') {
            const dx = end.x - start.x;
            const midX = start.x + dx / 2;
            pathData = `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} L ${midX.toFixed(1)} ${start.y.toFixed(1)} L ${midX.toFixed(1)} ${end.y.toFixed(1)} L ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
            labelX = midX;
            labelY = ((start.y + end.y) / 2) - 12;
        } else {
            pathData = `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} L ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
        }

        return {
            start,
            end,
            pathData,
            routeStyle,
            labelX,
            labelY
        };
    }

    function sizeConnectionLabelEditor() {
        if (!connectionLabelEditor) return;
        const charWidth = 7.2;
        const nextWidth = Math.max(88, Math.min(320, (connectionLabelEditor.value.length * charWidth) + 32));
        connectionLabelEditor.style.width = `${nextWidth}px`;
    }

    function syncConnectionLabelEditorPosition() {
        if (!connectionLabelEditor || editingConnectionIndex === null) return;
        if (getSingleSelectedConnectionIndex() !== editingConnectionIndex) {
            finishConnectionLabelEditing(true, true);
            return;
        }
        const metrics = getConnectionRenderMetrics(editingConnectionIndex);
        if (!metrics) {
            finishConnectionLabelEditing(true, true);
            return;
        }
        connectionLabelEditor.style.left = `${metrics.labelX}px`;
        connectionLabelEditor.style.top = `${metrics.labelY}px`;
        sizeConnectionLabelEditor();
    }

    function beginConnectionLabelEditing(index) {
        if (!connectionLabelEditor || !connections[index]) return;
        const metrics = getConnectionRenderMetrics(index);
        if (!metrics) return;

        stopEditingLabel(getActiveEditingLabel());
        finishTableEditing(true, true);
        if (editingConnectionIndex !== null && editingConnectionIndex !== index) {
            finishConnectionLabelEditing(true, true);
        }
        if (getSingleSelectedConnectionIndex() !== index) {
            clearSelection();
            addConnectionToSelection(index);
            updateToolbarColors();
            drawConnections();
        }

        editingConnectionIndex = index;
        connectionLabelEditor.value = connections[index].label || '';
        connectionLabelEditor.classList.add('visible');
        syncConnectionLabelEditorPosition();
        connectionLabelEditor.focus();
        connectionLabelEditor.select();
    }

    function updateRichTextToolbarVisibility() {
        if (!formatTools) return;
        const activeLabel = getActiveEditingLabel();
        const activeNodeType = getNodeType(activeLabel);
        formatTools.classList.toggle('visible', Boolean(activeLabel) && !doesNodeTypeAllowTables(activeNodeType));
    }

    function placeCaretAtEnd(label) {
        if (!label) return;
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(label);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
    }

    function getEditingSelectionRange(label = getActiveEditingLabel()) {
        const selection = window.getSelection();
        if (!label || !selection || selection.rangeCount === 0) return null;
        const range = selection.getRangeAt(0);
        if (!label.contains(range.commonAncestorContainer)) return null;
        return range;
    }

    function ensureEditingSelection(label = getActiveEditingLabel()) {
        if (!label) return false;
        label.focus();
        if (!getEditingSelectionRange(label)) placeCaretAtEnd(label);
        return true;
    }

    function syncRichTextEditorLayout() {
        updateRichTextToolbarVisibility();
        updateAnalyticsCard();
        invalidateCachedElementSizes();
        drawConnections();
    }

    function insertRichTextHTML(html) {
        const label = getActiveEditingLabel();
        if (!label || !ensureEditingSelection(label)) return false;
        const didInsert = document.execCommand ? document.execCommand('insertHTML', false, html) : false;
        if (!didInsert) {
            const range = getEditingSelectionRange(label);
            if (!range) return false;
            const template = document.createElement('template');
            template.innerHTML = html;
            const fragment = template.content.cloneNode(true);
            range.deleteContents();
            range.insertNode(fragment);
            placeCaretAtEnd(label);
        }
        label.innerHTML = sanitizeRichTextHTML(label.innerHTML, { allowTables: doesNodeTypeAllowTables(getNodeType(label)) });
        syncRichTextEditorLayout();
        return true;
    }

    function applyRichTextCommand(command, value = '') {
        const label = getActiveEditingLabel();
        if (!label || !ensureEditingSelection(label)) return false;
        const didApply = document.execCommand ? document.execCommand(command, false, value) : false;
        if (!didApply && command === 'formatBlock') {
            return insertRichTextHTML(`<${String(value || 'p').toLowerCase()}>${escapeHTML(getSelectedEditingText() || getLabelPlainText(label) || '')}</${String(value || 'p').toLowerCase()}>`);
        }
        label.innerHTML = sanitizeRichTextHTML(label.innerHTML, { allowTables: doesNodeTypeAllowTables(getNodeType(label)) });
        syncRichTextEditorLayout();
        return true;
    }

    function insertRichCheckbox() {
        insertRichTextHTML('<p><label><input type="checkbox"> Todo</label></p>');
    }

    async function insertRichLink() {
        const label = getActiveEditingLabel();
        if (!label) return;
        const preservedRange = getClonedSelectionRangeWithin(label);
        const preservedText = preservedRange && !preservedRange.collapsed ? preservedRange.toString() : '';
        // Keep the label's editing state (and its DOM selection) intact while the
        // modal is open — window.prompt previously never blurred the label.
        suspendNodeLabelBlurCommit = true;
        let urlInput;
        try {
            urlInput = await showModalPrompt({ title: 'Insert link', defaultValue: 'https://', confirmLabel: 'Insert' });
        } finally {
            suspendNodeLabelBlurCommit = false;
        }
        const href = sanitizeRichTextHref(urlInput || '');
        if (!href) return;
        if (!ensureEditingSelection(label)) return;
        restoreSelectionRangeWithin(label, preservedRange);
        const range = getEditingSelectionRange(label);
        if (range && !range.collapsed) {
            const didApply = document.execCommand ? document.execCommand('createLink', false, href) : false;
            if (!didApply) {
                const linkText = range.toString() || preservedText || href;
                const template = document.createElement('template');
                template.innerHTML = `<a href="${escapeHTML(href)}" target="_blank" rel="noreferrer noopener">${escapeHTML(linkText)}</a>`;
                range.deleteContents();
                range.insertNode(template.content.cloneNode(true));
                placeCaretAtEnd(label);
            }
            label.innerHTML = sanitizeRichTextHTML(label.innerHTML, { allowTables: doesNodeTypeAllowTables(getNodeType(label)) });
            syncRichTextEditorLayout();
            return;
        }
        insertRichTextHTML(`<a href="${escapeHTML(href)}" target="_blank" rel="noreferrer noopener">${escapeHTML(href)}</a>`);
    }

    function requestRichImageInsert() {
        const activeLabel = getActiveEditingLabel();
        const activeNode = activeLabel?.closest('.node');
        if (!richImageInput || !activeNode) return;
        pendingRichTextImageNodeId = activeNode.id;
        richImageInput.value = '';
        richImageInput.click();
    }

    function finishConnectionLabelEditing(commitChanges = true, recordHistory = true) {
        if (!connectionLabelEditor || editingConnectionIndex === null) return false;
        const index = editingConnectionIndex;
        const nextValue = connectionLabelEditor.value;
        editingConnectionIndex = null;
        connectionLabelEditor.classList.remove('visible');
        const changed = commitChanges ? updateConnectionLabel(index, nextValue, recordHistory) : false;
        if (!changed) drawConnections();
        return changed;
    }

    function beginNodeLabelEditing(nodeId) {
        const node = nodes[nodeId];
        const label = getNodeLabelElement(nodeId);
        if (!node || !label) return false;

        finishTableEditing(true, true);
        stopEditingLabel(getActiveEditingLabel());
        node.el.classList.add('editing');
        label.contentEditable = "true";
        label.focus();

        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(label);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
        updateRichTextToolbarVisibility();
        return true;
    }

    function commitActiveInlineEditors(target = null) {
        const activeEditingLabel = getActiveEditingLabel();
        if (activeEditingLabel && (!target || !activeEditingLabel.contains(target))) {
            stopEditingLabel(activeEditingLabel);
        }
        const activeEditingTable = getActiveEditingTableElement();
        if (activeEditingTable && (!target || !activeEditingTable.contains(target))) {
            finishTableEditing(true, true);
        }
        if (editingConnectionIndex !== null && target !== connectionLabelEditor) {
            finishConnectionLabelEditing(true, true);
        }
    }

    function getContextMenuTargetNodeId() {
        if (contextMenuNodeId && nodes[contextMenuNodeId]) return contextMenuNodeId;
        if (selectedNodes.size === 1) {
            const selectedNodeId = Array.from(selectedNodes)[0];
            if (nodes[selectedNodeId]) return selectedNodeId;
        }
        return null;
    }

    function updateContextMenuState(nodeId = null, tableId = null) {
        const hasNodeContext = Boolean(nodeId && nodes[nodeId]);
        const hasTableContext = Boolean(tableId && tables[tableId]);
        contextMenu.querySelectorAll('.node-context-item, .node-context-separator').forEach(item => {
            item.classList.toggle('hidden', !hasNodeContext);
        });
        contextMenu.querySelectorAll('.table-context-item, .table-context-separator').forEach(item => {
            item.classList.toggle('hidden', !hasTableContext);
        });

        contextMenu.querySelectorAll('.node-context-item').forEach(item => {
            if (!hasNodeContext) {
                item.classList.remove('disabled');
                return;
            }
            const shouldCollapse = item.dataset.collapseDirection === 'collapse';
            const collapseType = item.dataset.collapseType;
            item.classList.toggle('disabled', !canSetNodeCollapse(nodeId, collapseType, shouldCollapse));
        });

        contextMenu.querySelectorAll('.table-context-item').forEach(item => {
            if (!hasTableContext) {
                item.classList.remove('disabled');
                return;
            }
            item.classList.toggle('disabled', !canApplyTableAction(item.dataset.tableAction));
        });

        const targetNode = hasNodeContext ? nodes[nodeId] : null;
        const hasCustomSize = Boolean(targetNode && (targetNode.width || targetNode.height));
        const resetSizeItem = contextMenu.querySelector('.node-resize-reset-item');
        if (resetSizeItem) {
            resetSizeItem.classList.toggle('hidden', !hasNodeContext || !hasCustomSize);
        }
    }

    function triggerContextNodeCollapse(collapseDirection, collapseType) {
        const nodeId = getContextMenuTargetNodeId();
        hideContextMenu();
        if (!nodeId) return;
        setNodeCollapse(nodeId, collapseType, collapseDirection === 'collapse');
    }

    function addConnectionToSelection(index) {
        if (!connections[index]) return false;
        selectedConnectionIndexes.add(index);
        clearNodeSelection();
        clearTableSelection();
        updateToolbarColors();
        drawConnections();
        return true;
    }

    function removeConnectionFromSelection(index) {
        if (!selectedConnectionIndexes.has(index)) return false;
        if (editingConnectionIndex === index) finishConnectionLabelEditing(true, true);
        selectedConnectionIndexes.delete(index);
        updateToolbarColors();
        drawConnections();
        return true;
    }

    function selectConnection(index, additive = false) {
        if (!connections[index]) return;
        if (selectedNodes.size > 0) clearNodeSelection();
        if (selectedTableIds.size > 0) clearTableSelection();
        if (!additive) {
            const keepEditor = selectedConnectionIndexes.size === 1 && selectedConnectionIndexes.has(index);
            clearConnectionSelection({ preserveEditor: keepEditor });
        }
        selectedConnectionIndexes.add(index);
        updateToolbarColors();
        drawConnections();
    }

    function handleConnectionPointerDown(e, index) {
        e.stopPropagation();
        hideContextMenu();
        if (isConnectMode || !connections[index]) return;
        blurCanvasSearchInput();
        commitActiveInlineEditors(e.target);
        if (e.pointerType === 'touch') {
            trackActivePointer(e);
            queueLongPressContextMenu(e);
            if (beginTouchGesture()) return;
        }

        const isModifierSelect = e.shiftKey || e.ctrlKey || e.metaKey;
        if (isModifierSelect) {
            if (selectedConnectionIndexes.has(index) && (e.ctrlKey || e.metaKey)) removeConnectionFromSelection(index);
            else selectConnection(index, true);
            return;
        }

        if (!selectedConnectionIndexes.has(index)) selectConnection(index);
    }

    function handleConnectionDoubleClick(e, index) {
        e.stopPropagation();
        if (isConnectMode || !connections[index]) return;
        selectConnection(index);
        beginConnectionLabelEditing(index);
    }

    function setSelectedConnectionType(type) {
        const normalizedType = normalizeConnectionType(type);
        const selectedEntries = getSelectedConnectionEntries();
        if (!selectedEntries.length) return;
        let changed = false;
        selectedEntries.forEach(({ connection }) => {
            if (connection.type !== normalizedType) {
                connection.type = normalizedType;
                changed = true;
            }
        });
        if (!changed) return;
        updateToolbarColors();
        drawConnections();
        saveHistoryState();
    }

    function tryCreateConnection(fromId, toId, recordHistory = true, extra = {}) {
        if (!fromId || !toId || fromId === toId) return false;
        if (!isConnectableEndpoint(fromId) || !isConnectableEndpoint(toId)) return false;
        if (connections.find(c => c.from === fromId && c.to === toId)) return false;
        connections.push(normalizeConnection({ from: fromId, to: toId, ...extra }));
        updateVisibility();
        if (recordHistory) saveHistoryState();
        return true;
    }

    function addToSelection(nodeId) {
        if (selectedConnectionIndexes.size) clearConnectionSelection();
        if (selectedTableIds.size) clearTableSelection();
        selectedNodes.add(nodeId);
        nodes[nodeId].el.classList.add('selected');
        updateToolbarColors();
    }

    function removeFromSelection(nodeId) {
        if (!selectedNodes.has(nodeId) || !nodes[nodeId]) return;
        selectedNodes.delete(nodeId);
        nodes[nodeId].el.classList.remove('selected');
        updateToolbarColors();
        drawConnections();
    }

    function isRectIntersectingSelectionBox(boxRect, elementRect) {
        return !(boxRect.right < elementRect.left || boxRect.left > elementRect.right || boxRect.bottom < elementRect.top || boxRect.top > elementRect.bottom);
    }

    function syncMarqueeSelection(boxRect) {
        const nextNodeIds = new Set();
        const nextTableIds = new Set();

        Object.values(nodes).forEach(node => {
            if (node.el.style.display === 'none') return;
            if (isRectIntersectingSelectionBox(boxRect, node.el.getBoundingClientRect())) nextNodeIds.add(node.id);
        });

        Object.values(tables).forEach(table => {
            if (table.el.style.display === 'none') return;
            if (isRectIntersectingSelectionBox(boxRect, table.el.getBoundingClientRect())) nextTableIds.add(table.id);
        });

        Array.from(selectedNodes).forEach(nodeId => {
            if (nextNodeIds.has(nodeId) || !nodes[nodeId]) return;
            selectedNodes.delete(nodeId);
            nodes[nodeId].el.classList.remove('selected');
        });

        nextNodeIds.forEach(nodeId => {
            if (selectedNodes.has(nodeId) || !nodes[nodeId]) return;
            selectedNodes.add(nodeId);
            nodes[nodeId].el.classList.add('selected');
        });

        Array.from(selectedTableIds).forEach(tableId => {
            if (nextTableIds.has(tableId) || !tables[tableId]) return;
            selectedTableIds.delete(tableId);
            tables[tableId].el.classList.remove('selected');
        });

        nextTableIds.forEach(tableId => {
            if (selectedTableIds.has(tableId) || !tables[tableId]) return;
            selectedTableIds.add(tableId);
            tables[tableId].el.classList.add('selected');
        });

        if (activeTableContext.tableId && !selectedTableIds.has(activeTableContext.tableId)) {
            activeTableContext = getDefaultActiveTableContext();
            activeTableAdditionalCellContexts = [];
        }
        syncActiveTableSelectionUI();
        updateToolbarColors();
    }

    // ===== Smart alignment guides + grid snap =====

    function getSelectionSnapBounds() {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        let found = false;
        getDraggedNodeIds().forEach(id => {
            const node = nodes[id];
            if (!node) return;
            const size = getElementRenderSize(node.el);
            const w = size.w || 0, h = size.h || 0;
            minX = Math.min(minX, node.x); minY = Math.min(minY, node.y);
            maxX = Math.max(maxX, node.x + w); maxY = Math.max(maxY, node.y + h);
            found = true;
        });
        getDraggedTableIds().forEach(id => {
            const table = tables[id];
            if (!table) return;
            const size = getElementRenderSize(table.el);
            const w = size.w || 0, h = size.h || 0;
            minX = Math.min(minX, table.x); minY = Math.min(minY, table.y);
            maxX = Math.max(maxX, table.x + w); maxY = Math.max(maxY, table.y + h);
            found = true;
        });
        if (!found) return null;
        return { left: minX, top: minY, right: maxX, bottom: maxY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
    }

    function computeSnapGuides(rawDx, rawDy) {
        const bounds = getSelectionSnapBounds();
        if (!bounds) return { dx: rawDx, dy: rawDy };

        let dx = rawDx, dy = rawDy;
        if (isSnapToGridEnabled()) {
            const nextLeft = bounds.left + dx;
            dx += Math.round(nextLeft / SNAP_GRID_SIZE) * SNAP_GRID_SIZE - nextLeft;
            const nextTop = bounds.top + dy;
            dy += Math.round(nextTop / SNAP_GRID_SIZE) * SNAP_GRID_SIZE - nextTop;
        }

        return { dx, dy };
    }

    function moveDraggedSelection(dx, dy) {
        let movedNode = false;
        let movedTable = false;

        getDraggedNodeIds().forEach(id => {
            const node = nodes[id];
            if (!node) return;
            setNodePosition(node, node.x + dx, node.y + dy);
            movedNode = true;
        });

        getDraggedTableIds().forEach(id => {
            const table = tables[id];
            if (!table) return;
            setTablePosition(table, table.x + dx, table.y + dy);
            movedTable = true;
        });

        if (movedNode || movedTable) {
            drawConnections();
            if (movedNode && typeof updateQuickAddHandles === 'function') updateQuickAddHandles();
        }
    }

    function startCanvasPanFromPointer(e) {
        commitActiveInlineEditors(e.target);
        e.preventDefault();
        pendingNodeEditId = null;
        pendingTableEditContext = null;
        clearTextSelection();
        setCanvasSelectionSuppressed(true);
        currentMode = 'PAN';
        lastPoint = { x: e.clientX, y: e.clientY };
        hasPanned = false;
        trackActivePointer(e);
        try {
            viewport.setPointerCapture(e.pointerId);
        } catch (err) {}
        if (isConnectMode) toggleConnectMode();
        selectionBoxUI.style.display = 'none';
        if (isSpacePressed) viewport.classList.add('is-panning');
    }

    viewport.addEventListener('pointerdown', (e) => {
        hideContextMenu();
        hideSaveMenu();
        hideAlignMenu();
        blurCanvasSearchInput();
        const isMiddleClick = e.button === 1;
        const isSpacePan = isSpacePressed && e.button === 0;
        if (!isMiddleClick && !isSpacePan) {
            if (e.target.closest('.node') || e.target.closest('.canvas-table') || e.target.closest(CONNECTION_HIT_SELECTOR) || e.target.closest('#toolbarStack') || e.target === connectionLabelEditor) return;
        }
        commitActiveInlineEditors(e.target);
        e.preventDefault();
        pendingNodeEditId = null;
        pendingTableEditContext = null;
        clearTextSelection();
        setCanvasSelectionSuppressed(true);
        trackActivePointer(e);
        try {
            viewport.setPointerCapture(e.pointerId);
        } catch (err) {}
        queueLongPressContextMenu(e);
        if (beginTouchGesture()) {
            return;
        }
        if (e.button === 2 || isMiddleClick || isSpacePan || activePointers.size >= 2) {
            currentMode = 'PAN'; lastPoint = { x: e.clientX, y: e.clientY }; hasPanned = false;
            if (isConnectMode) toggleConnectMode();
            selectionBoxUI.style.display = 'none';
            if (isSpacePan) viewport.classList.add('is-panning');
        } else if (e.button === 0 && !isConnectMode) {
            currentMode = 'SELECT'; clearSelection(); startPoint = { x: e.clientX, y: e.clientY };
            selectionBoxUI.style.left = `${startPoint.x}px`; selectionBoxUI.style.top = `${startPoint.y}px`;
            selectionBoxUI.style.width = `0px`; selectionBoxUI.style.height = `0px`; selectionBoxUI.style.display = 'block';
        }
    });

    function handleNodePointerDown(e) {
        if (e.target.closest('.label') && e.target.closest('.label').isContentEditable) return;
        if (e.button === 2) return;
        blurCanvasSearchInput();
        if (e.button === 1 || (isSpacePressed && e.button === 0)) {
            startCanvasPanFromPointer(e);
            return;
        }
        if (!e.currentTarget.classList.contains('editing') && (e.target.closest('input[type="checkbox"]') || e.target.closest('a'))) {
            setCanvasSelectionSuppressed(false);
            return;
        }
        const nodeId = e.currentTarget.id;
        const node = nodes[nodeId];
        if (!node) return;
        const isShortcutConnectMode = isTemporaryConnectShortcut(e);
        const isConnectionDrag = isConnectMode || isShortcutConnectMode;
        const clickedGroupChrome = e.target.closest('.node-resize-handle') || e.target.closest('.collapse-btn') || e.target.closest('.label');
        if (!isConnectionDrag && isGroupNode(node) && !clickedGroupChrome) {
            const connectionIndex = getConnectionIndexAtClientPosition(e.clientX, e.clientY, e.currentTarget);
            if (Number.isInteger(connectionIndex)) {
                setCanvasSelectionSuppressed(false);
                handleConnectionPointerDown(e, connectionIndex);
                return;
            }
        }
        commitActiveInlineEditors(e.target);
        e.preventDefault();
        clearTextSelection();
        setCanvasSelectionSuppressed(true);
        if (e.pointerType === 'touch') {
            trackActivePointer(e);
            e.currentTarget.setPointerCapture(e.pointerId);
            queueLongPressContextMenu(e);
            if (beginTouchGesture()) return;
        }
        const isNodeSelected = selectedNodes.has(nodeId);
        const wasOnlySelectedNode = selectedNodes.size === 1 && selectedNodes.has(nodeId) && selectedTableIds.size === 0;
        isDragging = false;
        pendingNodeEditId = null;
        pendingTableEditContext = null;
        const isModifierSelect = e.shiftKey || e.ctrlKey || e.metaKey;
        if (isConnectionDrag && node.type === 'floatingText') {
            if (!wasOnlySelectedNode) {
                clearSelection();
                addToSelection(nodeId);
            }
            setCanvasSelectionSuppressed(false);
            currentMode = 'IDLE';
            return;
        }
        if (isConnectionDrag) {
            clearSelection();
            addToSelection(nodeId);
            currentMode = 'CONNECT_DRAG';
            setConnectPreview(nodeId, e.clientX, e.clientY);
            e.currentTarget.setPointerCapture(e.pointerId);
        } else {
            if (isModifierSelect) {
                if (isNodeSelected && (e.ctrlKey || e.metaKey)) removeFromSelection(nodeId);
                else addToSelection(nodeId);
                setCanvasSelectionSuppressed(false);
                currentMode = 'IDLE';
                return;
            }
            if (!isNodeSelected) {
                clearSelection();
                addToSelection(nodeId);
            } else if (wasOnlySelectedNode) {
                pendingNodeEditId = nodeId;
            }
            currentMode = 'DRAG_NODE';
            dragStartNodePosition = (selectedNodes.size === 1 && selectedTableIds.size === 0)
                ? { x: nodes[Array.from(selectedNodes)[0]]?.x, y: nodes[Array.from(selectedNodes)[0]]?.y }
                : null;
            beginDragTracking(e);
            e.currentTarget.setPointerCapture(e.pointerId);
        }
    }

    window.addEventListener('pointermove', (e) => {
        updateTrackedPointer(e);
        updateLongPressFromMove(e);
        if (currentMode === 'IDLE' && activePointers.size === 0 && !activeToolbarDrag) {
            return;
        }
        if (currentMode === 'GESTURE') {
            updateTouchGesture();
            return;
        }
        if (activeToolbarDrag && activeToolbarDrag.pointerId === e.pointerId) {
            activeToolbarDrag.lastX = e.clientX;
            activeToolbarDrag.lastY = e.clientY;
            const didExceedThreshold = Math.hypot(e.clientX - activeToolbarDrag.startX, e.clientY - activeToolbarDrag.startY) > 8;
            if (didExceedThreshold && !activeToolbarDrag.hasDragged) {
                activeToolbarDrag.hasDragged = true;
                suppressNextToolbarCreateAction = true;
                clearTextSelection();
                setCanvasSelectionSuppressed(true);
                activeToolbarDrag.previewEl = createToolbarDragPreview(activeToolbarDrag.buttonEl);
            }
            if (activeToolbarDrag.hasDragged) {
                positionToolbarDragPreview(e.clientX, e.clientY);
            }
        } else if (currentMode === 'PAN' && activePointers.has(e.pointerId)) {
            clearDeleteDropZoneState();
            clearTextSelection();
            const dx = e.clientX - lastPoint.x; const dy = e.clientY - lastPoint.y;
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
                hasPanned = true;
                cancelDeferredContextMenu();
            }
            panX += dx; panY += dy; updateTransform(); lastPoint = { x: e.clientX, y: e.clientY };
        } else if (currentMode === 'SELECT') {
            clearDeleteDropZoneState();
            clearTextSelection();
            selectionBoxUI.style.left = `${Math.min(startPoint.x, e.clientX)}px`;
            selectionBoxUI.style.top = `${Math.min(startPoint.y, e.clientY)}px`;
            selectionBoxUI.style.width = `${Math.abs(e.clientX - startPoint.x)}px`;
            selectionBoxUI.style.height = `${Math.abs(e.clientY - startPoint.y)}px`;
            syncMarqueeSelection(selectionBoxUI.getBoundingClientRect());
        } else if (currentMode === 'DRAG_NODE') {
            applyDragMovement(e);
            if (isDragging) updateDeleteDropZoneState(true, isPointOverDeleteBar(e.clientX, e.clientY));
        } else if (currentMode === 'RESIZE_NODE' && activeNodeResize?.pointerId === e.pointerId) {
            clearDeleteDropZoneState();
            let nextWidth = activeNodeResize.startWidth + ((e.clientX - activeNodeResize.startClientX) / zoom);
            let nextHeight = activeNodeResize.startHeight + ((e.clientY - activeNodeResize.startClientY) / zoom);

            const snapEnabled = typeof isSnapToGridEnabled === 'function' ? isSnapToGridEnabled() : false;
            if (snapEnabled) {
                nextWidth = Math.round(nextWidth / SNAP_GRID_SIZE) * SNAP_GRID_SIZE;
                nextHeight = Math.round(nextHeight / SNAP_GRID_SIZE) * SNAP_GRID_SIZE;
            }

            if (e.shiftKey && activeNodeResize.startWidth > 0 && activeNodeResize.startHeight > 0) {
                const aspect = activeNodeResize.startWidth / activeNodeResize.startHeight;
                nextHeight = nextWidth / aspect;
            }

            const didResize = setNodeSize(activeNodeResize.nodeId, nextWidth, nextHeight, { autosave: false });
            if (didResize) {
                activeNodeResize.didResize = true;
                isDragging = true;
                clearTextSelection();
            }
        } else if (currentMode === 'DRAG_TABLE') {
            applyDragMovement(e);
            if (isDragging) updateDeleteDropZoneState(true, isPointOverDeleteBar(e.clientX, e.clientY));
        } else if (currentMode === 'DRAG_TABLE_STRUCTURE') {
            clearDeleteDropZoneState();
            if (Math.abs(e.clientX - lastPoint.x) > 2 || Math.abs(e.clientY - lastPoint.y) > 2) {
                isDragging = true;
                clearTextSelection();
            }
            updateTableStructureDrag(e.clientX, e.clientY);
        } else if (currentMode === 'CONNECT_DRAG' && connectPreview) {
            clearDeleteDropZoneState();
            connectPreview.clientX = e.clientX;
            connectPreview.clientY = e.clientY;
            drawConnections();
        } else {
            clearDeleteDropZoneState();
        }
    });

    window.addEventListener('pointerup', (e) => {
        if (finishToolbarItemDrag(e)) return;
        if (e.button === 2) flushDeferredContextMenu();
        cancelLongPress(e.pointerId);
        const completedGesture = currentMode === 'GESTURE';
        activePointers.delete(e.pointerId);
        if (completedGesture) {
            endTouchGesture();
            clearTextSelection();
            return;
        }
        const completedMode = currentMode;
        let enteredEditing = false;
        const didDropOnDeleteBar = isDragging && (completedMode === 'DRAG_NODE' || completedMode === 'DRAG_TABLE') && isPointOverDeleteBar(e.clientX, e.clientY);
        clearDeleteDropZoneState();
        if (completedMode === 'SELECT') selectionBoxUI.style.display = 'none';
        if (completedMode === 'PAN') viewport.classList.remove('is-panning');
        if (completedMode === 'DRAG_NODE' && !isDragging && pendingNodeEditId && selectedNodes.size === 1 && selectedNodes.has(pendingNodeEditId) && selectedTableIds.size === 0) {
            setCanvasSelectionSuppressed(false);
            enteredEditing = beginNodeLabelEditing(pendingNodeEditId);
        }
        if (completedMode === 'DRAG_NODE' && isDragging) {
            if (didDropOnDeleteBar) {
                deleteSelection();
            } else {
                const draggedNodeId = selectedNodes.size === 1 && selectedTableIds.size === 0 ? Array.from(selectedNodes)[0] : null;
                const droppedOnNodeId = draggedNodeId ? getDroppedOnNodeId(draggedNodeId) : null;
                if (droppedOnNodeId && !isGroupNode(droppedOnNodeId)) {
                    swapNodePositionsAndConnections(draggedNodeId, droppedOnNodeId, dragStartNodePosition);
                    drawConnections();
                }
                syncAllNodeGroupMembership({ autosave: false });
                const didSplitConnection = draggedNodeId && !droppedOnNodeId ? splitConnectionAtDroppedNode(draggedNodeId) : false;
                if (!didSplitConnection || droppedOnNodeId) saveHistoryState();
            }
            if (typeof updateQuickAddHandles === 'function') updateQuickAddHandles();
        }
        if (completedMode === 'RESIZE_NODE' && activeNodeResize?.pointerId === e.pointerId) {
            if (activeNodeResize.didResize) {
                syncAllNodeGroupMembership({ autosave: false });
                saveHistoryState();
            }
            activeNodeResize = null;
            isDragging = false;
            if (typeof updateQuickAddHandles === 'function') updateQuickAddHandles();
        }
        if (completedMode === 'DRAG_TABLE' && !isDragging && pendingTableEditContext && selectedNodes.size === 0 && selectedConnectionIndexes.size === 0 && selectedTableIds.size === 1 && selectedTableIds.has(pendingTableEditContext.tableId)) {
            const focusCell = getTableCellByContext(pendingTableEditContext.tableId, pendingTableEditContext);
            if (focusCell) {
                setCanvasSelectionSuppressed(false);
                enteredEditing = beginTableEditing(pendingTableEditContext.tableId, focusCell);
            }
        }
        if (completedMode === 'DRAG_TABLE' && isDragging) {
            if (didDropOnDeleteBar) deleteSelection();
            else saveHistoryState();
        }
        if (completedMode === 'DRAG_TABLE_STRUCTURE') {
            const didReorder = finishTableStructureDrag(e.clientX, e.clientY);
            if (didReorder) saveHistoryState();
        }
        pendingNodeEditId = null;
        pendingTableEditContext = null;
        if (completedMode === 'CONNECT_DRAG' && connectPreview) {
            const targetEl = document.elementFromPoint(e.clientX, e.clientY)?.closest('.node, .canvas-table');
            const fromId = connectPreview.fromId;
            const createdConnectionIndex = connections.length;
            clearConnectPreview();
            if (targetEl && tryCreateConnection(fromId, targetEl.id)) {
                selectConnection(createdConnectionIndex);
            }
        }
        if (activePointers.size === 0) {
            currentMode = 'IDLE';
            resetDragTracking();
            setCanvasSelectionSuppressed(false);
            if (!enteredEditing && completedMode !== 'IDLE') clearTextSelection();
        }
    });

    // Shared teardown for pointercancel / window blur: an OS interruption
    // must not leave a mode active with no button held (ghost dragging on
    // the next hover). Movement already applied is committed like a
    // pointerup minus delete/swap/edit side effects.
    function teardownInterruptedDragState() {
        const mode = currentMode;
        const shouldCommitMove = isDragging && (mode === 'DRAG_NODE' || mode === 'DRAG_TABLE');
        const shouldCommitResize = mode === 'RESIZE_NODE' && activeNodeResize?.didResize;
        if (shouldCommitMove || shouldCommitResize) {
            if (typeof syncAllNodeGroupMembership === 'function') {
                syncAllNodeGroupMembership({ autosave: false });
            }
            saveHistoryState();
        }
        if (mode === 'SELECT') selectionBoxUI.style.display = 'none';
        if (mode === 'PAN') viewport.classList.remove('is-panning');
        if (mode === 'CONNECT_DRAG') clearConnectPreview();
        if (mode === 'DRAG_TABLE_STRUCTURE' && typeof finishTableStructureDrag === 'function') {
            // Just drop the preview/rows state without a history commit;
            // finishTableStructureDrag on pointerup handles real drops.
            if (typeof cancelTableStructureDrag === 'function') cancelTableStructureDrag();
        }
        activeNodeResize = null;
        currentMode = 'IDLE';
        isDragging = false;
        pendingNodeEditId = null;
        pendingTableEditContext = null;
        resetDragTracking();
        activePointers.clear();
        setCanvasSelectionSuppressed(false);
        clearDeleteDropZoneState();
    }

    window.addEventListener('pointercancel', (e) => {
        cancelLongPress(e.pointerId);
        finishToolbarItemDrag(e, { cancelled: true });
        if (currentMode === 'GESTURE') {
            activePointers.delete(e.pointerId);
            endTouchGesture();
            clearDeleteDropZoneState();
            return;
        }
        teardownInterruptedDragState();
    });

    function openContextMenuAtTarget(target, clientX, clientY) {
        const targetEl = target instanceof Element ? target : document.body;
        if (targetEl === connectionLabelEditor) return false;
        commitActiveInlineEditors(targetEl);
        if (hasPanned) return false;
        hideSaveMenu();
        hideAlignMenu();
        hideLayoutMenu();
        if (targetEl.closest('#toolbarStack')) return false;
        const editingLabel = targetEl.closest('.label');
        pendingContextTextCopy = editingLabel && editingLabel.isContentEditable ? getSelectedEditingText() : '';
        const connectionEl = targetEl.closest(CONNECTION_HIT_SELECTOR);
        if (connectionEl && !editingLabel) {
            const connectionIndex = Number(connectionEl.dataset.connectionIndex);
            if (!selectedConnectionIndexes.has(connectionIndex)) selectConnection(connectionIndex);
        }
        const nodeDiv = targetEl.closest('.node');
        const tableDiv = targetEl.closest('.canvas-table');
        const tableCell = targetEl.closest('.canvas-table th, .canvas-table td');
        const tableStructureHandle = targetEl.closest('.canvas-table .table-structure-handle');
        if (nodeDiv && !selectedNodes.has(nodeDiv.id) && !(editingLabel && editingLabel.isContentEditable)) {
            clearSelection(); addToSelection(nodeDiv.id);
        }
        if (tableDiv && !selectedTableIds.has(tableDiv.id)) {
            clearSelection(); addTableToSelection(tableDiv.id);
        }
        contextMenuNodeId = nodeDiv && !(editingLabel && editingLabel.isContentEditable) ? nodeDiv.id : null;
        contextMenuTableId = tableDiv ? tableDiv.id : null;
        if (tableDiv) {
            const tableScope = tableStructureHandle
                ? getTableStructureScope(tableStructureHandle)
                : tableCell
                    ? 'cell'
                    : 'table';
            const contextCell = tableStructureHandle
                ? getTableStructureSelectionCell(tableDiv.id, tableStructureHandle)
                : tableCell;
            setActiveTableContext(tableDiv.id, contextCell, { scope: tableScope });
        }
        updateContextMenuState(contextMenuNodeId, contextMenuTableId);
        contextMenu.style.display = 'flex'; let x = clientX, y = clientY;
        const menuWidth = contextMenu.offsetWidth;
        const menuHeight = contextMenu.offsetHeight;
        x = Math.max(12, Math.min(x, window.innerWidth - menuWidth - 12));
        y = Math.max(12, Math.min(y, window.innerHeight - menuHeight - 12));
        contextMenu.style.left = `${x}px`; contextMenu.style.top = `${y}px`;
        return true;
    }

    function cancelDeferredContextMenu() {
        if (pendingRightMenuTimer !== null) {
            window.clearTimeout(pendingRightMenuTimer);
            pendingRightMenuTimer = null;
        }
        pendingRightMenuState = null;
    }

    function flushDeferredContextMenu() {
        if (pendingRightMenuTimer !== null) {
            window.clearTimeout(pendingRightMenuTimer);
            pendingRightMenuTimer = null;
        }
        const state = pendingRightMenuState;
        pendingRightMenuState = null;
        if (!state || hasPanned) return;
        hasPanned = false;
        openContextMenuAtTarget(state.targetEl, state.x, state.y);
    }

    function isCanvasPanTarget(targetEl) {
        return targetEl instanceof Element &&
            !targetEl.closest('.node') &&
            !targetEl.closest('.canvas-table') &&
            !targetEl.closest(CONNECTION_HIT_SELECTOR) &&
            !targetEl.closest('#toolbarStack') &&
            !targetEl.closest('.menu-panel') &&
            targetEl !== connectionLabelEditor;
    }

    function deferCanvasContextMenu(targetEl, clientX, clientY) {
        cancelDeferredContextMenu();
        pendingRightMenuState = { targetEl, x: clientX, y: clientY };
        pendingRightMenuTimer = window.setTimeout(() => {
            pendingRightMenuTimer = null;
            const state = pendingRightMenuState;
            pendingRightMenuState = null;
            if (!state || hasPanned) return;
            hasPanned = false;
            openContextMenuAtTarget(state.targetEl, state.x, state.y);
        }, 150);
    }

    window.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (isCanvasPanTarget(e.target)) {
            deferCanvasContextMenu(e.target, e.clientX, e.clientY);
            return;
        }
        hasPanned = false;
        openContextMenuAtTarget(e.target, e.clientX, e.clientY);
    });

    function hideContextMenu() {
        contextMenuNodeId = null;
        contextMenuTableId = null;
        updateContextMenuState(null, null);
        contextMenu.style.display = 'none';
    }

    window.addEventListener('pointerdown', (e) => {
        const isSaveMenuTarget = e.target.closest('#saveMenuPanel') || e.target.closest('#saveMenuBtn');
        const isAlignMenuTarget = e.target.closest('#alignMenuPanel') || e.target.closest('#alignMenuBtn');
        const isLayoutMenuTarget = e.target.closest('#layoutMenuPanel') || e.target.closest('#layoutMenuBtn');
        if (!isSaveMenuTarget) hideSaveMenu();
        if (!isAlignMenuTarget) hideAlignMenu();
        if (!isLayoutMenuTarget) hideLayoutMenu();
    });

    function clearTextSelection() {
        // Called on every drag/pan move; skip the no-op removeAllRanges so it
        // doesn't fire a selectionchange per pointer event.
        const selection = window.getSelection();
        if (selection && selection.rangeCount) selection.removeAllRanges();
    }

    function setCanvasSelectionSuppressed(isSuppressed) {
        document.body.classList.toggle('canvas-interacting', isSuppressed);
    }

    function getActiveEditingLabel() {
        return document.querySelector('.node.editing .label[contenteditable="true"]');
    }

    function getSelectedEditingText() {
        const activeEditingLabel = getActiveEditingLabel();
        const selection = window.getSelection();
        if (!activeEditingLabel || !selection || selection.rangeCount === 0 || selection.isCollapsed) return '';
        const range = selection.getRangeAt(0);
        if (!activeEditingLabel.contains(range.commonAncestorContainer)) return '';
        return selection.toString();
    }

    function stopEditingLabel(labelEl) {
        if (!labelEl || !labelEl.classList.contains('label') || !labelEl.isContentEditable) return;
        labelEl.blur();
    }

    if (connectionLabelEditor) {
        connectionLabelEditor.addEventListener('input', () => {
            sizeConnectionLabelEditor();
        });
        connectionLabelEditor.addEventListener('blur', () => {
            finishConnectionLabelEditing(true, true);
        });
        connectionLabelEditor.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
                e.preventDefault();
                finishConnectionLabelEditing(true, true);
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                finishConnectionLabelEditing(false, false);
            }
        });
    }

    function preventToolbarButtonFocusLoss(toolbarEl) {
        if (!toolbarEl) return;
        const handleToolbarPointerLikeDown = (e) => {
            if (e.target.closest('button')) e.preventDefault();
        };
        toolbarEl.addEventListener('pointerdown', handleToolbarPointerLikeDown);
        toolbarEl.addEventListener('mousedown', handleToolbarPointerLikeDown);
    }

    preventToolbarButtonFocusLoss(formatTools);
    preventToolbarButtonFocusLoss(tableTools);

    if (richImageInput) {
        richImageInput.addEventListener('change', (e) => {
            const file = e.target.files?.[0];
            const nodeId = pendingRichTextImageNodeId;
            pendingRichTextImageNodeId = null;
            if (!file || !nodeId || !nodes[nodeId]) {
                e.target.value = '';
                updateRichTextToolbarVisibility();
                return;
            }
            const reader = new FileReader();
            reader.onload = () => {
                if (!nodes[nodeId]) {
                    e.target.value = '';
                    updateRichTextToolbarVisibility();
                    return;
                }
                beginNodeLabelEditing(nodeId);
                insertRichTextHTML(`<img src="${escapeHTML(String(reader.result || ''))}" alt="${escapeHTML(file.name)}">`);
                e.target.value = '';
            };
            reader.readAsDataURL(file);
        });
    }

    window.addEventListener('keydown', (e) => {
        const isCmd = e.ctrlKey || e.metaKey;
        const key = e.key.toLowerCase();
        const keyTarget = e.target instanceof HTMLElement ? e.target : null;
        const isEditingLabel = keyTarget?.classList.contains('label') && keyTarget.isContentEditable;
        const isEditingTableCell = Boolean(keyTarget?.closest('.canvas-table.editing') && keyTarget.isContentEditable);
        const isEditingConnectionLabel = keyTarget === connectionLabelEditor;
        const isDuplicateShortcut = isCmd && key === 'd';

        if (isEditingConnectionLabel) {
            if (e.key === 'Escape') {
                e.preventDefault();
                finishConnectionLabelEditing(false, false);
            }
            return;
        }
        if (keyTarget?.matches('input, textarea, select')) {
            return;
        }
        if (isEditingTableCell) {
            if (e.key === 'Escape') {
                e.preventDefault();
                finishTableEditing(true, true);
            }
            return;
        }
        if (isEditingLabel && isDuplicateShortcut) {
            e.preventDefault();
            triggerAction('duplicate');
            return;
        }
        if (isEditingLabel && e.key !== 'Escape') return;
        if (isEditingLabel) {
            e.preventDefault();
            stopEditingLabel(keyTarget);
            return;
        }

        if (e.code === 'Space' && !e.repeat && !isEditingLabel && !isEditingTableCell && !isEditingConnectionLabel && !keyTarget?.matches('input, textarea, select')) {
            e.preventDefault();
            isSpacePressed = true;
            viewport.classList.add('space-panning');
            return;
        }

        if (e.key === 'Escape') {
            hideContextMenu();
            hideSaveMenu();
            hideAlignMenu();
            hideLayoutMenu();
            if (isConnectMode) toggleConnectMode();
            clearSelection();
            return;
        }

        const canStartTableKeyboardEditing = !isCmd
            && !e.altKey
            && editingTableId === null
            && selectedNodes.size === 0
            && selectedConnectionIndexes.size === 0
            && selectedTableIds.size === 1
            && Boolean(activeTableContext.tableId)
            && (!keyTarget || !keyTarget.matches('input, textarea, select, button'));
        if (canStartTableKeyboardEditing) {
            const tableScopeContext = getActiveTableScopeSelectionContext();
            if (e.key === 'Enter' || e.key === 'F2') {
                e.preventDefault();
                beginTableKeyboardEditing();
                return;
            }
            if (e.key === 'Backspace' || e.key === 'Delete') {
                e.preventDefault();
                if (
                    tableScopeContext
                    && getResolvedTableScopeCells(tableScopeContext.tableId, tableScopeContext).length > 1
                ) {
                    clearTableScopeContents(tableScopeContext.tableId, tableScopeContext, { recordHistory: true });
                    return;
                }
                beginTableKeyboardEditing('', { replaceContents: true });
                return;
            }
            if (e.key.length === 1) {
                e.preventDefault();
                beginTableKeyboardEditing(e.key, { replaceContents: true });
                return;
            }
        }

        const isRedoShortcut = (isCmd && key === 'y') || (isCmd && e.shiftKey && key === 'z');
        if (e.key === 'Enter' && selectedNodes.size === 0 && getSingleSelectedConnectionIndex() !== null) {
            e.preventDefault();
            beginConnectionLabelEditing(getSingleSelectedConnectionIndex());
            return;
        }
        if (isCmd && !e.shiftKey && key === 'z') { e.preventDefault(); undoHistory(); return; }
        if (isRedoShortcut) { e.preventDefault(); redoHistory(); return; }
        if ((e.key === 'Delete' || e.key === 'Backspace') && e.shiftKey) {
            e.preventDefault();
            deleteSelectedNodeConnections();
        } else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelection(); }
        if (isCmd && key === 'c') { e.preventDefault(); triggerAction('copy'); }
        if (isCmd && key === 'x') { e.preventDefault(); triggerAction('cut'); }
        if (isCmd && key === 'v') {
            if (getActiveTableScopeSelectionContext()) return;
            e.preventDefault();
            triggerAction('paste');
        }
        if (isDuplicateShortcut) { e.preventDefault(); triggerAction('duplicate'); }
        if (isCmd && key === 'a') { e.preventDefault(); selectAllCanvasItems(); }
        if (isCmd && key === 'f') { e.preventDefault(); openCanvasSearch(); return; }
        if (isCmd && key === 's') { e.preventDefault(); exportJSON(); return; }
        if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(key)) {
            const hasSelection = selectedNodes.size > 0 || selectedTableIds.size > 0;
            if (hasSelection) {
                e.preventDefault();
                var snapEnabled = isSnapToGridEnabled ? isSnapToGridEnabled() : false;
                var step = snapEnabled
                    ? (e.shiftKey ? SNAP_GRID_SIZE * 3 : SNAP_GRID_SIZE)
                    : (e.shiftKey ? 10 : 1);
                var dx = 0, dy = 0;
                if (key === 'arrowleft') dx = -step;
                if (key === 'arrowright') dx = step;
                if (key === 'arrowup') dy = -step;
                if (key === 'arrowdown') dy = step;

                // History is recorded when the burst ENDS (finalizeNudgeMove
                // on keyup / debounce), not before the first step — saving
                // beforehand snapshot the pre-move state and made undo
                // overshoot past it.
                nudgeHistoryPending = true;
                if (nudgeHistoryClearTimer) {
                    clearTimeout(nudgeHistoryClearTimer);
                }
                nudgeHistoryClearTimer = setTimeout(function () {
                    finalizeNudgeMove();
                }, 500);

                // Expand groups/collapsed descendants like a mouse drag, so
                // nudging a group moves its children with it.
                getDraggedNodeIds().forEach(function (id) {
                    var node = nodes[id];
                    if (!node) return;
                    var newX = node.x + dx;
                    var newY = node.y + dy;
                    if (snapEnabled) {
                        if (dx > 0) newX = (Math.floor(node.x / SNAP_GRID_SIZE) * SNAP_GRID_SIZE) + step;
                        else if (dx < 0) newX = (Math.ceil(node.x / SNAP_GRID_SIZE) * SNAP_GRID_SIZE) - step;
                        if (dy > 0) newY = (Math.floor(node.y / SNAP_GRID_SIZE) * SNAP_GRID_SIZE) + step;
                        else if (dy < 0) newY = (Math.ceil(node.y / SNAP_GRID_SIZE) * SNAP_GRID_SIZE) - step;
                    }
                    setNodePosition(node, newX, newY);
                });
                selectedTableIds.forEach(function (id) {
                    var table = tables[id];
                    if (!table) return;
                    var newX = table.x + dx;
                    var newY = table.y + dy;
                    if (snapEnabled) {
                        if (dx > 0) newX = (Math.floor(table.x / SNAP_GRID_SIZE) * SNAP_GRID_SIZE) + step;
                        else if (dx < 0) newX = (Math.ceil(table.x / SNAP_GRID_SIZE) * SNAP_GRID_SIZE) - step;
                        if (dy > 0) newY = (Math.floor(table.y / SNAP_GRID_SIZE) * SNAP_GRID_SIZE) + step;
                        else if (dy < 0) newY = (Math.ceil(table.y / SNAP_GRID_SIZE) * SNAP_GRID_SIZE) - step;
                    }
                    setTablePosition(table, newX, newY);
                });
                drawConnections();
                if (typeof updateQuickAddHandles === 'function') updateQuickAddHandles();
                scheduleAutosave();
            }
        }
    });

    window.addEventListener('keyup', function (e) {
        if (e.code === 'Space') {
            isSpacePressed = false;
            viewport.classList.remove('space-panning', 'is-panning');
        }
        if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(e.key.toLowerCase())) {
            finalizeNudgeMove();
        }
    });

    window.addEventListener('blur', () => {
        isSpacePressed = false;
        viewport.classList.remove('space-panning', 'is-panning');
        teardownInterruptedDragState();
    });

    window.addEventListener('paste', (e) => {
        if (editingTableId !== null) return;
        const keyTarget = e.target instanceof HTMLElement ? e.target : null;
        if (keyTarget?.matches('input, textarea, select') || keyTarget?.isContentEditable) return;

        // 1. Handle image paste from clipboard directly onto canvas
        const items = e.clipboardData?.items;
        if (items) {
            for (let i = 0; i < items.length; i++) {
                if (items[i].type && items[i].type.startsWith('image/')) {
                    const file = items[i].getAsFile();
                    if (file) {
                        e.preventDefault();
                        const reader = new FileReader();
                        reader.onload = (ev) => {
                            const dataUrl = ev.target.result;
                            const posX = Math.round((viewport.clientWidth / 2 - panX) / zoom - 100);
                            const posY = Math.round((viewport.clientHeight / 2 - panY) / zoom - 75);
                            const nodeId = createNode('process', null, posX, posY, '', '#ffffff', '#0f172a', false);
                            if (nodes[nodeId]) {
                                const labelEl = nodes[nodeId].el.querySelector('.label');
                                if (labelEl) {
                                    labelEl.innerHTML = `<img src="${dataUrl}" style="max-width:280px;max-height:200px;border-radius:6px;display:block;margin:0 auto;" alt="Pasted Image">`;
                                    commitNodeLabel(labelEl, { autosave: false, recordHistory: false });
                                }
                                clearSelection();
                                selectedNodes.add(nodeId);
                                nodes[nodeId].el.classList.add('selected');
                                invalidateCachedElementSizes();
                                drawConnections();
                                saveHistoryState();
                                showToast('Pasted image onto canvas', 'success', 2500);
                            }
                        };
                        reader.readAsDataURL(file);
                        return;
                    }
                }
            }
        }

        const context = getActiveTablePasteContext();
        if (context) {
            const clipboardText = e.clipboardData?.getData('text/plain') || '';
            if (!clipboardText) return;
            e.preventDefault();
            applyDetectedTableClipboardText(context.tableId, context, clipboardText, { recordHistory: true });
            return;
        }

        // 2. Handle pasted JSON graph payload
        const clipboardText = (e.clipboardData?.getData('text/plain') || '').trim();
        if (clipboardText.startsWith('{') && clipboardText.endsWith('}')) {
            try {
                const parsed = JSON.parse(clipboardText);
                if (parsed.nodes || parsed.connections || parsed.tables) {
                    e.preventDefault();
                    restoreGraphPayload(parsed);
                    showToast('Imported diagram from clipboard JSON', 'success', 3000);
                }
            } catch (err) {}
        }
    });

    function triggerAction(action) {
        hideContextMenu();
        const activeEditingLabel = getActiveEditingLabel();
        if (action === 'copy' && (activeEditingLabel || pendingContextTextCopy)) {
            const selectedText = getSelectedEditingText() || pendingContextTextCopy;
            pendingContextTextCopy = '';
            if (selectedText) {
                writeTextToClipboard(selectedText).catch(() => document.execCommand('copy'));
            }
            return;
        }
        pendingContextTextCopy = '';
        if (activeEditingLabel) {
            if (action === 'copy') {
                return;
            }
            if (action === 'paste') return;
        }
        if (action === 'copy' && getActiveTableScopeSelectionContext()) {
            copyActiveTableScopeSelection();
            return;
        }
        if (action === 'cut' && getActiveTableScopeSelectionContext()) {
            cutActiveTableScopeSelection();
            return;
        }
        const tablePasteContext = getActiveTablePasteContext();
        if (action === 'paste' && tablePasteContext) {
            pasteActiveTableScopeSelection(tablePasteContext);
            return;
        }
        if (action === 'copy') copySelection();
        if (action === 'cut') {
            copySelection();
            deleteSelection();
        }
        if (action === 'paste') pasteClipboard();
        if (action === 'duplicate') { copySelection(); pasteClipboard(true); }
        if (action === 'delete') deleteSelection();
    }

    function copySelection() {
        if (selectedNodes.size === 0 && selectedTableIds.size === 0) return;
        const ownedNodeIds = getOwnedSelectedNodeIds();
        clipboard.nodes = ownedNodeIds.map(id => ({
            ...serializeNode(id),
            oldId: id
        }));
        clipboard.tables = Array.from(selectedTableIds).map(id => ({
            ...serializeTable(id),
            oldId: id
        }));
        const ownedEndpointIds = [...ownedNodeIds, ...Array.from(selectedTableIds)];
        clipboard.connections = connections
            .filter(c => ownedEndpointIds.includes(c.from) && ownedEndpointIds.includes(c.to))
            .map(c => normalizeConnection(c));
    }

    function pasteClipboard(connectToOriginal = false) {
        if (!clipboard.nodes.length && !(clipboard.tables || []).length) return;
        clearSelection(); let idMapping = {};
        clipboard.nodes.forEach(n => {
            let newId = createNode(n.type, null, n.x + 40, n.y + 40, n.text, n.bgColor, n.textColor, false, n.html || '', false, n.metadata || null, n.width ?? null, n.height ?? null);
            idMapping[n.oldId] = newId; addToSelection(newId);
        });
        clipboard.nodes.forEach(n => {
            if (!n.parentGroupId || !idMapping[n.oldId] || !idMapping[n.parentGroupId]) return;
            setNodeParentGroup(idMapping[n.oldId], idMapping[n.parentGroupId], { autosave: false });
        });
        (clipboard.tables || []).forEach(table => {
            let newId = createTable(null, table.x + 40, table.y + 40, table.html || '', table.bgColor, table.textColor, false, false, table.filtersEnabled, table.filters || [], table.sortState || null);
            idMapping[table.oldId] = newId; addTableToSelection(newId);
        });
        clipboard.connections.forEach(c => connections.push(normalizeConnection({
            ...c,
            from: idMapping[c.from],
            to: idMapping[c.to]
        })));
        if (connectToOriginal) {
            clipboard.nodes.forEach(n => tryCreateConnection(n.oldId, idMapping[n.oldId], false));
        }
        updateVisibility();
        saveHistoryState();
        const pastedCount = clipboard.nodes.length + (clipboard.tables || []).length;
        showToast(`Pasted ${pastedCount} item${pastedCount === 1 ? '' : 's'}`, 'success', 2500);
    }

    function deleteSelectedNodeConnections() {
        const targetIds = new Set([...getOwnedSelectedNodeIds(), ...selectedTableIds]);
        if (targetIds.size === 0) return;
        const before = connections.length;
        connections = connections.filter(c => !targetIds.has(c.from) && !targetIds.has(c.to));
        if (connections.length < before) {
            drawConnections();
            saveHistoryState();
        }
    }

    function deleteSelection() {
        if (selectedNodes.size > 0 || selectedTableIds.size > 0) {
            if (selectedTableIds.size > 0) finishTableEditing(true, true);
            const nodeIdsToDelete = getOwnedSelectedNodeIds();
            const tableIdsToDelete = Array.from(selectedTableIds);
            const deletedCount = nodeIdsToDelete.length + tableIdsToDelete.length;
            nodeIdsToDelete.forEach(id => {
                connections = connections.filter(c => c.from !== id && c.to !== id);
                collapsedSequenceNodes.delete(id);
                collapsedDependencyNodes.delete(id);
                nodes[id]?.el.remove(); delete nodes[id];
            });
            tableIdsToDelete.forEach(id => {
                connections = connections.filter(c => c.from !== id && c.to !== id);
                tables[id]?.el.remove();
                delete tables[id];
            });
            clearSelection(); updateVisibility(); saveHistoryState();
            showToast(`Deleted ${deletedCount} item${deletedCount === 1 ? '' : 's'}`, 'info', 6000, {
                action: { label: 'Undo', onClick: () => undoHistory() }
            });
        } else if (selectedConnectionIndexes.size > 0) {
            finishConnectionLabelEditing(true, true);
            const deletedConnectionCount = selectedConnectionIndexes.size;
            Array.from(selectedConnectionIndexes).sort((a, b) => b - a).forEach(index => {
                if (connections[index]) connections.splice(index, 1);
            });
            clearSelection(); updateVisibility(); saveHistoryState();
            showToast(`Deleted ${deletedConnectionCount} connection${deletedConnectionCount === 1 ? '' : 's'}`, 'info', 6000, {
                action: { label: 'Undo', onClick: () => undoHistory() }
            });
        }
    }

    function getEdgePoint(node, targetX, targetY) {
        const size = getElementRenderSize(node.el);
        const w = size.w, h = size.h;
        const cx = node.x + w / 2, cy = node.y + h / 2;
        const dx = targetX - cx, dy = targetY - cy;
        if (dx === 0 && dy === 0) return { x: cx, y: cy };
        let t;
        if (node.type === 'decision') t = 1 / (Math.abs(dx) / (w / 2) + Math.abs(dy) / (h / 2));
        else if (node.type === 'start') t = 1 / Math.sqrt(Math.pow(dx / (w / 2), 2) + Math.pow(dy / (h / 2), 2));
        else { const tx = Math.abs(dx) > 0 ? (w / 2) / Math.abs(dx) : Infinity; const ty = Math.abs(dy) > 0 ? (h / 2) / Math.abs(dy) : Infinity; t = Math.min(tx, ty); }
        return { x: cx + dx * t, y: cy + dy * t };
    }

    function isPointInRect(point, rect) {
        return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
    }

    function getPointToSegmentDistance(point, start, end) {
        const dx = end.x - start.x;
        const dy = end.y - start.y;
        if (dx === 0 && dy === 0) return Math.hypot(point.x - start.x, point.y - start.y);
        const t = Math.max(0, Math.min(1, (((point.x - start.x) * dx) + ((point.y - start.y) * dy)) / ((dx * dx) + (dy * dy))));
        const closestPoint = { x: start.x + (dx * t), y: start.y + (dy * t) };
        return Math.hypot(point.x - closestPoint.x, point.y - closestPoint.y);
    }

    function getOrientation(a, b, c) {
        const value = ((b.y - a.y) * (c.x - b.x)) - ((b.x - a.x) * (c.y - b.y));
        if (Math.abs(value) < 0.001) return 0;
        return value > 0 ? 1 : 2;
    }

    function isPointOnSegment(point, start, end) {
        return point.x <= Math.max(start.x, end.x) + 0.001 &&
            point.x >= Math.min(start.x, end.x) - 0.001 &&
            point.y <= Math.max(start.y, end.y) + 0.001 &&
            point.y >= Math.min(start.y, end.y) - 0.001;
    }

    function doSegmentsIntersect(startA, endA, startB, endB) {
        const orientation1 = getOrientation(startA, endA, startB);
        const orientation2 = getOrientation(startA, endA, endB);
        const orientation3 = getOrientation(startB, endB, startA);
        const orientation4 = getOrientation(startB, endB, endA);

        if (orientation1 !== orientation2 && orientation3 !== orientation4) return true;
        if (orientation1 === 0 && isPointOnSegment(startB, startA, endA)) return true;
        if (orientation2 === 0 && isPointOnSegment(endB, startA, endA)) return true;
        if (orientation3 === 0 && isPointOnSegment(startA, startB, endB)) return true;
        if (orientation4 === 0 && isPointOnSegment(endA, startB, endB)) return true;
        return false;
    }

    function doesSegmentIntersectRect(start, end, rect) {
        if (isPointInRect(start, rect) || isPointInRect(end, rect)) return true;

        const topLeft = { x: rect.left, y: rect.top };
        const topRight = { x: rect.right, y: rect.top };
        const bottomRight = { x: rect.right, y: rect.bottom };
        const bottomLeft = { x: rect.left, y: rect.bottom };

        return doSegmentsIntersect(start, end, topLeft, topRight) ||
            doSegmentsIntersect(start, end, topRight, bottomRight) ||
            doSegmentsIntersect(start, end, bottomRight, bottomLeft) ||
            doSegmentsIntersect(start, end, bottomLeft, topLeft);
    }

    function getConnectionSplitCandidateIndex(nodeId) {
        const node = nodes[nodeId];
        if (!node) return null;

        const ancestorGroupIds = new Set(getNodeGroupAncestorIds(nodeId));
        const descendantIds = isGroupNode(nodeId) ? new Set(getGroupDescendantIds(nodeId)) : new Set();
        const isContainmentEndpoint = (endpointId) => {
            return ancestorGroupIds.has(endpointId) || descendantIds.has(endpointId);
        };

        const nodeSize = getElementRenderSize(node.el);
        const nodeRect = {
            left: node.x,
            top: node.y,
            right: node.x + nodeSize.w,
            bottom: node.y + nodeSize.h
        };
        const nodeCenter = {
            x: node.x + (nodeSize.w / 2),
            y: node.y + (nodeSize.h / 2)
        };
        const maxSplitDistance = Math.max(18, Math.min(nodeSize.w, nodeSize.h) * 0.5);

        let bestMatch = null;
        connections.forEach((connection, index) => {
            if (!connection || connection.from === nodeId || connection.to === nodeId) return;
            if (isContainmentEndpoint(connection.from) || isContainmentEndpoint(connection.to)) return;
            const metrics = getConnectionRenderMetrics(index);
            if (!metrics || !doesSegmentIntersectRect(metrics.start, metrics.end, nodeRect)) return;

            const distance = getPointToSegmentDistance(nodeCenter, metrics.start, metrics.end);
            if (distance > maxSplitDistance) return;
            if (!bestMatch || distance < bestMatch.distance) {
                bestMatch = { index, distance };
            }
        });

        return bestMatch ? bestMatch.index : null;
    }

    function splitConnectionAtDroppedNode(nodeId) {
        const connectionIndex = getConnectionSplitCandidateIndex(nodeId);
        if (!Number.isInteger(connectionIndex)) return false;

        const connection = connections[connectionIndex];
        if (!connection || !nodes[nodeId]) return false;

        const firstHalf = normalizeConnection({
            from: connection.from,
            to: nodeId,
            type: connection.type,
            label: connection.label
        });
        const secondHalf = normalizeConnection({
            from: nodeId,
            to: connection.to,
            type: connection.type
        });

        const hasDuplicateHalf = connections.some((candidate, index) => {
            if (!candidate || index === connectionIndex) return false;
            return (candidate.from === firstHalf.from && candidate.to === firstHalf.to) ||
                (candidate.from === secondHalf.from && candidate.to === secondHalf.to);
        });
        if (hasDuplicateHalf) return false;

        connections.splice(connectionIndex, 1, firstHalf, secondHalf);
        updateVisibility();
        saveHistoryState();
        return true;
    }

    function toggleConnectMode() {
        isConnectMode = !isConnectMode;
        connectBtn.classList.toggle('active', isConnectMode);
        connectBtn.setAttribute('aria-pressed', String(isConnectMode));
        connectBtn.title = `Connect Mode ${isConnectMode ? 'On' : 'Off'} (hold Alt to connect once)`;
        document.body.classList.toggle('connect-mode-active', isConnectMode);
        clearConnectPreview();
        clearSelection();
        if (isConnectMode) {
            showToast('Connect mode on — click one node, then another · Esc or the button to exit', 'info', 3500);
        }
    }

    function drawConnections() {
        if (connectionsRafId !== null) return;
        connectionsRafId = requestAnimationFrame(() => {
            connectionsRafId = null;
            renderConnectionsNow();
        });
    }

    // The SVG layer's own box used to be viewport-sized at the origin, so on a
    // spread-out diagram nearly every edge was overflow far outside it. Chrome
    // handled that badly: it redid layerization and raster work for the SVG on
    // every pan/zoom frame (the main cause of zoom stutter). Size the SVG to
    // cover its edges instead, with a matching viewBox so user coordinates are
    // still canvas coordinates. Bounds snap outward to SVG_BOUNDS_SNAP so
    // dragging nodes rarely changes them; overflow stays visible, so anything
    // briefly outside (e.g. the connect preview line) still draws.
    var SVG_BOUNDS_SNAP = 256;
    var SVG_BOUNDS_MARGIN = 64;
    var svgLayerBoundsKey = '';

    function updateSvgLayerBounds(minX, minY, maxX, maxY) {
        let key = '';
        let x = 0, y = 0, w = 0, h = 0;
        if (minX <= maxX && minY <= maxY) {
            x = Math.floor((minX - SVG_BOUNDS_MARGIN) / SVG_BOUNDS_SNAP) * SVG_BOUNDS_SNAP;
            y = Math.floor((minY - SVG_BOUNDS_MARGIN) / SVG_BOUNDS_SNAP) * SVG_BOUNDS_SNAP;
            w = Math.ceil((maxX + SVG_BOUNDS_MARGIN) / SVG_BOUNDS_SNAP) * SVG_BOUNDS_SNAP - x;
            h = Math.ceil((maxY + SVG_BOUNDS_MARGIN) / SVG_BOUNDS_SNAP) * SVG_BOUNDS_SNAP - y;
            key = `${x} ${y} ${w} ${h}`;
        }
        if (key === svgLayerBoundsKey) return;
        svgLayerBoundsKey = key;
        if (!key) {
            svgLayer.removeAttribute('viewBox');
            svgLayer.style.removeProperty('left');
            svgLayer.style.removeProperty('top');
            svgLayer.style.removeProperty('width');
            svgLayer.style.removeProperty('height');
            return;
        }
        svgLayer.setAttribute('viewBox', key);
        svgLayer.style.left = `${x}px`;
        svgLayer.style.top = `${y}px`;
        svgLayer.style.width = `${w}px`;
        svgLayer.style.height = `${h}px`;
    }

    function renderConnectionsNow() {
        const ns = "http://www.w3.org/2000/svg";
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        while (renderedConnectionGroups.length > connections.length) {
            const stale = renderedConnectionGroups.pop();
            if (stale) removeConnectionGroup(stale);
        }
        connections.forEach((conn, index) => {
            const metrics = getConnectionRenderMetrics(conn);
            let entry = renderedConnectionGroups[index];
            if (!metrics) {
                if (entry) {
                    removeConnectionGroup(entry);
                    renderedConnectionGroups[index] = null;
                }
                return;
            }
            if (!entry) {
                entry = createConnectionGroup(index);
                renderedConnectionGroups[index] = entry;
            }
            updateConnectionGroup(entry, conn, index, metrics);
            // Curve and elbow control points stay inside the start/end box.
            minX = Math.min(minX, metrics.start.x, metrics.end.x);
            minY = Math.min(minY, metrics.start.y, metrics.end.y);
            maxX = Math.max(maxX, metrics.start.x, metrics.end.x);
            maxY = Math.max(maxY, metrics.start.y, metrics.end.y);
        });
        updateSvgLayerBounds(minX, minY, maxX, maxY);
        syncConnectionLabelEditorPosition();
        renderConnectPreview();
        if (typeof renderMinimap === 'function') renderMinimap();
    }

    function createConnectionGroup(index) {
        const ns = "http://www.w3.org/2000/svg";
        const g = document.createElementNS(ns, "g");
        g.setAttribute("class", "connection-group");
        g.dataset.connectionIndex = String(index);
        g.addEventListener('pointerdown', (e) => {
            const idx = Number(e.currentTarget.dataset.connectionIndex);
            if (Number.isInteger(idx)) handleConnectionPointerDown(e, idx);
        });
        g.addEventListener('dblclick', (e) => {
            const idx = Number(e.currentTarget.dataset.connectionIndex);
            if (Number.isInteger(idx)) handleConnectionDoubleClick(e, idx);
        });
        const line = document.createElementNS(ns, "path");
        line.setAttribute("class", "straight-line");
        line.setAttribute("fill", "none");
        const hBox = document.createElementNS(ns, "path");
        hBox.setAttribute("class", "hit-line");
        hBox.setAttribute("fill", "none");
        hBox.setAttribute("stroke", "transparent");
        hBox.setAttribute("stroke-width", "30");
        g.appendChild(line);
        g.appendChild(hBox);
        svgLayer.appendChild(g);
        return { g, line, hBox, labelEl: null, lastLabelText: null };
    }

    function removeConnectionGroup(entry) {
        if (entry.g && entry.g.parentNode) entry.g.parentNode.removeChild(entry.g);
        if (entry.labelEl && entry.labelEl.parentNode) entry.labelEl.parentNode.removeChild(entry.labelEl);
        entry.labelEl = null;
    }

    function updateConnectionGroup(entry, conn, index, metrics) {
        entry.g.dataset.connectionIndex = String(index);
        const isSel = selectedConnectionIndexes.has(index);
        const connectionType = normalizeConnectionType(conn.type);
        const pathData = metrics.pathData || `M ${metrics.start.x} ${metrics.start.y} L ${metrics.end.x} ${metrics.end.y}`;
        const line = entry.line;
        line.setAttribute("d", pathData);
        line.setAttribute("class", `${isSel ? "straight-line selected-line" : "straight-line"}${connectionType === 'dependency' ? " dependency-line" : ""}`);
        line.setAttribute("marker-end", isSel ? "url(#arrowhead-danger)" : "url(#arrowhead)");
        const hBox = entry.hBox;
        hBox.setAttribute("d", pathData);

        const showLabel = Boolean(conn.label) && editingConnectionIndex !== index;
        if (showLabel) {
            if (!entry.labelEl) {
                const labelEl = document.createElement('div');
                labelEl.className = 'connection-label';
                labelEl.addEventListener('pointerdown', (e) => {
                    const idx = Number(e.currentTarget.dataset.connectionIndex);
                    if (Number.isInteger(idx)) handleConnectionPointerDown(e, idx);
                });
                labelEl.addEventListener('dblclick', (e) => {
                    const idx = Number(e.currentTarget.dataset.connectionIndex);
                    if (Number.isInteger(idx)) handleConnectionDoubleClick(e, idx);
                });
                (connectionLabelLayer || content).appendChild(labelEl);
                entry.labelEl = labelEl;
            }
            const labelEl = entry.labelEl;
            labelEl.dataset.connectionIndex = String(index);
            labelEl.style.left = `${metrics.labelX.toFixed(2)}px`;
            labelEl.style.top = `${metrics.labelY.toFixed(2)}px`;
            labelEl.classList.toggle('selected', isSel);
            if (entry.lastLabelText !== conn.label) {
                labelEl.textContent = conn.label;
                entry.lastLabelText = conn.label;
            }
        } else if (entry.labelEl) {
            removeConnectionGroup({ labelEl: entry.labelEl });
            entry.labelEl = null;
            entry.lastLabelText = null;
        }
    }

    function renderConnectPreview() {
        if (connectPreview) {
            const fromNode = getConnectionEndpoint(connectPreview.fromId);
            if (fromNode && fromNode.el.style.display !== 'none') {
                const targetX = (connectPreview.clientX - panX) / zoom;
                const targetY = (connectPreview.clientY - panY) / zoom;
                const fromSize = getElementRenderSize(fromNode.el);
                const sCX = fromNode.x + fromSize.w / 2;
                const sCY = fromNode.y + fromSize.h / 2;
                const start = getEdgePoint(fromNode, targetX, targetY);
                if (!connectPreviewLine) {
                    connectPreviewLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
                    connectPreviewLine.setAttribute("stroke", "var(--primary)");
                    connectPreviewLine.setAttribute("stroke-width", "3");
                    connectPreviewLine.setAttribute("stroke-dasharray", "10 6");
                    connectPreviewLine.setAttribute("marker-end", "url(#arrowhead)");
                    connectPreviewLine.setAttribute("opacity", "0.9");
                }
                connectPreviewLine.setAttribute("x1", start.x);
                connectPreviewLine.setAttribute("y1", start.y);
                connectPreviewLine.setAttribute("x2", targetX);
                connectPreviewLine.setAttribute("y2", targetY);
                svgLayer.appendChild(connectPreviewLine);
            } else if (connectPreviewLine && connectPreviewLine.parentNode) {
                connectPreviewLine.parentNode.removeChild(connectPreviewLine);
            }
        } else if (connectPreviewLine && connectPreviewLine.parentNode) {
            connectPreviewLine.parentNode.removeChild(connectPreviewLine);
        }
    }

    var canvasSearchEl = null;
    var canvasSearchMatches = [];
    var currentMatchIndex = -1;

    function blurCanvasSearchInput() {
        const active = document.activeElement;
        if (active && active.classList && active.classList.contains('canvas-search-input')) active.blur();
    }

    function openCanvasSearch() {
        if (canvasSearchEl && canvasSearchEl.isConnected) {
            const input = canvasSearchEl.querySelector('.canvas-search-input');
            input?.focus();
            input?.select();
            return;
        }

        canvasSearchEl = document.createElement('div');
        canvasSearchEl.id = 'canvasSearch';
        canvasSearchEl.className = 'canvas-search-bar';
        canvasSearchEl.innerHTML = `
            <svg class="search-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
            <input type="text" class="canvas-search-input" placeholder="Find in diagram..." aria-label="Find in diagram">
            <span class="canvas-search-count">0/0</span>
            <button type="button" class="search-nav-btn prev-match-btn" title="Previous match (Shift+Enter)">↑</button>
            <button type="button" class="search-nav-btn next-match-btn" title="Next match (Enter)">↓</button>
            <button type="button" class="search-close-btn" title="Close (Escape)">✕</button>
        `;

        document.body.appendChild(canvasSearchEl);

        const input = canvasSearchEl.querySelector('.canvas-search-input');
        const prevBtn = canvasSearchEl.querySelector('.prev-match-btn');
        const nextBtn = canvasSearchEl.querySelector('.next-match-btn');
        const closeBtn = canvasSearchEl.querySelector('.search-close-btn');

        input.addEventListener('input', () => {
            performCanvasSearch(input.value);
        });

        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                navigateCanvasSearch(e.shiftKey ? -1 : 1);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeCanvasSearch();
            } else if (e.key === 'Delete' || e.key === 'Backspace') {
                // Empty query has nothing to edit: fall through to canvas delete
                // instead of trapping Del/Backspace in the search box.
                if (!input.value) {
                    e.preventDefault();
                    e.stopPropagation();
                    input.blur();
                    deleteSelection();
                }
            }
        });

        prevBtn.addEventListener('click', () => navigateCanvasSearch(-1));
        nextBtn.addEventListener('click', () => navigateCanvasSearch(1));
        closeBtn.addEventListener('click', closeCanvasSearch);

        input.focus();
    }

    function closeCanvasSearch() {
        if (!canvasSearchEl || !canvasSearchEl.isConnected) return;
        clearSearchHighlights();
        canvasSearchEl.remove();
        canvasSearchEl = null;
        canvasSearchMatches = [];
        currentMatchIndex = -1;
    }

    function clearSearchHighlights() {
        document.querySelectorAll('.search-highlight').forEach(el => el.classList.remove('search-highlight', 'search-highlight-active'));
    }

    function performCanvasSearch(query) {
        clearSearchHighlights();
        canvasSearchMatches = [];
        currentMatchIndex = -1;
        const countEl = canvasSearchEl?.querySelector('.canvas-search-count');

        const trimmed = (query || '').trim().toLowerCase();
        if (!trimmed) {
            if (countEl) countEl.textContent = '0/0';
            return;
        }

        Object.values(nodes).forEach(n => {
            if (n.el.style.display === 'none') return;
            const labelEl = n.el.querySelector('.label');
            const text = (labelEl ? (labelEl.innerText || labelEl.textContent || '') : '').toLowerCase();
            const meta = typeof getNodeMetadataEntries === 'function' ? getNodeMetadataEntries(n).map(e => e.value.toLowerCase()).join(' ') : '';
            if (text.includes(trimmed) || meta.includes(trimmed)) {
                canvasSearchMatches.push({ type: 'node', id: n.id, el: n.el, x: n.x, y: n.y, w: n.el.offsetWidth, h: n.el.offsetHeight });
                n.el.classList.add('search-highlight');
            }
        });

        Object.values(tables).forEach(t => {
            if (t.el.style.display === 'none') return;
            const text = (t.el.innerText || t.el.textContent || '').toLowerCase();
            if (text.includes(trimmed)) {
                canvasSearchMatches.push({ type: 'table', id: t.id, el: t.el, x: t.x, y: t.y, w: t.el.offsetWidth, h: t.el.offsetHeight });
                t.el.classList.add('search-highlight');
            }
        });

        connections.forEach((c, idx) => {
            if (c.label && c.label.toLowerCase().includes(trimmed)) {
                const metrics = getConnectionRenderMetrics(idx);
                if (metrics) {
                    canvasSearchMatches.push({ type: 'conn', index: idx, connection: c, x: metrics.labelX, y: metrics.labelY, w: 60, h: 20 });
                }
            }
        });

        if (countEl) {
            countEl.textContent = canvasSearchMatches.length ? `1/${canvasSearchMatches.length}` : '0/0';
        }

        if (canvasSearchMatches.length > 0) {
            currentMatchIndex = 0;
            focusSearchMatch(currentMatchIndex);
        }
    }

    function navigateCanvasSearch(delta) {
        if (canvasSearchMatches.length === 0) return;
        currentMatchIndex = (currentMatchIndex + delta + canvasSearchMatches.length) % canvasSearchMatches.length;
        const countEl = canvasSearchEl?.querySelector('.canvas-search-count');
        if (countEl) {
            countEl.textContent = `${currentMatchIndex + 1}/${canvasSearchMatches.length}`;
        }
        focusSearchMatch(currentMatchIndex);
    }

    function isSearchMatchStale(match) {
        if (!match) return true;
        if (match.type === 'node') return !Object.hasOwn(nodes, match.id);
        if (match.type === 'table') return !Object.hasOwn(tables, match.id);
        if (match.type === 'conn') {
            if (match.connection) return connections[match.index] !== match.connection;
            return !Number.isInteger(match.index) || match.index < 0 || match.index >= connections.length;
        }
        return true;
    }

    function focusSearchMatch(index) {
        // Matches snapshot ids/elements/indexes at search time. Prune any
        // whose target was deleted since (re-adding a dead id to the
        // selection crashes Delete/applyColor downstream).
        if (canvasSearchMatches.some(isSearchMatchStale)) {
            canvasSearchMatches = canvasSearchMatches.filter(m => !isSearchMatchStale(m));
            const countEl = canvasSearchEl?.querySelector('.canvas-search-count');
            if (!canvasSearchMatches.length) {
                clearSelection();
                currentMatchIndex = -1;
                if (countEl) countEl.textContent = '0/0';
                return;
            }
            index = Math.min(Math.max(0, index), canvasSearchMatches.length - 1);
            currentMatchIndex = index;
            if (countEl) countEl.textContent = `${index + 1}/${canvasSearchMatches.length}`;
        }
        const match = canvasSearchMatches[index];
        if (!match) return;

        clearSelection();
        document.querySelectorAll('.search-highlight-active').forEach(el => el.classList.remove('search-highlight-active'));

        // Resolve against the LIVE object, not the snapshot element.
        const liveEl = match.type === 'node' ? nodes[match.id]?.el
            : match.type === 'table' ? tables[match.id]?.el
            : null;
        if (liveEl) {
            liveEl.classList.add('search-highlight-active');
            if (match.type === 'node') {
                selectedNodes.add(match.id);
                liveEl.classList.add('selected');
            } else if (match.type === 'table') {
                selectedTableIds.add(match.id);
                liveEl.classList.add('selected');
            }
        } else if (match.type === 'conn') {
            selectedConnectionIndexes.add(match.index);
        }

        drawConnections();
        updateToolbarColors();

        let targetX = match.x, targetY = match.y, targetW = match.w || 0, targetH = match.h || 0;
        if (match.type === 'node' && nodes[match.id]) {
            const node = nodes[match.id];
            const size = getElementRenderSize(node.el);
            targetX = node.x; targetY = node.y; targetW = size.w; targetH = size.h;
        } else if (match.type === 'table' && tables[match.id]) {
            const table = tables[match.id];
            const size = getElementRenderSize(table.el);
            targetX = table.x; targetY = table.y; targetW = size.w; targetH = size.h;
        } else if (match.type === 'conn') {
            const metrics = getConnectionRenderMetrics(match.index);
            if (metrics) { targetX = metrics.labelX; targetY = metrics.labelY; }
        }
        const targetCenterX = targetX + targetW / 2;
        const targetCenterY = targetY + targetH / 2;
        panX = (viewport.clientWidth / 2) - targetCenterX * zoom;
        panY = (viewport.clientHeight / 2) - targetCenterY * zoom;
        updateTransform();
    }

    // ===== Minimap =====
    var minimapContainer = null;
    var minimapCanvas = null;
    var minimapAccentColor = '';
    var minimapToggleBtn = null;
    var minimapBody = null;
    var minimapCollapsed = false;
    var minimapRafId = null;
    var minimapBounds = null;

    function initMinimap() {
        minimapContainer = document.getElementById('minimapContainer');
        minimapCanvas = document.getElementById('minimapCanvas');
        minimapToggleBtn = document.getElementById('minimapToggleBtn');
        minimapBody = document.getElementById('minimapBody');

        if (minimapToggleBtn && minimapContainer) {
            minimapToggleBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                minimapCollapsed = !minimapCollapsed;
                minimapContainer.classList.toggle('collapsed', minimapCollapsed);
                minimapToggleBtn.textContent = minimapCollapsed ? '▸' : '▾';
                minimapToggleBtn.title = minimapCollapsed ? 'Expand Minimap' : 'Collapse Minimap';
                if (!minimapCollapsed) renderMinimap();
            });
        }

        if (minimapBody) {
            let isDraggingMinimap = false;

            const handleMinimapPointer = (e) => {
                if (!minimapBounds || !minimapCanvas) return;
                const rect = minimapCanvas.getBoundingClientRect();
                const clickX = e.clientX - rect.left;
                const clickY = e.clientY - rect.top;
                const { minX, minY, scale, offsetX, offsetY } = minimapBounds;
                if (!scale) return;
                const worldX = minX + (clickX - offsetX) / scale;
                const worldY = minY + (clickY - offsetY) / scale;
                panX = (viewport.clientWidth / 2) - worldX * zoom;
                panY = (viewport.clientHeight / 2) - worldY * zoom;
                updateTransform();
            };

            minimapBody.addEventListener('pointerdown', (e) => {
                e.preventDefault();
                e.stopPropagation();
                isDraggingMinimap = true;
                if (typeof minimapBody.setPointerCapture === 'function') {
                    try { minimapBody.setPointerCapture(e.pointerId); } catch (err) {}
                }
                handleMinimapPointer(e);
            });

            minimapBody.addEventListener('pointermove', (e) => {
                if (!isDraggingMinimap) return;
                e.preventDefault();
                handleMinimapPointer(e);
            });

            const stopMinimapDrag = (e) => {
                if (isDraggingMinimap) {
                    isDraggingMinimap = false;
                    if (typeof minimapBody.releasePointerCapture === 'function') {
                        try { minimapBody.releasePointerCapture(e.pointerId); } catch (err) {}
                    }
                }
            };
            minimapBody.addEventListener('pointerup', stopMinimapDrag);
            minimapBody.addEventListener('pointercancel', stopMinimapDrag);
        }

        renderMinimap();
    }

    function invalidateMinimapTheme() {
        minimapAccentColor = '';
        renderMinimap();
    }

    function renderMinimap() {
        if (!minimapCanvas || minimapCollapsed) return;
        if (minimapRafId) return;
        minimapRafId = requestAnimationFrame(() => {
            minimapRafId = null;
            renderMinimapNow();
        });
    }

    function renderMinimapNow() {
        if (!minimapCanvas) return;
        const ctx = minimapCanvas.getContext('2d');
        if (!ctx) return;
        // Draw in CSS pixels on a devicePixelRatio-sized backing store so the
        // map stays sharp on HiDPI screens (pointer math uses CSS pixels too).
        const cw = minimapCanvas.clientWidth || 160;
        const ch = minimapCanvas.clientHeight || 110;
        const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
        const backingW = Math.round(cw * dpr);
        const backingH = Math.round(ch * dpr);
        if (minimapCanvas.width !== backingW || minimapCanvas.height !== backingH) {
            minimapCanvas.width = backingW;
            minimapCanvas.height = backingH;
        }
        if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, cw, ch);

        const nodeVals = Object.values(nodes).filter(n => n.el && n.el.style.display !== 'none');
        const tableVals = Object.values(tables).filter(t => t.el && t.el.style.display !== 'none');

        // Use the cached viewport size: reading clientWidth here would force a
        // style/layout pass right after the camera transform write.
        const vpW = (gridState.width || viewport.clientWidth || window.innerWidth) / zoom;
        const vpH = (gridState.height || viewport.clientHeight || window.innerHeight) / zoom;
        const vpLeft = -panX / zoom;
        const vpTop = -panY / zoom;

        let minX = vpLeft;
        let minY = vpTop;
        let maxX = vpLeft + vpW;
        let maxY = vpTop + vpH;

        nodeVals.forEach(n => {
            const sz = getElementRenderSize(n.el);
            minX = Math.min(minX, n.x);
            minY = Math.min(minY, n.y);
            maxX = Math.max(maxX, n.x + sz.w);
            maxY = Math.max(maxY, n.y + sz.h);
        });
        tableVals.forEach(t => {
            const sz = getElementRenderSize(t.el);
            minX = Math.min(minX, t.x);
            minY = Math.min(minY, t.y);
            maxX = Math.max(maxX, t.x + sz.w);
            maxY = Math.max(maxY, t.y + sz.h);
        });

        const padding = 60;
        minX -= padding;
        minY -= padding;
        maxX += padding;
        maxY += padding;

        const worldW = Math.max(1, maxX - minX);
        const worldH = Math.max(1, maxY - minY);

        const scale = Math.min(cw / worldW, ch / worldH);
        const offsetX = (cw - worldW * scale) / 2;
        const offsetY = (ch - worldH * scale) / 2;

        const isDark = document.body.classList.contains('theme-dark');
        if (!minimapAccentColor) {
            minimapAccentColor = getComputedStyle(minimapCanvas).getPropertyValue('--primary').trim() || '#6366f1';
        }

        // Viewport fill goes underneath so it tints the map without washing out the nodes.
        const vmx = offsetX + (vpLeft - minX) * scale;
        const vmy = offsetY + (vpTop - minY) * scale;
        const boxX = Math.max(0, Math.min(cw, vmx));
        const boxY = Math.max(0, Math.min(ch, vmy));
        const boxW = Math.max(6, Math.min(cw - boxX, vmx + vpW * scale - boxX));
        const boxH = Math.max(6, Math.min(ch - boxY, vmy + vpH * scale - boxY));
        ctx.fillStyle = isDark ? 'rgba(129, 140, 248, 0.10)' : 'rgba(99, 102, 241, 0.08)';
        ctx.fillRect(boxX, boxY, boxW, boxH);

        const rects = new Map();
        const toMap = (item) => {
            const sz = getElementRenderSize(item.el);
            return {
                x: offsetX + (item.x - minX) * scale,
                y: offsetY + (item.y - minY) * scale,
                w: Math.max(3, sz.w * scale),
                h: Math.max(3, sz.h * scale)
            };
        };
        nodeVals.forEach(n => rects.set(n.id, toMap(n)));
        tableVals.forEach(t => rects.set(t.id, toMap(t)));

        // Connections as thin lines between centres.
        ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.45)' : 'rgba(100, 116, 139, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        connections.forEach(conn => {
            const a = rects.get(conn.from);
            const b = rects.get(conn.to);
            if (!a || !b) return;
            ctx.moveTo(a.x + a.w / 2, a.y + a.h / 2);
            ctx.lineTo(b.x + b.w / 2, b.y + b.h / 2);
        });
        ctx.stroke();

        // Every shape gets an outline, so white or theme-coloured fills stay visible.
        const outline = isDark ? 'rgba(203, 213, 225, 0.55)' : 'rgba(71, 85, 105, 0.6)';
        const drawShape = (r, fill, stroke) => {
            ctx.fillStyle = fill;
            ctx.fillRect(r.x, r.y, r.w, r.h);
            ctx.strokeStyle = stroke;
            ctx.lineWidth = 1;
            ctx.strokeRect(r.x + 0.5, r.y + 0.5, Math.max(0, r.w - 1), Math.max(0, r.h - 1));
        };
        // Groups first so the nodes inside them draw on top.
        nodeVals.filter(n => n.type === 'group').forEach(n => {
            drawShape(rects.get(n.id), isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(219, 234, 254, 0.45)', isDark ? 'rgba(148, 163, 184, 0.4)' : 'rgba(148, 163, 184, 0.8)');
        });
        nodeVals.filter(n => n.type !== 'group').forEach(n => {
            const fill = n.type === 'note'
                ? (isDark ? '#a16207' : '#fde047')
                : (isDark && (!n.bgColor || /^#f{3}(f{3})?$/i.test(n.bgColor)) ? '#334155' : (n.bgColor || '#ffffff'));
            drawShape(rects.get(n.id), fill, outline);
        });
        tableVals.forEach(t => {
            drawShape(rects.get(t.id), isDark ? '#1e3a8a' : '#bfdbfe', isDark ? 'rgba(147, 197, 253, 0.6)' : 'rgba(59, 130, 246, 0.6)');
        });

        // The viewport box is drawn into the canvas rather than positioned as
        // a DOM element, so camera moves never trigger DOM layout/paint here.
        ctx.strokeStyle = minimapAccentColor;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(boxX + 0.75, boxY + 0.75, Math.max(0, boxW - 1.5), Math.max(0, boxH - 1.5));

        minimapBounds = { minX, minY, maxX, maxY, scale, offsetX, offsetY, cw, ch };
    }

