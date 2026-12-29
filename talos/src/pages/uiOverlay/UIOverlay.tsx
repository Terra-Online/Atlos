import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useModuleImport, withModuleRecovery } from '@/lib/dom/useRetryImport';
import ErrorBoundary from '@/component/shared/ErrorBoundary';
import Banner from '@/component/banner/banner';
import { PillButton } from '@/component/button/button';
import L from 'leaflet';
import styles from '@/component/shared/uiOverlay/UIOverlay.module.scss';
import { UIOverlayLayer } from '@/component/shared/uiOverlay/UIOverlayLayer';

import LanguageModal from '@/component/shared/language/language';
import NotifyModal from '@/pages/notify/notify';
import SettingsModal from '@/pages/settings/settings';
import Scale, { type ZoomMap } from '@/pages/scale/scale';
import { HeadBar, HeadItem } from '@/component/shared/siteShell/headBar/headBar';
import { RegionContainer } from '@/pages/regSwitch/regSwitch';
import { LayerSwitch } from '@/component/layerSwitch/layerSwitch';
import { LocatorButton } from '@/pages/locator';
import { Detail } from '@/pages/detail/detail';
import FilterListDesktop from '@/pages/filterList/filterList.desktop';
import {
    useSetIsUserGuideOpen,
    useMobileDrawerSnapIndex,
    useIsUserGuideOpen,
    useUiPrefsStore,
} from '@/store/uiPrefs';

import { useLocale, useTranslateUI } from '@/locale';
import { useDevice } from '@/platform/device';
import { initTheme, cleanupTheme, toggleTheme } from '@/platform/theme';
import { useAppPictureInPicture } from '@/platform/pictureInPicture';
import { Shortcut } from '@/component/shortcut';
import { modKey } from '@/platform/shortcuts';
import { openOemAccountModal } from '@/component/shared/account/authEvents';
import { useAuthStore } from '@/store/auth';
import {
    type NotificationUnreadCounts,
} from '@/services/notifications/client';

import LoginIcon from '@/assets/logos/login.svg?react';
import hideUI from '@/assets/logos/hideUI.svg?react';
import NotificationIcon from '@/assets/logos/group.svg?react';
import Darkmode from '@/assets/logos/darkmode.svg?react';
import i18n from '@/assets/logos/i18n.svg?react';
import Guide from '@/assets/logos/guide.svg?react';
import SettingsIcon from '@/assets/logos/settings.svg?react';
import AnnouncementIcon from '@/assets/logos/announce.svg?react';
import { useAnnouncementFlow } from '@/pages/uiOverlay/useAnnFlow';
import { shouldSuppressInitialAutoOverlays } from '@/services/routing';
import ScopeIndicator from '@/pages/scopeIndicator/ScopeIndicator';
import HeatmapControls from '@/pages/heatmap/HeatmapControls';
import type { MapScope, MapView } from '@/services/routing/mapView';

const loadAnnouncement = withModuleRecovery(() => import('@/pages/announcement/announcement'));

interface UIOverlayProps {
    map?: L.Map;
    isSidebarOpen: boolean;
    visible?: boolean;
    showVisibilityControl?: boolean;
    layerOverview?: boolean;
    onToggleUI?: () => void;
    userGuideReady?: boolean;
    mapControls?: (sidebarOpen: boolean) => React.ReactNode;
    mapLegend?: React.ReactNode;
    compactLayers?: boolean;
    onSelectView?: (view: MapView, scope: MapScope) => void;
    onPrepareLayers?: React.ComponentProps<typeof LayerSwitch>['onPrepareLayers'];
    zoom?: ZoomMap;
    heatmapControls?: Omit<React.ComponentProps<typeof HeatmapControls>, 'visible' | 'mobile'>;
}

