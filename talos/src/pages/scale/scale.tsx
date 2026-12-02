import { useDevice } from '@/platform/device';
import type L from 'leaflet';
import ScaleDesktop from '@/pages/scale/scale.desktop';
import ScaleMobile from '@/pages/scale/scale.mobile';
import type { ZoomMap } from '@/services/map/types';

export type { ZoomMap } from '@/services/map/types';

const Scale = ({ map, zoom = map, mobile }: { map?: L.Map; zoom?: ZoomMap; mobile?: boolean }) => {
    const { isMobile } = useDevice();
    if (!zoom) return null;
    return (mobile ?? isMobile) ? <ScaleMobile map={zoom} /> : <ScaleDesktop map={zoom} pipMap={map} />;
};

export default Scale;
