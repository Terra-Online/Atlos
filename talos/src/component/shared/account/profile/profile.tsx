import { EntryButton } from '@/component/button/EntryButton';
import { useEffect, useRef, useState } from 'react';
import parse from 'html-react-parser';
import ProfileIcon from '@/assets/logos/profile.svg?react';
import Modal from '@/component/modal/modal';
import { requestEndfieldBinding } from '@/store/locator';
import SyncConflictModal, { type SyncConflictChoice } from '@/component/shared/sync/conflict';
import { useLocale, useTranslateUI } from '@/locale';
import { formatIcuText } from '@/locale/messageFormat';
import { useProgressSyncStore } from '@/store/progressSync';
import { useShallow } from 'zustand/shallow';
import { useUserRecordStore } from '@/store/userRecord';
import { useDevice } from '@/platform/device';
import {
  EFBackendError,
  applyOfficialMarks,
  getEFBindingStatusFresh,
  getOfficialMarksOwner,
  hasOfficialMarksConflict,
  isOfficialMarksBindingChanged,
  isOfficialMarksOwnerCurrent,
  isOfficialMarksSnapshotLocalCurrent,
  isVersionedEFBinding,
  loadOfficialMarksSnapshot,
  verifyOfficialMarksSnapshotCurrent,
  type OfficialMarksSnapshot,
} from '@/services/endfield';
import { formatElapsedShort, parseTimestamp } from '@/lib/format/time';
import ProgressSyncHost from '@/component/shared/sync/ProgressSyncHost';
import { requestProgressSyncNow } from '@/component/shared/sync/progressSyncController';
import { areLocalPointsSynced } from '@/services/progress/pointState';
import IdCardView, { type IdCardRenderModel } from '@/component/shared/account/idcardView';
import { useIdCardHoverAngle } from '@/component/shared/account/useIdCardHoverAngle';
import styles from '@/component/shared/account/profile/profile.module.scss';

const SYNC_HINT_BUSY_STATUSES = new Set(['checking', 'dirty', 'syncing']);
const SYNC_HINT_FAILED_STATUSES = new Set(['error', 'offline', 'conflict']);

interface ProfileModalProps {
  profileOpen: boolean;
  setProfileOpen: (open: boolean) => void;
  profileName: string;
  setProfileName: (name: string) => void;
  profileError: string | null;
  isSavingProfile: boolean;
  cardProfile: IdCardRenderModel;
  profileAvatar: number;
  handleCloseProfile: () => Promise<void>;
  handleSaveProfile: () => Promise<void>;
  handleLogout: () => Promise<void>;
}

