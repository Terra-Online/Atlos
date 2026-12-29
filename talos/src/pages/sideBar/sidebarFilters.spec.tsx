import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SidebarFilters, categoryCount } from './sidebarFilters';
import { SelectorRows, SidebarWindow } from './sidebarWindow';
import { SelectionLayer } from './selectionLayer';
import MarkSelector from '@/pages/markSelector/markSelector';
import type { SelectorItem } from './model';
import { useMarkerStore } from '@/store/marker';
import { useUserRecordStore } from '@/store/userRecord';
import { useUiPrefsStore } from '@/store/uiPrefs';
import useRegion from '@/store/region';
import type { TextRun } from '@/locale/fontShards';
import { installPointerCapture, installResizeObserver, setRect, setScrollMetrics } from '../../../test-support/browser';

const data = vi.hoisted(() => ({
    types: [
        { key: 'ore', category: { main: 'normal', sub: 'natural' } },
        { key: 'file_a', ctgr: 'records', rsch: 'research_001', category: { main: 'files', sub: 'archives' } },
        { key: 'file_b', ctgr: 'records', category: { main: 'files', sub: 'archives' } },
        { key: 'unavailable', ctgr: 'records', rsch: 'research_001', category: { main: 'files', sub: 'archives' } },
        { key: 'mob_a', drop: 'Hard Aggagrit', tier: 'Elite', faction: 'Aggeloi', category: { main: 'enemy', sub: 'mob' } },
        { key: 'mob_b', drop: 'Hard Aggagrit', tier: 'Common', category: { main: 'enemy', sub: 'mob' } },
    ],
    t: (key: string) => key,
    fontRuns: vi.fn<(runs: TextRun[]) => void>(),
}));
vi.mock('@/locale', () => ({ useTranslateGame: () => data.t, useTranslateUI: () => data.t, useLocale: () => 'en-US' }));
vi.mock('@/locale/useFontRegion', () => ({ useFontRegion: (runs: TextRun[]) => { data.fontRuns(runs); return () => {}; } }));
vi.mock('@/platform/pictureInPicture', () => ({ useAppDocument: () => document }));
vi.mock('@/devtools/loadDevTool', () => ({ isRecordToolEnabled: () => false }));
vi.mock('@/data/marker/stats.json', async original => {
    const { default: stats } = await original<{ default: typeof import('@/data/marker/stats.json') }>();
    return { default: { ...stats, additions: { ore: ['point-ore'] } } };
});
vi.mock('@/data/marker', async (original) => ({ ...await original<typeof import('@/data/marker')>(),
    // The fixture catalog includes real virtual-scroll rows and a type available only elsewhere.
    MARKER_TYPE_DICT: Object.fromEntries([...data.types, ...Array.from({ length: 20 }, (_, index) => ({ key: `row-${index}`, category: { main: 'normal', sub: 'natural' } }))].map(type => [type.key, type])),
    MARKER_TYPE_TREE: Object.fromEntries(['natural', 'archives', 'mob'].map(category => [category, data.types.filter(type => type.category.sub === category)])),
    DEFAULT_SUBCATEGORY_ORDER: ['natural', 'archives', 'mob'],
    REGION_TYPE_COUNT_MAP: { Valley_4: { ore: 1, file_a: 1, file_b: 1, mob_a: 1, mob_b: 1 }, Wuling: { file_b: 1, mob_b: 1 }, Dijiang: {} },
    getLoadedRegionMarkers: () => data.types.filter(type => type.key !== 'unavailable').map((type, index) => ({ id: `point-${type.key}`, type: type.key, subregId: 'VL_1', x: index, y: 0, z: 0, pos: [0, index], tier: 0 })),
}));
const markers = useMarkerStore.getState(), records = useUserRecordStore.getState(), prefs = useUiPrefsStore.getState(), region = useRegion.getState();
let resize: ReturnType<typeof installResizeObserver>, pointer: () => void;
beforeEach(() => { resize = installResizeObserver(); pointer = installPointerCapture(); data.fontRuns.mockClear(); useMarkerStore.setState({ filter: [], searchString: '' }); useUserRecordStore.setState({ activePoints: [] }); useUiPrefsStore.setState({ markFilterExpanded: { 'version-new': true, natural: true, archives: true, mob: true } }); useRegion.setState({ currentRegionKey: 'Valley_4' }); });
afterEach(() => { cleanup(); pointer(); useMarkerStore.setState(markers, true); useUserRecordStore.setState(records, true); useUiPrefsStore.setState(prefs, true); useRegion.setState(region, true); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('admits prepared categories, binds actual model counts and keeps archive children distinct from their binder', () => {
    const view = render(<SidebarFilters preparedCount={0} columns={3} />); expect(screen.queryByAltText('markerType.key.ore')).toBeNull();
    view.rerender(<SidebarFilters preparedCount={categoryCount} columns={3} />);
    const ore = screen.getAllByAltText('markerType.key.ore'); expect(ore).toHaveLength(2);
    fireEvent.click(ore[0].closest('[data-mark-selector-item]')!);
    expect(useMarkerStore.getState().filter).toEqual(['ore']);
    for (const icon of screen.getAllByAltText('markerType.key.ore')) expect(icon.closest('[data-mark-selector-item]')?.getAttribute('data-active')).toBe('true');
    const link = screen.getByRole('link', { name: '(markFilter.archiveHub)' }); expect(link.getAttribute('href')).toBe('https://oem.re/intel'); expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    const binder = screen.getByAltText('markerType.FileCtgr.records').closest('[data-binder-wrap]')!;
    fireEvent.click(binder); expect(useMarkerStore.getState().filter).toEqual(['ore', 'file_a', 'file_b']);
    fireEvent.click(screen.getByAltText('markerType.key.file_a').closest('[data-mark-selector-item]')!);
    expect(useMarkerStore.getState().filter).toEqual(['ore', 'file_b']);
});

it('filters the same real model on query and region changes without silently clearing selected types', () => {
    render(<SidebarFilters preparedCount={categoryCount} mobile />);
    act(() => { useMarkerStore.setState({ searchString: 'file_a', filter: ['ore'] }); });
    expect(screen.queryByAltText('markerType.key.ore')).toBeNull(); expect(screen.getByAltText('markerType.key.file_a')).toBeTruthy();
    act(() => { useRegion.setState({ currentRegionKey: 'Dijiang' }); });
    expect(screen.queryByAltText('markerType.key.file_a')).toBeNull(); expect(useMarkerStore.getState().filter).toEqual(['ore']);
});

it.each([false, true])('selects exactly the visible category and binder types in mobile=%s', async (mobile) => {
    render(<SidebarFilters preparedCount={categoryCount} columns={3} mobile={mobile} />);
    const title = screen.getByText('markerType.category.archives');
    fireEvent.contextMenu(title);
    fireEvent.click(screen.getByRole('menuitem', { name: 'contextMenu.selectAllCategoryFilters' }));
    expect(useMarkerStore.getState().filter).toEqual(['file_a', 'file_b']);
    expect(screen.queryByAltText('markerType.key.unavailable')).toBeNull();

    act(() => { useMarkerStore.setState({ filter: [], searchString: 'file_a' }); });
    const binder = screen.getByAltText('markerType.FileCtgr.records').closest('[data-binder-wrap]')!;
    fireEvent.click(binder);
    expect(useMarkerStore.getState().filter).toEqual(['file_a']);
    expect(binder.querySelector('[data-binder-keys]')?.getAttribute('data-binder-keys')).toBe('file_a');
    fireEvent.contextMenu(title);
    fireEvent.click(screen.getByRole('menuitem', { name: 'contextMenu.deselectAllCategoryFilters' }));
    expect(useMarkerStore.getState().filter).toEqual([]);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    act(() => { useRegion.setState({ currentRegionKey: 'Dijiang' }); });
    fireEvent.contextMenu(screen.getByText('sidebar.newlyAdded'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'contextMenu.selectAllCategoryFilters' }));
    expect(useMarkerStore.getState().filter).toEqual([]);
});

it.each([false, true])('switches independent indexes without changing filters or counts in mobile=%s', (mobile) => {
    useMarkerStore.setState({ filter: ['ore', 'mob_a', 'file_b'] });
    useUserRecordStore.setState({ activePoints: ['point-mob_a', 'point-file_a'] });
    const { container } = render(<SidebarFilters preparedCount={categoryCount} mobile={mobile} columns={2} />);
    const mob = within(container.querySelector<HTMLElement>('[data-category="mob"]')!);
    const archives = within(container.querySelector<HTMLElement>('[data-category="archives"]')!);
    const option = (category: typeof mob, index: string) =>
        category.getByRole<HTMLInputElement>('radio', { name: `glossary.binder_${index}` });

    expect(option(mob, 'drop').checked).toBe(true);
    expect(option(archives, 'ctgr').checked).toBe(true);
    expect(mob.getByText('1/2')).toBeTruthy();
    expect(archives.getByText('1/2')).toBeTruthy();
    expect(data.fontRuns.mock.lastCall?.[0].find(run => run.localized === 'game')?.text)
        .toContain('markerType.researchId.research_001');
    expect(data.fontRuns.mock.lastCall?.[0].some(run => run.localized === 'game' && run.text.includes('glossary.binder_faction')))
        .toBe(true);

    fireEvent.click(option(mob, 'tier'));
    expect(mob.getByText('markerType.tier.elite').closest('[data-binder-keys]')?.textContent).toContain('1/1');
    expect(option(archives, 'ctgr').checked).toBe(true);
    fireEvent.click(option(archives, 'rsch'));
    expect(option(mob, 'tier').checked).toBe(true);
    expect(archives.getByText('markerType.researchId.research_001').closest('[data-binder-keys]')?.getAttribute('data-binder-keys')).toBe('file_a');
    expect(archives.queryByText('markerType.FileCtgr.records')).toBeNull();
    expect(archives.getAllByAltText('markerType.key.file_b')).toHaveLength(1);

    fireEvent.click(option(mob, 'faction'));
    expect(mob.getByText('markerType.faction.aggeloi')).toBeTruthy();
    expect(mob.getAllByAltText('markerType.key.mob_b')).toHaveLength(1);
    expect(useMarkerStore.getState().filter).toEqual(['ore', 'mob_a', 'file_b']);

    act(() => { useMarkerStore.setState({ searchString: 'markerType.FileCtgr.records' }); });
    expect(archives.getByText('markerType.researchId.research_001')).toBeTruthy();
    expect(archives.getAllByAltText('markerType.key.file_b')).toHaveLength(1);
    fireEvent.contextMenu(archives.getByText('markerType.category.archives'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'contextMenu.selectAllCategoryFilters' }));
    expect(useMarkerStore.getState().filter).toEqual(['ore', 'mob_a', 'file_b', 'file_a']);

    act(() => {
        useMarkerStore.setState({ searchString: '' });
        useRegion.setState({ currentRegionKey: 'Wuling' });
    });
    expect(option(mob, 'faction').checked).toBe(true);
    expect(option(archives, 'rsch').checked).toBe(true);
    expect(archives.queryByText('markerType.researchId.research_001')).toBeNull();
    expect(archives.getAllByAltText('markerType.key.file_b')).toHaveLength(1);
    expect(mob.queryByText('markerType.faction.aggeloi')).toBeNull();
    expect(mob.getAllByAltText('markerType.key.mob_b')).toHaveLength(1);
    expect(useMarkerStore.getState().filter).toEqual(['ore', 'mob_a', 'file_b', 'file_a']);
});

