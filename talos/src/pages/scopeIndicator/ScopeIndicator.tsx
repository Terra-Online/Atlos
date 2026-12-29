import { useTranslateGame, useTranslateUI } from '@/locale';
import { useMarkerStore } from '@/store/marker';
import { getSubregionName } from '@/services/map/subregionLabel';
import { RubyText } from '@/locale/RubyText';
import styles from '@/pages/scopeIndicator/ScopeIndicator.module.scss';

const ScopeIndicator = ({ reserveSpace = false }: { reserveSpace?: boolean }) => {
    const tUI = useTranslateUI();
    const tGame = useTranslateGame();
    const visibleSubregionKey = useMarkerStore((state) => state.visibleSubregionKey);
    if (!visibleSubregionKey) return null;

    const regionName = getSubregionName(visibleSubregionKey, tGame);
    const scopeLabel = String(tUI('contextMenu.scopeLabel') || '{region}');
    const [prefix, suffix = ''] = scopeLabel.split('{region}');
    const clearScopeLabel = String(tUI('contextMenu.showAllSubregions'));

    return (
        <div data-layer-fit={reserveSpace || undefined} className={styles.indicator} role="status">
            {prefix && <span>{prefix}</span>}
            <button
                type="button"
                aria-label={clearScopeLabel}
                onClick={() => useMarkerStore.getState().setVisibleSubregionKey(null)}
            >
                <RubyText text={regionName} />
            </button>
            {suffix && <span>{suffix}</span>}
        </div>
    );
};

export default ScopeIndicator;