const ProfileModal = ({
  profileOpen,
  setProfileOpen,
  profileName,
  setProfileName,
  profileError,
  isSavingProfile,
  cardProfile,
  profileAvatar,
  handleCloseProfile,
  handleSaveProfile,
  handleLogout,
}: ProfileModalProps) => {
  const t = useTranslateUI();
  const locale = useLocale();
  const { isMobile } = useDevice();
  const { cardRef, handleCardMouseMove, handleCardMouseLeave } = useIdCardHoverAngle();
  const [isImportingOfficialMarks, setIsImportingOfficialMarks] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [conflictSnapshot, setConflictSnapshot] = useState<OfficialMarksSnapshot | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [syncHintNow, setSyncHintNow] = useState(Date.now());
  const pendingConflictRef = useRef<OfficialMarksSnapshot | null>(null);
  const officialRequest = useRef<AbortController | null>(null);
  const profileOpenRef = useRef(profileOpen);
  const profilePresentRef = useRef(profileOpen);
  const progressSync = useProgressSyncStore(useShallow((s) => ({
    status: s.status,
    baseline: s.baseline,
    lastSyncedAt: s.lastSyncedAt,
    error: s.error,
    localPointCount: s.localPointCount,
    remotePointCount: s.remotePointCount,
    conflict: s.conflict,
  })));
  const activePoints = useUserRecordStore((state) => state.activePoints);
  const profileErrorText = importError ?? profileError ?? '';
  const shouldShowProfileError = profileOpen && Boolean(profileErrorText);
  const isProfileErrorRemoved = !shouldShowProfileError;
  const modalSize = isMobile ? 'full' : 'm';
  const syncedAtDate = parseTimestamp(progressSync.lastSyncedAt);
  const syncedAgo = syncedAtDate ? formatElapsedShort(syncedAtDate.getTime(), syncHintNow) : '';
  const syncPointCount = Math.max(progressSync.localPointCount, progressSync.remotePointCount);
  const isProgressSyncing = progressSync.status === 'checking' || progressSync.status === 'syncing';
  const isLocalCloudSynced = progressSync.status === 'synced'
    && progressSync.conflict === null
    && areLocalPointsSynced(activePoints, progressSync.baseline);
  const syncButtonLabel = isProgressSyncing
    ? t('common.loading')
    : isLocalCloudSynced
      ? t('sync.already')
      : t('sync.now');
  const syncFailureReason = progressSync.status === 'offline'
    ? t('sync.offline')
    : progressSync.status === 'conflict'
      ? t('sync.dataConflict')
      : progressSync.error || t('sync.unknown');
  const syncHint = SYNC_HINT_FAILED_STATUSES.has(progressSync.status)
    ? t('sync.failed').replace('{reason}', syncFailureReason)
    : SYNC_HINT_BUSY_STATUSES.has(progressSync.status)
      ? formatIcuText({
          template: t('sync.syncing'),
          locale,
          values: { count: syncPointCount },
        })
      : syncedAgo
        ? t('sync.done').replace('{times}', syncedAgo)
        : '';

  useEffect(() => {
    profileOpenRef.current = profileOpen;
    if (profileOpen) profilePresentRef.current = true;
    if (!profileOpen) setImportError(null);
  }, [profileOpen]);
  useEffect(() => () => { officialRequest.current?.abort(); }, []);

  useEffect(() => {
    if (!profileOpen || !progressSync.lastSyncedAt) return undefined;
    const timer = window.setInterval(() => setSyncHintNow(Date.now()), 1000);
    setSyncHintNow(Date.now());
    return () => window.clearInterval(timer);
  }, [profileOpen, progressSync.lastSyncedAt]);

  const beginOfficialRequest = () => {
    officialRequest.current?.abort();
    const controller = new AbortController();
    officialRequest.current = controller;
    return controller;
  };
  const finishOfficialRequest = (controller: AbortController) => {
    if (officialRequest.current === controller) officialRequest.current = null;
  };
  const closeConflictModal = () => {
    officialRequest.current?.abort();
    setConflictOpen(false);
  };
  const showBindingChanged = () => {
    pendingConflictRef.current = null;
    closeConflictModal();
    setConflictSnapshot(null);
    setImportError(t('locator.errors.officialMarksBindingChanged'));
    setProfileOpen(true);
  };
  const showImportFailure = (error: unknown) => {
    setImportError(t('sync.failed').replace('{reason}', error instanceof Error ? error.message : t('sync.unknown')));
    setProfileOpen(true);
    console.warn('[sync][official] import failed', error);
  };
  const openVerifiedConflict = async (snapshot: OfficialMarksSnapshot, signal: AbortSignal) => {
    const current = await verifyOfficialMarksSnapshotCurrent(snapshot, signal);
    if (signal.aborted) return;
    if (!current || !isOfficialMarksSnapshotLocalCurrent(snapshot)) {
      showBindingChanged();
      return;
    }
    setConflictSnapshot(snapshot);
    setConflictOpen(true);
  };
  const afterProfileClose = async () => {
    profilePresentRef.current = false;
    const snapshot = pendingConflictRef.current;
    if (!snapshot) return;
    pendingConflictRef.current = null;
    const controller = beginOfficialRequest();
    try {
      await openVerifiedConflict(snapshot, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (isOfficialMarksBindingChanged(error)) showBindingChanged();
      else showImportFailure(error);
    } finally {
      finishOfficialRequest(controller);
    }
  };

  const requestBindingThenImport = () => {
    void handleCloseProfile();
    requestEndfieldBinding({
      enableLocator: false,
      onBound: handleImportOfficialMarks,
    });
  };

  const handleImportOfficialMarks = async () => {
    if (isImportingOfficialMarks || officialRequest.current) return;
    const controller = beginOfficialRequest();
    const { signal } = controller;
    const owner = getOfficialMarksOwner();
    setIsImportingOfficialMarks(true);
    setImportError(null);
    let expectedVersion: number | undefined;
    try {
      const status = await getEFBindingStatusFresh(signal);
      if (signal.aborted) return;
      if (!isOfficialMarksOwnerCurrent(owner)) {
        showBindingChanged();
        return;
      }
      if (!status.binding.bound || !status.binding.enabled) {
        requestBindingThenImport();
        return;
      }

      if (!isVersionedEFBinding(status.binding)) {
        showBindingChanged();
        return;
      }
      expectedVersion = status.binding.bindingVersion;
      const snapshot = await loadOfficialMarksSnapshot({ expectedVersion, signal });
      if (signal.aborted) return;
      if (hasOfficialMarksConflict(snapshot)) {
        if (profilePresentRef.current) {
          pendingConflictRef.current = snapshot;
          if (profileOpenRef.current) await handleCloseProfile();
        } else {
          await openVerifiedConflict(snapshot, signal);
        }
        return;
      }

      const current = await verifyOfficialMarksSnapshotCurrent(snapshot, signal);
      if (signal.aborted) return;
      if (!current || !isOfficialMarksSnapshotLocalCurrent(snapshot)) {
        showBindingChanged();
        return;
      }
      applyOfficialMarks(snapshot.officialPointIds, snapshot.unresolved);
    } catch (error) {
      if (signal.aborted) return;
      if (isOfficialMarksBindingChanged(error) || !isOfficialMarksOwnerCurrent(owner)) {
        showBindingChanged();
        return;
      }
      if (error instanceof EFBackendError && error.code === 'ENDFIELD_BINDING_NOT_FOUND') {
        if (expectedVersion === undefined) requestBindingThenImport();
        else showBindingChanged();
        return;
      }
      showImportFailure(error);
    } finally {
      finishOfficialRequest(controller);
      setIsImportingOfficialMarks(false);
    }
  };

  const handleConflictResolve = async (choice: SyncConflictChoice) => {
    if (!conflictOpen || !conflictSnapshot || officialRequest.current) return;
    const controller = beginOfficialRequest();
    const pointIds = choice === 'a'
      ? conflictSnapshot.localPointIds
      : choice === 'b'
        ? conflictSnapshot.officialPointIds
        : [...new Set([...conflictSnapshot.localPointIds, ...conflictSnapshot.officialPointIds])];
    try {
      const current = await verifyOfficialMarksSnapshotCurrent(conflictSnapshot, controller.signal);
      if (controller.signal.aborted) return;
      if (!current || !isOfficialMarksSnapshotLocalCurrent(conflictSnapshot)) {
        showBindingChanged();
        return;
      }
      applyOfficialMarks(pointIds, conflictSnapshot.unresolved);
      closeConflictModal();
    } catch (error) {
      if (controller.signal.aborted) return;
      if (isOfficialMarksBindingChanged(error)) showBindingChanged();
      else {
        closeConflictModal();
        showImportFailure(error);
      }
    } finally {
      finishOfficialRequest(controller);
    }
  };

  return (
    <>
      <ProgressSyncHost />
      <Modal
        open={profileOpen}
        onAfterClose={() => { void afterProfileClose(); }}
        size={modalSize}
        title={t('idcard.profile.title')}
        icon={<ProfileIcon />}
        iconScale={0.8}
        onClose={() => {
          void handleCloseProfile();
        }}
        onChange={(nextOpen) => {
          if (nextOpen) {
            setProfileOpen(true);
            return;
          }
          void handleCloseProfile();
        }}
        customHeight='80dvh'
      >
        <div className={styles.profileWrap}>
          <IdCardView
            embedded
            profile={cardProfile}
            cardRef={cardRef}
            onCardMouseMove={handleCardMouseMove}
            onCardMouseLeave={handleCardMouseLeave}
            onAvatarClick={() => window.location.assign('/me/')}
            avatarAriaLabel={t('idcard.profile.avatarHint')}
            avatarIndex={profileAvatar}
            editableName
            nameValue={profileName}
            onNameValueChange={setProfileName}
            nickName={t('idcard.profile.nickName')}
            nameAriaLabel={t('idcard.profile.nameEditHint')}
            nameMaxLength={15}
          />
          {syncHint && (
            <div className={styles.profileSyncHint} aria-live="polite">
              {syncHint}
            </div>
          )}

          <div className={styles.profileDivider} data-label={t('idcard.profile.note')}></div>

          <div className={styles.profileNote}>
            <p>{t('idcard.profile.noteNickname')}</p>
            <p>
              {parse(t('idcard.profile.noteUID'))}
            </p>
          </div>

          <div
            className={styles.profileError}
            data-removed={isProfileErrorRemoved ? 'true' : 'false'}
            data-text={profileErrorText}
            aria-live="polite"
          >
            {profileErrorText}
          </div>

          <div className={styles.profileDivider} data-label={t('idcard.profile.auditLabel')}></div>

          <div className={styles.profileActions}>
            <div className={styles.profileActionWide}>
              <EntryButton
                onClick={() => {
                  void requestProgressSyncNow();
                }}
                disabled={isSavingProfile || isProgressSyncing || isLocalCloudSynced}
                label={syncButtonLabel}
              />
            </div>
            <div className={styles.profileActionWide}>
              <EntryButton
                onClick={() => {
                  void handleImportOfficialMarks();
                }}
                disabled={isSavingProfile || isImportingOfficialMarks}
                label={isImportingOfficialMarks
                  ? t('common.loading')
                  : t('idcard.profile.importOfficial')}
              />
            </div>
            <EntryButton
              onClick={() => {
                void handleSaveProfile();
              }}
              disabled={isSavingProfile}
              label={isSavingProfile
                ? t('idcard.profile.saving')
                : t('idcard.profile.save')}
            />
            <EntryButton
              onClick={() => {
                void handleLogout();
              }}
              disabled={isSavingProfile}
              label={t('idcard.profile.logout')}
            />
          </div>
        </div>
      </Modal>
      {conflictSnapshot && (
        <SyncConflictModal
          open={conflictOpen}
          sourceA={{
            side: 'local',
            updatedAt: conflictSnapshot.localUpdatedAt,
            pointIds: conflictSnapshot.localPointIds,
          }}
          sourceB={{
            side: 'remote',
            remoteSource: 'official',
            updatedAt: conflictSnapshot.officialUpdatedAt,
            pointIds: conflictSnapshot.officialPointIds,
          }}
          onClose={closeConflictModal}
          onAfterClose={() => setConflictSnapshot(null)}
          onResolve={(choice) => { void handleConflictResolve(choice); }}
        />
      )}
    </>
  );
};

export default ProfileModal;