// Flex direction switches discretely. Measure each control on both sides
// of the change so the layer picker can move around the region picker.
function useSwitchLayout(snap: number | undefined) {
    const ref = useRef<HTMLDivElement>(null);
    const playing = useRef<Animation[]>([]);
    useLayoutEffect(() => {
        const group = ref.current;
        if (!group) return;
        const previous = group.dataset.snap;
        const view = group.ownerDocument.defaultView;
        const animate = ((previous === '0' && snap === 1) || (previous === '1' && snap === 0))
            && !group.closest('[data-phone-landscape]')
            && group.ownerDocument.documentElement.hasAttribute('data-mobile-map')
            && !view?.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const items = animate ? Array.from(group.children) : [];
        const from = items.map(item => item.getBoundingClientRect());
        playing.current.forEach(animation => animation.cancel());
        if (snap === undefined) delete group.dataset.snap;
        else group.dataset.snap = String(snap);
        const to = items.map(item => item.getBoundingClientRect());
        playing.current = items.map((item, i) => {
            const x = from[i].left - to[i].left;
            const y = from[i].top - to[i].top;
            const path: Keyframe[] = [{ transform: `translate3d(${x}px, ${y}px, 0)` }];
            if (x) path.push(snap === 1
                ? { transform: `translate3d(0, ${y * .85}px, 0)`, offset: .35 }
                : { transform: `translate3d(${x}px, ${y * .15}px, 0)`, offset: .65 });
            path.push({ transform: 'translate3d(0, 0, 0)' });
            const animation = item.animate(path, { duration: 280, easing: 'cubic-bezier(.3, 0, .2, 1)' });
            animation.pause();
            return animation;
        });
        if (!view || !playing.current.length) return undefined;
        // WebKit can spend the first frame laying out a newly opened drawer.
        // Start the clock after that paint so the switches don't skip the move.
        let frame = view.requestAnimationFrame(() => {
            frame = view.requestAnimationFrame(() => playing.current.forEach(animation => animation.play()));
        });
        return () => view.cancelAnimationFrame(frame);
    }, [snap]);
    return ref;
}