const rows: SelectorItem[] = Array.from({ length: 20 }, (_, index) => ({ typeInfo: { key: `row-${index}`, category: { main: 'normal', sub: 'natural' } }, name: `Row ${index}`, count: { total: 1, collected: 0 }, visible: true }));
function WindowedSelection({ realRows = false }: { realRows?: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    return <SidebarWindow containerRef={ref}><div ref={ref} data-testid="root"><SelectionLayer containerRef={ref} /><div data-sidebar-scroll="true" data-sidescroll="true">
        <SelectorRows items={rows} renderItem={(item, index, style) => realRows
            ? <MarkSelector key={item.typeInfo.key} item={item} index={index} style={style} />
            : <div key={item.typeInfo.key} style={style} data-sidebar-index={index} data-key={item.typeInfo.key} data-mark-selector-item="true">{item.name}</div>} />
    </div></div></SidebarWindow>;
}

it('keeps virtual rows, pointer selection and selected state consistent and removes observers after unmount', () => {
    vi.useFakeTimers(); const view = render(<WindowedSelection />);
    const root = screen.getByTestId('root'), scroll = root.querySelector<HTMLElement>('[data-sidebar-scroll]')!, grid = root.querySelector<HTMLElement>('[data-sidebar-rows]')!;
    setRect(root, 0, 0, 200, 100); setRect(scroll, 0, 0, 200, 100); setScrollMetrics(scroll, 100, 420);
    grid.style.gridAutoRows = '40px'; grid.style.gridTemplateColumns = '100px 100px'; grid.style.columnGap = '0px';
    vi.spyOn(grid, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 20 - scroll.scrollTop, 200, 400));
    act(() => { resize.notify(); }); expect(screen.getByText('Row 0')).toBeTruthy(); expect(screen.queryByText('Row 19')).toBeNull();
    fireEvent.pointerDown(scroll, { pointerId: 1, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 50, clientY: 90 });
    act(() => { vi.advanceTimersToNextFrame(); }); fireEvent.pointerUp(window, { pointerId: 1, clientX: 50, clientY: 90 });
    expect(useMarkerStore.getState().filter).toEqual(['row-0', 'row-2']);
    expect(screen.getByText('Row 0').getAttribute('data-active')).toBe('true');
    scroll.scrollTop = 300; fireEvent.scroll(scroll); expect(screen.getByText('Row 19')).toBeTruthy();
    view.unmount(); expect(resize.observers.every((observer) => observer.targets.size === 0)).toBe(true);
    expect(document.body.style.userSelect).toBe('');
});

