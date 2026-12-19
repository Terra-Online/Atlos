import React, { useState, useCallback, useRef, useEffect } from 'react';
import styles from '@/pages/storage/storage.module.scss';
import { useTranslateUI } from '@/locale';
import parse from 'html-react-parser';
import TreeMap from '@/pages/storage/treeMap/treeMap';
import { SquareButton } from '@/component/button/button';
import { clearAllStorage, clearStorageItem } from '@/services/storageInspector';
import { exportMarkerData, importMarkerData, markerFileAccept, RecordCompressionError } from '@/services/markerDataTransfer';
import { useDevice } from '@/platform/device';
import { useUserRecordStore } from '@/store/userRecord';
import { replacePointProgressFromExternal } from '@/store/history';
import { useMarkerStore } from '@/store/marker';
import { useUiPrefsStore } from '@/store/uiPrefs';

export const StorageSection: React.FC = () => {
  const t = useTranslateUI();
  const { type: deviceType } = useDevice();
  const [selectedPath, setSelectedPath] = useState<string[] | null>(null);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [transferError, setTransferError] = useState<string | null>(null);

  // Confirmation state
  const [pendingAction, setPendingAction] = useState<'selected' | 'all' | 'markers-filters' | null>(null);
  const [isActionReady, setIsActionReady] = useState(false);
  const actionTimeoutRef = useRef<number | null>(null);
  const controlsRef = useRef<HTMLDivElement>(null);

  const handleSelect = useCallback((path: string[], name: string) => {
    setSelectedPath(path);
    setSelectedName(name);
    // Reset pending action on selection change
    setPendingAction(null);
    setIsActionReady(false);
  }, []);

  const handleClearAll = useCallback(async () => {
    await clearAllStorage();
    // After clearing storage, reload to ensure all in-memory state is reset.
    if (typeof window !== 'undefined') {
      window.location.reload();
      return;
    }
    setRefreshKey(prev => prev + 1);
    setSelectedPath(null);
    setSelectedName(null);
  }, []);

  const handleClearMarkersAndFilters = useCallback(async () => {
    await clearStorageItem(['LocalStorage', 'marker-filter']);
    await clearStorageItem(['LocalStorage', 'points-storage']);
    if (typeof window !== 'undefined') {
      window.location.reload();
      return;
    }
    setRefreshKey(prev => prev + 1);
    setSelectedPath(null);
    setSelectedName(null);
  }, []);

  const handleClearSelected = useCallback(async () => {
    if (!selectedPath || !selectedName) return;
    await clearStorageItem(selectedPath);
    // Selected deletions can remove state the app relies on; reload for consistency.
    if (typeof window !== 'undefined') {
      window.location.reload();
      return;
    }
    setRefreshKey(prev => prev + 1);
    setSelectedPath(null);
    setSelectedName(null);
  }, [selectedPath, selectedName]);

  const handleActionClick = (e: React.MouseEvent, action: 'selected' | 'all' | 'markers-filters') => {
    e.stopPropagation();
    
    if (pendingAction === action) {
      if (isActionReady) {
        // Execute
        if (action === 'selected') void handleClearSelected();
        else if (action === 'markers-filters') void handleClearMarkersAndFilters();
        else void handleClearAll();
        
        // Reset
        setPendingAction(null);
        setIsActionReady(false);
      }
    } else {
      // Start new action
      setPendingAction(action);
      setIsActionReady(false);
      if (actionTimeoutRef.current) clearTimeout(actionTimeoutRef.current);
      actionTimeoutRef.current = window.setTimeout(() => {
        setIsActionReady(true);
      }, 800);
    }
  };

  // Click outside to cancel
  useEffect(() => {
    if (!pendingAction) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (controlsRef.current && !controlsRef.current.contains(e.target as Node)) {
        setPendingAction(null);
        setIsActionReady(false);
      }
    };

    window.addEventListener('click', handleClickOutside, { capture: true });
    return () => window.removeEventListener('click', handleClickOutside, { capture: true });
  }, [pendingAction]);

  // Cleanup timeout
  useEffect(() => {
    return () => {
      if (actionTimeoutRef.current) clearTimeout(actionTimeoutRef.current);
    };
  }, []);

  // Import/Export functionality
  const fileInputRef = useRef<HTMLInputElement>(null);

  const reportTransferError = useCallback((error: unknown) => {
    if (error instanceof RecordCompressionError) {
      setTransferError(t('storage.compressionUnsupported') || 'This browser does not support the compression needed for record import and export.');
    }
  }, [t]);

  const handleExport = useCallback(async () => {
    setTransferError(null);
    const { activePoints, activeArchives } = useUserRecordStore.getState();
    const markerState = useMarkerStore.getState();
    try {
      await exportMarkerData(activePoints, markerState.filter, markerState.selectedPoints, activeArchives);
    } catch (error) {
      reportTransferError(error);
    }
  }, [reportTransferError]);

  const handleImport = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    // Reset input to allow importing the same file again
    e.target.value = '';
    setTransferError(null);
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

  return (
    <div className={styles.section}>
      <div className={styles.storageContainer}>
          {parse(t('storage.policy'))}
      </div>
      <div className={styles.storageController} data-device={deviceType}>
        {transferError && <div className={styles.importError} role="alert">{transferError}</div>}
        <div className={styles.storageMap}>
          <TreeMap onSelect={handleSelect} refreshTrigger={refreshKey} />
        </div>
        <div className={styles.controls} ref={controlsRef}>
          <div className={styles.clearActions}>
            <SquareButton
              fullWidth
              onClick={(e) => handleActionClick(e, 'selected')}
              disabled={!selectedPath}
            >
              {`${t('common.clear')} ${selectedName || t('common.selected')}`}
            </SquareButton>
            <SquareButton fullWidth onClick={(e) => handleActionClick(e, 'markers-filters')}>
              {t('common.clear') + ' ' + t('storage.filtersAndMarkers')}
            </SquareButton>
            <SquareButton fullWidth onClick={(e) => handleActionClick(e, 'all')}>
              {t('common.clear') + ' ' + t('common.all')}
            </SquareButton>
          </div>
          <div className={`${styles.warning} ${pendingAction ? styles.visible : ''}`}>
            <div className={styles.warningInner}>
              {parse(t('storage.warning'))}
            </div>
          </div>
        </div>
      </div>
      <div className={styles.dataTransfer} data-device={deviceType}>
        <SquareButton fullWidth onClick={() => { void handleExport(); }}>
          {t('storage.export')}
        </SquareButton>
        <SquareButton fullWidth onClick={handleImport}>
          {t('storage.import')}
        </SquareButton>
        <input
          ref={fileInputRef}
          type="file"
          accept={markerFileAccept}
          onChange={(e) => void handleFileChange(e)}
          style={{ display: 'none' }}
        />
      </div>
    </div>
  );
};

export default React.memo(StorageSection);
