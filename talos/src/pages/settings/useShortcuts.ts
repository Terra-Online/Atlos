/**
 * useKeyboardShortcuts — binds shortcut config to actual application logic.
 *
 * Consumes the data-driven config from `platform/shortcuts` and wires each
 * entry to its handler. The hook should be mounted once near the app root.
 *
 * Separation of concerns:
 *   platform/shortcuts.ts      → WHAT shortcuts exist (data)
 *   settings/useShortcuts.ts   → HOW they behave (logic)
 */

import { useHotkeys, type Options } from 'react-hotkeys-hook';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { getShortcutConfig } from '@/platform/shortcuts';
import { replacePointProgressFromExternal, useHistoryStore } from '@/store/history';
import { useMarkerStore } from '@/store/marker';
import { useUserRecordStore } from '@/store/userRecord';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { exportMarkerData, importMarkerData, markerFileAccept, RecordCompressionError } from '@/services/markerDataTransfer';
import { translateUI } from '@/locale';
import type { ZoomMap } from '@/pages/scale/scale';
/** Build a map of id → hotkey string from config (only entries with a hotkey) */
function hotkeyFor(id: string): string {
    const cfg = getShortcutConfig().find((s) => s.id === id);
    return cfg?.hotkey ?? '';
}

interface UIShortcutActions {
    showUI: () => void;
}

export function useKeyboardShortcuts(
    mapInstance: Pick<ZoomMap, 'zoomIn' | 'zoomOut'> | undefined,
    shortcutDocument: Document,
    { showUI }: UIShortcutActions,
) {
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const hotkeyOptions = useMemo<Options>(() => ({
        document: shortcutDocument,
        enableOnFormTags: false,
    }), [shortcutDocument]);

    // ── Quick search ──
    useHotkeys(hotkeyFor('quickSearch'), (e) => {
        const sidebar = shortcutDocument.querySelector<HTMLElement>('[data-sidebar-layout]');
        if (!sidebar) return;
        e.preventDefault();
        showUI();

        const prefs = useUiPrefsStore.getState();
        if (sidebar.dataset.sidebarLayout === 'desktop' && !prefs.sidebarOpen) {
            prefs.setSidebarOpen(true);
        } else if (sidebar.dataset.sidebarLayout === 'mobile') {
            const snapIndex = prefs.mobileDrawerSnapIndex ?? 0;
            if (snapIndex < 1) prefs.setMobileDrawerSnapIndex(1);
        }

        const focusSearch = () => {
            const scroller = shortcutDocument.querySelector<HTMLElement>('[data-sidebar-scroll="true"]');
            if (scroller && scroller.scrollTop > 1) {
                scroller.scrollTo({ top: 0, behavior: 'smooth' });
            }
            shortcutDocument
                .querySelector<HTMLInputElement>('[data-search-input="true"]')
                ?.focus({ preventScroll: true });
        };

        const requestFrame = shortcutDocument.defaultView?.requestAnimationFrame;
        if (requestFrame) requestFrame(focusSearch);
        else focusSearch();
    }, { ...hotkeyOptions, enableOnFormTags: true }, [shortcutDocument, showUI]);

    // ── Export ──
    const reportTransferError = useCallback((error: unknown) => {
        if (!(error instanceof RecordCompressionError)) return;
        shortcutDocument.defaultView?.alert(
            translateUI(
                'storage.compressionUnsupported',
                'This browser does not support the compression needed for record import and export.',
            ),
        );
    }, [shortcutDocument]);

    const handleExport = useCallback(async () => {
        const { activePoints, activeArchives } = useUserRecordStore.getState();
        const { filter, selectedPoints } = useMarkerStore.getState();
        try {
            await exportMarkerData(activePoints, filter, selectedPoints, activeArchives);
        } catch (error) {
            reportTransferError(error);
        }
    }, [reportTransferError]);

    useHotkeys(hotkeyFor('exportData'), (e) => {
        e.preventDefault();
        void handleExport();
    }, hotkeyOptions);

    // ── Import ──
    const handleImportFile = useCallback(async (file: File) => {
        const success = await importMarkerData(file, {
            replacePoints: replacePointProgressFromExternal,
            setFilter: useMarkerStore.getState().setFilter,
            setSelected: useMarkerStore.getState().setSelected,
            getActivePoints: () => useUserRecordStore.getState().activePoints,
            getFilter: () => useMarkerStore.getState().filter,
            onError: reportTransferError,
        });
        if (success && useUiPrefsStore.getState().prefsMarkerProgressEnabled) {
            window.location.reload();
        }
    }, [reportTransferError]);

    // Create the hidden file input once and clean it up on unmount.
    useEffect(() => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = markerFileAccept;
        input.style.display = 'none';
        input.addEventListener('change', () => {
            const file = input.files?.[0];
            if (file) void handleImportFile(file);
            input.value = '';
        });
        shortcutDocument.body.appendChild(input);
        fileInputRef.current = input;

        return () => {
            input.remove();
            fileInputRef.current = null;
        };
    }, [handleImportFile, shortcutDocument]);

    useHotkeys(hotkeyFor('importData'), (e) => {
        e.preventDefault();
        fileInputRef.current?.click();
    }, hotkeyOptions);

    // ── Undo / Redo ──
    useHotkeys(hotkeyFor('undo'), (e) => {
        e.preventDefault();
        useHistoryStore.getState().undo();
    }, hotkeyOptions);

    useHotkeys(hotkeyFor('redo'), (e) => {
        e.preventDefault();
        useHistoryStore.getState().redo();
    }, hotkeyOptions);

    // ── Zoom ──
    useHotkeys(hotkeyFor('zoomIn'), (e) => {
        e.preventDefault();
        if (mapInstance) {
            mapInstance.zoomIn(0.5);
        }
    }, hotkeyOptions, [mapInstance]);

    useHotkeys(hotkeyFor('zoomOut'), (e) => {
        e.preventDefault();
        if (mapInstance) {
            mapInstance.zoomOut(0.5);
        }
    }, hotkeyOptions, [mapInstance]);

    // multiSelect / multiDeselect are handled separately via pointer events (useMapMultiSelect)
}