it('keeps the pointer held across a virtual scroll and commits newly revealed offscreen targets on release', () => {
    vi.useFakeTimers(); const view = render(<WindowedSelection realRows />);
    const root = screen.getByTestId('root'), scroll = root.querySelector<HTMLElement>('[data-sidebar-scroll]')!, grid = root.querySelector<HTMLElement>('[data-sidebar-rows]')!;
    setRect(root, 0, 0, 200, 100); setRect(scroll, 0, 0, 200, 100); setScrollMetrics(scroll, 100, 420);
    grid.style.gridAutoRows = '40px'; grid.style.gridTemplateColumns = '100px 100px'; grid.style.columnGap = '0px';
    vi.spyOn(grid, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 20 - scroll.scrollTop, 200, 400));
    act(() => { resize.notify(); });
    expect(screen.queryByAltText('Row 18')).toBeNull();
    fireEvent.pointerDown(scroll, { pointerId: 1, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 50, clientY: 60 });
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(root.hasPointerCapture(1)).toBe(true);
    expect(useMarkerStore.getState().filter).toEqual(['row-0', 'row-2']);
    scroll.scrollTop = 300;
    fireEvent.scroll(scroll);
    expect(screen.getByAltText('Row 18')).toBeTruthy();
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 50, clientY: 90 });
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(root.hasPointerCapture(1)).toBe(true);
    expect(useMarkerStore.getState().filter).toContain('row-18');
    expect(useMarkerStore.getState().filter).not.toContain('row-19');
    expect(screen.getByAltText('Row 18').closest('[data-mark-selector-item]')?.getAttribute('data-active')).toBe('true');
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 50, clientY: 90 });
    expect(useMarkerStore.getState().filter).toContain('row-18');
    expect(root.hasPointerCapture(1)).toBe(false);
    view.unmount();
    expect(document.body.style.userSelect).toBe('');
    expect(vi.getTimerCount()).toBe(0);
});
