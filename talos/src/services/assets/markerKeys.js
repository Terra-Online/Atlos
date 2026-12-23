/** @param {{ key: string, subIcon?: string, icon?: string }} type */
export const markerImageKey = (type) => type.subIcon ? type.key : type.icon ?? type.key;

/** @param {string} key */
export const itemIconGroup = (key) => key.endsWith('_spot') ? 'marker' : 'item';

/** @param {{ noFrame?: boolean, subIcon?: string }} type */
export const isFrameless = (type) => Boolean(type.noFrame && !type.subIcon);
