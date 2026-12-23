import { REGION_DICT, SUBREGION_DICT } from '@/data/map';
import { mapRegionKeyToLocaleCode } from '@/data/map/label/placeIndex';
import { plainRubyText } from '@/lib/i18n/ruby.js';

export const getSubregionName = (
    subregionId: string,
    translateGame: (key: string) => string,
): string => {
    const regionKey = Object.entries(REGION_DICT).find(([, region]) => (
        region.subregions.includes(subregionId)
    ))?.[0];
    const regionCode = mapRegionKeyToLocaleCode(regionKey);
    const subregionCode = SUBREGION_DICT[subregionId]?.name;
    if (!regionCode) return subregionId;
    const translated = translateGame(subregionCode
        ? `region.${regionCode}.sub.${subregionCode}.name`
        : `region.${regionCode}.sub.name`);
    return typeof translated === 'string' && translated.trim() ? translated : subregionId;
};

export const getSubregionLabel = (...args: Parameters<typeof getSubregionName>): string =>
    plainRubyText(getSubregionName(...args));
