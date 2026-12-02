import useRegion from '@/store/region';
import { MapCore } from '@/services/map/core/map';
import { DEFAULT_REGION, REGION_DICT, SUBREGION_DICT } from '@/data/map';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { createHighlight } from '@/pages/map/visual';
import { useMarkerStore } from '@/store/marker';
import { useMarker } from '@/pages/map/useMarker';
import { useTriggerBoundary, useTriggerCluster } from '@/store/uiPrefs';
import { useCurrentLayer, useLayerStore } from '@/store/layer';
import { getInitialNavigationView, registerSharedPointMapCore } from '@/services/map';
import { getSubregionView } from '@/services/map/subregionArea';
import L from 'leaflet';

// Hook for map initialization and region management
export function useMap(element: RefObject<HTMLDivElement | null>) {
    const {
        currentRegionKey: currentRegion,
        setCurrentRegion,
        setCurrentSubregion,
        currentSubregionKey: currentSubregion,
    } = useRegion();

    const triggerBoundary = useTriggerBoundary();
    const triggerCluster = useTriggerCluster();
    const currentLayer = useCurrentLayer();
    const satellite = useLayerStore((state) => state.satellite);
    const mapRef = useRef<MapCore | null>(null);
    const [LMap, setLMap] = useState<L.Map | null>(null);
    const [mapInitialized, setMapInitialized] = useState(false);

    // initMap
    useEffect(() => {
        const ele = element.current;
        if (!ele || mapRef.current) return;

        const { currentRegionKey: regionId, subregionSwitchRequest } = useRegion.getState();
        const view = getSubregionView(regionId, subregionSwitchRequest);
        mapRef.current = new MapCore(ele, {
            initialView: getInitialNavigationView() ?? (view && { regionId, view }),
            onSwitchCurrentMarker: (marker) => {
                useMarkerStore.getState().setCurrentActivePoint(marker);
            },
        });
        const core = mapRef.current;
        const unregister = registerSharedPointMapCore(core);
        setLMap(mapRef.current.map);
        setMapInitialized(true);
        return () => {
            unregister();
            core.destroy();
            if (mapRef.current === core) mapRef.current = null;
            setLMap(null);
            setMapInitialized(false);
        };
    }, [element]);

    // 初始化地图区域（只在地图初始化或区域切换时触发）
    useEffect(() => {
        if (!mapRef.current) return;
        const target = currentRegion ?? DEFAULT_REGION;
        useMarkerStore.getState().setVisibleSubregionKey(null);
        void mapRef.current.switchRegion(target);
    }, [currentRegion]);

    // 抽出的useMarker用来管理点位逻辑
    useMarker(mapRef.current, currentRegion, mapInitialized);

    // 监听子区域切换请求
    const subregionSwitchRequest = useRegion((state) => state.subregionSwitchRequest);
    const clearSubregionSwitchRequest = useRegion((state) => state.clearSubregionSwitchRequest);

    useEffect(() => {
        if (!subregionSwitchRequest || !mapRef.current || !mapInitialized) return;

        let cancelled = false;
        const subregionId = subregionSwitchRequest;
        const subregion = SUBREGION_DICT[subregionId];
        if (!subregion) {
            clearSubregionSwitchRequest();
            return;
        }

        // 找到该子区域所属的主区域
        let targetRegionKey = currentRegion;
        for (const [regionKey, regionConfig] of Object.entries(REGION_DICT)) {
            if (regionConfig.subregions.includes(subregionId)) {
                targetRegionKey = regionKey;
                break;
            }
        }

        // 内部选择函数
        const selectSubregionInternal = (regionKey: string) => {
            const subregion = SUBREGION_DICT[subregionId];
            if (!subregion || !mapRef.current) return;

            setCurrentSubregion(subregion.id);

            const view = getSubregionView(regionKey, subregionId);
            if (view) {
                const { map } = mapRef.current;
                if (map.getZoom() !== view.zoom || !map.getCenter().equals(view)) {
                    mapRef.current.setMapView(view);
                }
                createHighlight(mapRef.current.map, subregion, REGION_DICT[regionKey]);
            }
        };

        // 如果子区域不属于当前主区域，先切换主区域
        const run = async () => {
            const mapCore = mapRef.current;
            if (mapCore && (targetRegionKey !== currentRegion || mapCore.currentRegionId !== targetRegionKey)) {
                // 直接切换地图区域并等待底图加载完成，避免使用任意超时
                const regionApplied = await mapCore.switchRegion(targetRegionKey);
                if (regionApplied === false || cancelled) return;
                // 同步更新 store 状态（不会重复切换，下面的 effect 有去重）
                if (targetRegionKey !== currentRegion) setCurrentRegion(targetRegionKey);
            }
            if (cancelled) return;
            selectSubregionInternal(targetRegionKey);
            mapCore?.map.fire('talos:subregionSwitched', { subregionId });
            clearSubregionSwitchRequest();
        };
        void run();
        return () => { cancelled = true; };
    }, [subregionSwitchRequest, currentRegion, mapInitialized, setCurrentRegion, setCurrentSubregion, clearSubregionSwitchRequest]);

    // 监听边界显示触发器状态
    useEffect(() => {
        if (!mapRef.current || !mapInitialized) return;

        if (triggerBoundary) {
            mapRef.current.showSubregionBoundaries();
        } else {
            mapRef.current.hideSubregionBoundaries();
        }
    }, [triggerBoundary, mapInitialized, currentRegion]);

    // 监听聚合触发器状态
    useEffect(() => {
        if (!mapRef.current || !mapInitialized) return;

        if (triggerCluster) {
            mapRef.current.enableMarkerClustering();
        } else {
            mapRef.current.disableMarkerClustering();
        }
    }, [triggerCluster, mapInitialized]);

    // 监听图层切换
    useEffect(() => {
        if (!mapRef.current || !mapInitialized) return;
        void mapRef.current.switchLayer(currentLayer);
    }, [currentLayer, satellite, mapInitialized]);

    return {
        map: LMap,
        currentRegion,
        currentSubregion,
        setCurrentRegion,
        setCurrentSubregion,
    };
}
