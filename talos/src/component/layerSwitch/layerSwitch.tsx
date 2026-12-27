import IconButton from '@/component/button/IconButton';
import type React from 'react';
import { useEffect } from 'react';
import styles from '@/component/regionSwitch/regionSwitch.module.scss';
import { useCurrentLayer, useSetCurrentLayer, useLayerStore, type LayerType } from '@/store/layer';
import classNames from 'classnames';
import LayerIcon from '@/assets/images/UI/layer.svg?react';
import SatelliteIcon from '@/assets/logos/_Satellite.svg?react';
import ThemeIcon from '@/assets/logos/darkmode.svg?react';
import { subscribeTheme, useTheme } from '@/platform/useTheme';
import { isNightSatellite } from '@/services/map/satellite';
import LayerPreviewIcon from '@/assets/logos/_Hakoniwa.svg?react';
import { getAvailableLayers, hasSatelliteTiles } from '@/services/map/tileCoverage';
import { useForceLayerSubOpen, useUiPrefsStore } from '@/store/uiPrefs';
import useRegion from '@/store/region';
import { useMarkerStore } from '@/store/marker';
import { hasLayerPreview, type MapScope, type MapView } from '@/services/routing/mapView';
import { useDevice } from '@/platform/device';
import PopoverTooltip from '@/component/popover/popover';
import { useTranslateUI } from '@/locale';
import { useSwitchMenu } from '@/component/regionSwitch/useSwitchMenu';
import { preparePlanar } from '@/services/map/preparePlanar';
import { usePresence } from '@/lib/dom/usePresence';
const getContainerStyle = (selectedIndex: number, isMobile: boolean) => {
    if (selectedIndex < 0) return {};

    const itemHeight = 2.5; // rem
    const itemGap = 0.6; // rem
    const mobileItemHeight = 2.25; // rem
    const mobileItemGap = 0.4; // rem

    const top = isMobile
        ? selectedIndex * (mobileItemHeight + mobileItemGap) + mobileItemHeight / 2
        : selectedIndex * (itemHeight + itemGap) + itemHeight / 2;

    return {
        transform: `translateY(calc(${top}rem - 50%))`,
    };
};

