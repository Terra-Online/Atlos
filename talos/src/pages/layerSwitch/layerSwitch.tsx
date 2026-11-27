import IconButton from '@/component/button/IconButton';
import React, { useMemo } from 'react';
import styles from '@/component/regionSwitch/regionSwitch.module.scss';
import { useCurrentLayer, useSetCurrentLayer, useLayerStore, type LayerType } from '@/store/layer';
import classNames from 'classnames';
import LayerIcon from '@/assets/images/UI/layer.svg?react';
import SatelliteIcon from '@/assets/logos/_Satellite.svg?react';
import LayerPreviewIcon from '@/assets/logos/_LayerPreview.svg?react';
import { getAvailableLayers, hasSatelliteTiles } from '@/services/map/tileCoverage';
import { useForceLayerSubOpen } from '@/store/uiPrefs';
import useRegion from '@/store/region';
import { useMarkerStore } from '@/store/marker';
import { hasLayerPreview, mapViewUrl } from '@/services/routing/mapView';
import { useDevice } from '@/platform/device';
import PopoverTooltip from '@/component/popover/popover';
import { useTranslateUI } from '@/locale';
import { useSwitchMenu } from '@/pages/regSwitch/useSwitchMenu';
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
}> = ({ isSidebarOpen, selection, layerPreview = false }) => {
    const { isMobile } = useDevice();
    const t = useTranslateUI();
    const { currentRegionKey, currentSubregionKey } = useRegion();
    const visibleSubregionKey = useMarkerStore((state) => state.visibleSubregionKey);
    const scope = { regionKey: currentRegionKey, subregionKey: currentSubregionKey ?? visibleSubregionKey };
    const previewTarget = hasLayerPreview(currentRegionKey)
        ? mapViewUrl(layerPreview ? 'map' : 'layers', scope, window.location)
        : undefined;
    const storedLayer = useCurrentLayer();
    const currentLayer = selection?.layer ?? storedLayer;
    const satellite = useLayerStore((state) => state.satellite);
    const setSatellite = useLayerStore((state) => state.setSatellite);
    const supportsSatellite = (layerPreview || !selection) && hasSatelliteTiles(currentRegionKey);
    const satelliteActive = !layerPreview && supportsSatellite && satellite && currentLayer === 'M';
    const setStoredLayer = useSetCurrentLayer();
    const setCurrentLayer = selection?.select ?? setStoredLayer;
    const forceLayerSubOpen = useForceLayerSubOpen();

    // Get available layers for current region
    const availableLayers = selection?.layers ?? getAvailableLayers(currentRegionKey);
    const hasSubmenu = availableLayers.length > 1 || availableLayers[0] !== 'M';
    const menu = useSwitchMenu(hasSubmenu);
    const open = hasSubmenu && (menu.activeKey !== null || forceLayerSubOpen);
    const submenu = usePresence({ open, exitDuration: 200 });

    const layerIndex = useMemo(
        () => availableLayers.indexOf(currentLayer),
        [currentLayer, availableLayers],
    );

    if (!hasSubmenu && !supportsSatellite && !previewTarget) {
        return null;
    }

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
            {supportsSatellite && (
                <PopoverTooltip content={t('mapControls.satellite')} placement="left" disabled={isMobile || !isSidebarOpen}>
                    <div className={classNames(styles.regItem, satelliteActive && styles.selected)}>
                        <IconButton className={styles.mainAction} label={t('mapControls.satellite')} pressed={satelliteActive}
                            onClick={() => {
                                if (!layerPreview) {
                                    setSatellite(!satelliteActive);
                                    return;
                                }
                                const target = mapViewUrl('satellite', scope, window.location);
                                if (target) window.location.assign(target.href);
                            }}>
                            <div className={styles.icon}><SatelliteIcon /></div>
                        </IconButton>
                    </div>
                </PopoverTooltip>
            )}
            {previewTarget && (
                <PopoverTooltip content={t('mapControls.layerPreview')} placement="left" disabled={isMobile || !isSidebarOpen}>
                    <div className={classNames(styles.regItem, layerPreview && styles.selected)}>
                        <IconButton className={styles.mainAction} label={t('mapControls.layerPreview')}
                            pressed={layerPreview} onClick={() => window.location.assign(previewTarget.href)}>
                            <div className={styles.icon}><LayerPreviewIcon /></div>
                        </IconButton>
                    </div>
                </PopoverTooltip>
            )}
            {hasSubmenu && <PopoverTooltip
                content={t('mapControls.layerSelect')}
                placement="left"
                disabled={isMobile || !isSidebarOpen}
            >
                <div
                    {...menu.getItemProps('layers')}
                    className={classNames(
                        styles.regItem,
                        !satelliteActive && styles.selected,
                    )}
                >
                    <IconButton className={styles.mainAction} data-guide="layer-main-toggle" label={t('mapControls.layerSelect')} pressed={!satelliteActive} onClick={() => {
                        menu.open('layers');
                        if (selection) {
                            selection.onOpen?.();
                        } else {
                            setSatellite(false);
                            setCurrentLayer('M');
                        }
                    }}>
                        <div className={styles.icon}><LayerIcon /></div>
                    </IconButton>
                    {submenu.present && (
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
                                        layerIndex < 0 && styles.hidden,
                                    )}
                                    style={getContainerStyle(layerIndex, isMobile)}
                                ></div>
                                {availableLayers.map((layer) => {
                                    return (
                                        <button
                                            type="button"
                                            key={layer}
                                            className={classNames(
                                                styles.subregItem,
                                                currentLayer === layer && styles.selected,
                                            )}
                                            data-guide='layer-switch-item'
                                            onClick={() => {
                                                setCurrentLayer(layer);
                                            }}
                                            aria-label={`Layer ${layer}`}
                                        >
                                            <div className={styles.subregName}>{layer}</div>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                </div>
            </PopoverTooltip>}
        </div>
    );
};
