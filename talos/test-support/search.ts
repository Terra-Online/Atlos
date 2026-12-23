// Grouped and unique hits, archive snippets, and CJK text.
const docs = [
    ['ore-a', 'ore-a', 'ore', 'collection', 'Copper ore 铜矿石', 'copper ore 铜矿石', '', '', 'Valley_4', 'VL_A', '', '铜矿石'],
    ['ore-b', 'ore-b', 'ore', 'collection', 'Copper ore 铜矿石', 'copper ore 铜矿石', '', '', 'Wuling', 'WL_A', '', '铜矿石'],
    ['archive-a', 'archive-a', 'report', 'files', 'Field report', 'research report', 'Mineral studies', 'Mineral studies', 'Valley_4', 'VL_A', 'Field report\nCopper ore grows near the river. 铜矿石出现在河边。', '铜矿石'],
];

export const searchDocs = {
    v: 2,
    n: docs.length,
    c: docs[0].map((_, field) => field === 11
        ? { d: ['铜矿石'], i: docs.map(() => 0) }
        : docs.map((doc) => doc[field])),
};

export const markerTypes = {
    ore: { icon: 'copper_spot', category: { main: 'collection' } },
    report: { icon: 'report', ctgr: 'Mineral studies', category: { main: 'files' } },
};

const names: Record<string, string> = {
    'markerType.key.ore': 'Copper ore 铜矿石',
    'markerType.key.report': 'Field report',
    'markerType.FileCtgr.mineral_studies': 'Mineral studies',
    'region.VL.sub.A.name': 'Valley mine',
    'region.WL.sub.A.name': 'Wuling mine',
};
export const translateGame = (key: string) => names[key] ?? '';