const UIOverlay: React.FC<UIOverlayProps> = ({
    map,
    isSidebarOpen,
    visible = true,
    showVisibilityControl = true,
    layerOverview = false,
    onToggleUI,
    userGuideReady = false,
    mapControls,
    mapLegend,
    compactLayers = false,
    onSelectView,
    onPrepareLayers,
    zoom,
    heatmapControls,
}) => {
    const t = useTranslateUI();
    const locale = useLocale();
    const [langOpen, setLangOpen] = useState(false);
    const [notifyOpen, setNotifyOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [announcementRequested, setAnnouncementRequested] = useState(false);
    const [announcementMounted, setAnnouncementMounted] = useState(false);
    const { value: announcementModule, failed: announcementModuleFailed } = useModuleImport(loadAnnouncement, announcementRequested);
    const AnnouncementModal = announcementModule?.default;
    const {
        announcements,
        hasUnreadAnnouncement,
        setHasUnreadAnnouncement,
        announcementChecked,
        announcementUnavailable,
        retryAnnouncements,
    } = useAnnouncementFlow(locale);
    const announcementFailed = announcementUnavailable || announcementModuleFailed;
    const announcementOpen = Boolean(visible && announcementRequested && announcementChecked && !announcementFailed && AnnouncementModal);
    const announcementPending = announcementRequested && !announcementOpen && !announcementFailed;
    const { isMobile } = useDevice();
    const mobileLayout = isMobile || compactLayers;
    const sessionUser = useAuthStore((state) => state.sessionUser);
    const [notificationUnread, setNotificationUnread] = useState<NotificationUnreadCounts>({
        system: 0,
        community: 0,
        total: 0,
    });
    const pictureInPicture = useAppPictureInPicture(map);
    const setIsUserGuideOpen = useSetIsUserGuideOpen();
    const isUserGuideOpen = useIsUserGuideOpen();
    const setIsAnnouncementOpen = useUiPrefsStore((s) => s.setIsAnnouncementOpen);
    const setAnnouncementFlowReady = useUiPrefsStore((s) => s.setAnnouncementFlowReady);
    const mobileDrawerSnapIndex = useMobileDrawerSnapIndex();
    const switchArea = useSwitchLayout(mobileLayout && !compactLayers ? mobileDrawerSnapIndex ?? 0 : undefined);
    const [autoOpenedOnce, setAutoOpenedOnce] = useState(false);
    const [suppressInitialAutoOpen] = useState(shouldSuppressInitialAutoOverlays);
    const autoRequestAnnouncement = visible && announcementChecked && !announcementUnavailable && userGuideReady &&
        !isUserGuideOpen && !suppressInitialAutoOpen && hasUnreadAnnouncement && !autoOpenedOnce;

    useEffect(() => {
        setAnnouncementFlowReady(false);
    }, [locale, setAnnouncementFlowReady]);

    useEffect(() => {
        if (!autoRequestAnnouncement) return;
        setAnnouncementRequested(true);
        setAutoOpenedOnce(true);
    }, [autoRequestAnnouncement]);

    const handleHideUI = () => {
        onToggleUI?.();
    };
    const handleNotification = () => setNotifyOpen(true);

    const [isDark, setIsDark] = useState(false);

    useEffect(() => {
        initTheme();
        setIsDark(document.documentElement.getAttribute('data-theme') === 'dark');
        return () => cleanupTheme();
    }, []);

    const handleDarkMode = () => {
        toggleTheme();
        setIsDark((prev) => !prev);
    };
    const handleLanguage = () => setLangOpen(true);
    const handleHelp = () => setIsUserGuideOpen(true);
    const handleSettings = () => setSettingsOpen(true);
    const handleAnnouncement = () => {
        if (announcementUnavailable) retryAnnouncements();
        setAnnouncementRequested(true);
    };
    const closeAnnouncement = () => setAnnouncementRequested(false);
    const layoutSidebarOpen = !mobileLayout && isSidebarOpen;
    const fullModalActionsDisabled = pictureInPicture.active;
    const hideUIShortcutKeys = [
        { label: modKey(), variant: 'mod' as const },
        { label: 'H' },
    ];
    const hideUITooltip = (
        <span className={styles.shortcutTooltip}>
            <span>{t('headbar.hideUI')}{'\u2002'}</span>
            <Shortcut keys={hideUIShortcutKeys} scale={0.72} />
        </span>
    );

    useEffect(() => {
        if (announcementOpen) {
            setAnnouncementMounted(true);
        }
    }, [announcementOpen]);

    useEffect(() => {
        if (!announcementPending) return;
        const cancel = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setAnnouncementRequested(false);
        };
        document.addEventListener('keydown', cancel);
        return () => document.removeEventListener('keydown', cancel);
    }, [announcementPending]);

    useEffect(() => {
        setIsAnnouncementOpen(announcementOpen);
        if (!autoRequestAnnouncement && !announcementOpen && !announcementPending && announcementChecked && userGuideReady) {
            setAnnouncementFlowReady(true);
        }
    }, [autoRequestAnnouncement, announcementOpen, announcementPending, announcementChecked, userGuideReady, setIsAnnouncementOpen, setAnnouncementFlowReady]);

    useEffect(() => {
        if (visible) return;
        // UserGuide pauses itself while the UI is hidden and resumes at the same step.
        setLangOpen(false);
        setNotifyOpen(false);
        setSettingsOpen(false);
        setAnnouncementRequested(false);
    }, [visible]);

    return (
        <UIOverlayLayer mobile={mobileLayout} sidebarOpen={layoutSidebarOpen}>
            {/* Headbar */}
            {(visible || showVisibilityControl) && (
                <div className={styles.headbarHost}>
                    <HeadBar compact={!visible}>
                        <HeadItem
                            icon={LoginIcon}
                            iconScale={0.85}
                            onClick={openOemAccountModal}
                            tooltip={t(sessionUser ? 'headbar.profile' : 'headbar.auth')}
                            disabled={fullModalActionsDisabled}
                            guideKey='auth'
                        />
                        <HeadItem
                            icon={hideUI}
                            onClick={handleHideUI}
                            tooltip={hideUITooltip}
                            ariaLabel={`${t('headbar.hideUI')} (${modKey()}+H)`}
                            guideKey='hide-ui'
                        />
                        <HeadItem
                            icon={NotificationIcon}
                            onClick={handleNotification}
                            tooltip={t('headbar.notification')}
                            badge={notificationUnread.total > 0}
                            guideKey='notify'
                        />
                        <HeadItem
                            icon={Darkmode}
                            onClick={handleDarkMode}
                            tooltip={isDark ? t('headbar.lightmode') : t('headbar.darkmode')}
                            guideKey='dark-mode'
                        />
                        <HeadItem
                            icon={i18n}
                            onClick={handleLanguage}
                            tooltip={t('headbar.language')}
                            guideKey='language'
                        />
                        <HeadItem
                            icon={Guide}
                            onClick={handleHelp}
                            tooltip={t('headbar.help')}
                            disabled={fullModalActionsDisabled}
                            guideKey='help'
                        />
                        <HeadItem
                            icon={AnnouncementIcon}
                            onClick={handleAnnouncement}
                            tooltip={t('headbar.announcement')}
                            badge={hasUnreadAnnouncement}
                            disabled={fullModalActionsDisabled || announcementPending}
                            guideKey='announcement'
                        />
                        <HeadItem
                            icon={SettingsIcon}
                            onClick={handleSettings}
                            tooltip={t('headbar.settings')}
                            guideKey='settings'
                        />
                    </HeadBar>
                </div>
            )}

            <div
                className={`${styles.overlayContent} ${!visible ? styles.hidden : ''}`}
                aria-hidden={!visible}
                inert={!visible}
            >
                {/* Scale Component */}
                {(map || zoom) && <Scale map={map} zoom={zoom} mobile={mobileLayout} />}
                <div className={compactLayers ? styles.mobileLayerHud : styles.layerHud}
                    data-layer-mobile-hud={compactLayers ? '' : undefined}>
                    {/* The mobile planar map renders Detail inside SideBarMobile. */}
                    {(!mobileLayout || compactLayers) && <Detail
                        className={compactLayers ? styles.mobileLayerDetail : undefined}
                        suspended={compactLayers && layerOverview}
                        onPreviewLayer={!mobileLayout && !mapControls && onSelectView
                            ? (scope) => onSelectView('layers', { ...scope, layerMode: 'region' }) : undefined} />}
                    {compactLayers ? mapLegend : mapLegend && <div className={styles.mapLegend}>{mapLegend}</div>}
                </div>

                {/* Switch Area: wrap both Region and Layer switches */}
                {!mobileLayout && (
                    <div className={styles.switchArea} data-map-left-chrome>
                        {mapControls ? mapControls(layoutSidebarOpen) : <>
                            <RegionContainer isSidebarOpen={layoutSidebarOpen} onSelectView={onSelectView} />
                            <LayerSwitch isSidebarOpen={layoutSidebarOpen} onSelectView={onSelectView} onPrepareLayers={onPrepareLayers} />
                        </>}
                        <LocatorButton variant="desktop" isSidebarOpen={layoutSidebarOpen} />
                        {heatmapControls && <HeatmapControls visible={visible} {...heatmapControls} />}
                    </div>
                )}
                {mobileLayout && (
                    <div data-layer-fit data-map-left-chrome={!compactLayers ? '' : undefined} className={compactLayers ? `${styles.switchArea} ${styles.compactLayerSwitchArea}` : styles.switchArea}
                        ref={switchArea}>
                        {mapControls ? mapControls(false) : <>
                            <RegionContainer isSidebarOpen={false} onSelectView={onSelectView} />
                            <LayerSwitch isSidebarOpen={false} onSelectView={onSelectView} onPrepareLayers={onPrepareLayers} />
                        </>}
                        {heatmapControls && <HeatmapControls visible={visible} mobile {...heatmapControls} />}
                    </div>
                )}
                {mobileLayout && <LocatorButton variant="mobile" />}

                {/* Filter List: hide on mobile (rendered inside SideBarMobile) */}
                {!mobileLayout && <FilterListDesktop isSidebarOpen={isSidebarOpen} />}
                {!layerOverview && <ScopeIndicator reserveSpace={mobileLayout} />}
            </div>

            {/* Language Modal */}
            <LanguageModal
                open={langOpen}
                onClose={() => setLangOpen(false)}
                onChange={(o) => setLangOpen(o)}
                onSelected={(lang) => {
                    console.log('Language switched to:', lang);
                }}
            />

            {/* Notification Modal */}
            <NotifyModal
                open={notifyOpen}
                onClose={() => setNotifyOpen(false)}
                onChange={(o) => setNotifyOpen(o)}
                onUnreadChange={setNotificationUnread}
            />

            {/* Settings Modal */}
            <SettingsModal
                open={settingsOpen}
                onClose={() => setSettingsOpen(false)}
                onChange={(o) => setSettingsOpen(o)}
            />

            {/* Announcement Modal */}
            {(announcementMounted || announcementOpen) && AnnouncementModal && (
                <ErrorBoundary resetKeys={[announcementOpen]}>
                    <AnnouncementModal
                        open={announcementOpen}
                        onClose={closeAnnouncement}
                        onHasUnread={setHasUnreadAnnouncement}
                        announcements={announcements}
                    />
                </ErrorBoundary>
            )}
            {visible && announcementRequested && announcementFailed && (
                <Banner content={<span role="alert">{t('announcement.loadFailed')}</span>}
                    {...(announcementModuleFailed ? {
                        action: <PillButton onClick={() => window.location.reload()}>{t('common.reloadPage')}</PillButton>,
                    } : { onClose: closeAnnouncement })} />
            )}
        </UIOverlayLayer>
    );
};

export default UIOverlay;
