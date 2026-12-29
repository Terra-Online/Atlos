import {
    UIOverlayLayer,
    SwitchArea,
} from '@/component/shared/uiOverlay/UIOverlayLayer';
import overlayStyles from '@/component/shared/uiOverlay/UIOverlay.module.scss';
import { RegionMenu } from '@/component/regionSwitch/regionSwitch';
import { useDevice } from '@/platform/device';
import { useTranslate } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import { regionFontRuns } from '@/locale/mapFonts';

export function Regions({
    region,
    subregion,
    available,
    preparing,
    onSelect,
}: {
    region: string;
    subregion: string | null;
    available?: readonly string[];
    preparing: string | null;
    onSelect: (region: string, subregion?: string) => void;
}) {
    const { isMobile } = useDevice();
    const t = useTranslate();
    const fonts = useFontRegion(regionFontRuns(t));
    return (
        <UIOverlayLayer mobile={isMobile} sidebarOpen={false}>
            <div className={overlayStyles.overlayContent}>
                <SwitchArea
                    style={{
                        top: 'max(26%, calc(var(--world-minimap-height, 0px) + 16px))',
                        transition: 'top var(--world-minimap-motion)',
                    }}
                >
                    <div ref={fonts} className='world-regions'>
                        <RegionMenu
                            currentRegionKey={region}
                            currentSubregionKey={subregion}
                            available={available}
                            isSidebarOpen={false}
                            preparing={preparing}
                            onSelect={onSelect}
                        />
                    </div>
                </SwitchArea>
            </div>
        </UIOverlayLayer>
    );
}