export const LayerSwitch: React.FC<{
    isSidebarOpen: boolean;
    layerPreview?: boolean;
    selection?: { layers: readonly LayerType[]; layer: LayerType; select: (layer: LayerType) => void; onOpen?: () => void };
    viewScope?: MapScope;
    onSelectView?: (view: MapView, scope: MapScope) => void;
    onPrepareLayers?: (scope?: MapScope, action?: 'press') => void;
}> = ({ isSidebarOpen, selection, viewScope, layerPreview = false, onSelectView, onPrepareLayers }) => {
    const { isMobile } = useDevice();
    const t = useTranslateUI();
    const { currentRegionKey, currentSubregionKey } = useRegion();
    const visibleSubregionKey = useMarkerStore((state) => state.visibleSubregionKey);
    const scope = viewScope ?? { regionKey: currentRegionKey, subregionKey: currentSubregionKey ?? visibleSubregionKey };
    const supportsPreview = hasLayerPreview(scope.regionKey);
    const storedLayer = useCurrentLayer();
    const currentLayer = selection?.layer ?? storedLayer;
    const satellite = useLayerStore((state) => state.satellite);
    const supportsSatellite = hasSatelliteTiles(scope.regionKey);
    const hasNight = supportsSatellite && hasSatelliteTiles(scope.regionKey, 'night');
    const theme = useTheme();
    const night = useUiPrefsStore((prefs) => isNightSatellite(prefs, theme));
    useEffect(() => subscribeTheme(() => {
        const prefs = useUiPrefsStore.getState();
        if (prefs.prefsSatelliteTheme && prefs.satelliteOverride !== undefined) {
            useUiPrefsStore.setState({ satelliteOverride: undefined });
        }
    }), []);
    const activeView = layerPreview ? 'layers' : supportsSatellite && satellite && currentLayer === 'M' ? 'satellite' : 'map';
    const setStoredLayer = useSetCurrentLayer();
    const setCurrentLayer = selection?.select ?? setStoredLayer;
    const forceLayerSubOpen = useForceLayerSubOpen();

    const availableLayers = selection?.layers ?? getAvailableLayers(scope.regionKey);
    const hasSubmenu = availableLayers.length > 1 || availableLayers[0] !== 'M';
    const floorMenuView = layerPreview ? 'layers' : 'map';
    const menu = useSwitchMenu(hasSubmenu || hasNight);
    const themeOpen = hasNight && menu.activeKey === 'satellite';
    const floorsOpen = hasSubmenu && !themeOpen && (menu.activeKey === 'layers' || forceLayerSubOpen);
    const floors = usePresence({ open: floorsOpen, exitDuration: 200 });
    const themes = usePresence({ open: themeOpen, exitDuration: 200 });
    const layerIndex = availableLayers.indexOf(currentLayer);

    if (!hasSubmenu && !supportsSatellite && !supportsPreview && !layerPreview) {
        return null;
    }

    const switchView = (view: MapView) => {
        if (view === 'satellite' && hasNight) {
            menu.open('satellite');
            if (activeView === 'satellite') return;
        }
        if (hasSubmenu && view === floorMenuView) menu.open('layers');
        if (view === 'layers' && layerPreview) {
            selection?.onOpen?.();
        } else if (view === 'layers' || layerPreview) {
            onSelectView?.(view, scope);
        } else if (view === 'satellite') {
            if (onSelectView) onSelectView(activeView === 'satellite' ? 'map' : 'satellite', scope);
            else useLayerStore.getState().setRegionView(scope.regionKey, activeView === 'satellite' ? 'map' : 'satellite');
        } else if (selection) {
            selection.onOpen?.();
        } else if (onSelectView) {
            onSelectView('map', scope);
        } else {
            useLayerStore.getState().setRegionView(scope.regionKey, 'map');
            setCurrentLayer('M');
        }
    };
    const modes = [
        { view: 'satellite', label: t('mapControls.satellite'), Icon: SatelliteIcon, supported: supportsSatellite },
        { view: 'layers', label: t('mapControls.layerPreview'), Icon: LayerPreviewIcon, supported: supportsPreview || layerPreview },
        { view: 'map', label: t('mapControls.mainMap'), Icon: LayerIcon, supported: true },
    ] as const;

    return (
        <div
            ref={menu.ref}
            className={classNames(
                styles.regswitch,
                styles.layerswitch,
                isMobile && styles.mobile,
                isSidebarOpen && styles.sidebarOpen,
            )}
        >
            <div className={classNames(styles.regLabel, styles.layerLabel)}></div>
            {modes.filter(({ supported }) => supported).map(({ view, label, Icon }) => {
                const opensFloors = hasSubmenu && view === floorMenuView;
                const opensTheme = hasNight && view === 'satellite';
                const menuKey = opensTheme ? 'satellite' : opensFloors ? 'layers' : null;
                const open = opensTheme ? themeOpen : floorsOpen;
                const submenu = opensTheme ? themes : floors;
                const selectedIndex = opensTheme ? Number(night) : layerIndex;
                const selected = activeView === view;
                const planarIntent = layerPreview && view !== 'layers';
                const prepare = view === 'layers' && !layerPreview ? onPrepareLayers : undefined;
                return <PopoverTooltip key={view} content={label} placement="left" disabled={isMobile || !isSidebarOpen}>
                    <div
                        {...(menuKey ? menu.getItemProps(menuKey) : {})}
                        className={classNames(styles.regItem, selected && styles.selected)}
                    >
                        <IconButton className={styles.mainAction} data-guide={opensFloors ? 'layer-main-toggle' : undefined}
                            label={label} pressed={selected} aria-expanded={menuKey ? open : undefined}
                            onPointerEnter={planarIntent ? (event) => {
                                if (event.pointerType !== 'touch' && event.buttons === 0 &&
                                    window.matchMedia('(any-hover: hover)').matches) preparePlanar();
                            } : prepare && ((event) => {
                                if (event.pointerType !== 'touch' && !event.buttons) prepare(scope);
                            })}
                            onPointerDown={prepare && ((event) => {
                                if (event.isPrimary && event.button === 0) prepare(scope, 'press');
                            })}
                            onPointerCancel={prepare && (() => prepare())}
                            onPointerLeave={prepare && ((event) => {
                                // Touch sends pointerleave on release, just before the click.
                                if (event.pointerType !== 'touch') prepare();
                            })}
                            onFocus={planarIntent ? (event) => {
                                if (event.currentTarget.matches(':focus-visible')) preparePlanar();
                            } : prepare && ((event) => {
                                if (event.currentTarget.matches(':focus-visible')) prepare(scope);
                            })}
                            onBlur={prepare && (() => prepare())}
                            onClick={() => switchView(view)}>
                            <div className={styles.icon}><Icon /></div>
                        </IconButton>
                        {menuKey && submenu.present && (
                            <div
                                className={styles.subregionSwitchContainer}
                                data-state={submenu.phase}
                                inert={!open}
                                aria-hidden={!open}
                                onClick={(e) => {
                                    e.stopPropagation();
                                }}
                            >
                                <div className={styles.subregionSwitch}>
                                    <div
                                        className={classNames(
                                            styles.indicator,
                                            selectedIndex < 0 && styles.hidden,
                                        )}
                                        style={getContainerStyle(selectedIndex, isMobile)}
                                    ></div>
                                    {opensTheme ? (['light', 'dark'] as const).map((mode, index) => (
                                        <IconButton key={mode} label={t(`settings.theme.${mode}`)}
                                            title={t(`settings.theme.${mode}`)}
                                            className={classNames(styles.subregItem, selectedIndex === index && styles.selected)}
                                            pressed={selectedIndex === index}
                                            onClick={() => {
                                                useUiPrefsStore.setState({ satelliteOverride: mode });
                                                if (!selected) switchView('satellite');
                                            }}>
                                            <span className={styles.subregIcon} data-pref={mode}><ThemeIcon /></span>
                                        </IconButton>
                                    )) : availableLayers.map((layer) => (
                                        <button
                                            type="button"
                                            key={layer}
                                            className={classNames(
                                                styles.subregItem,
                                                currentLayer === layer && styles.selected,
                                            )}
                                            data-guide='layer-switch-item'
                                            onClick={() => setCurrentLayer(layer)}
                                            aria-label={`Layer ${layer}`}
                                        >
                                            <div className={styles.subregName}>{layer}</div>
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </PopoverTooltip>;
            })}
        </div>
    );
};
