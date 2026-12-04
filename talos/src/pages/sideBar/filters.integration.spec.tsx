import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MARKER_TYPE_DICT } from '@/data/marker';
import { useMarkerStore } from '@/store/marker';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { type BinderItem, type SelectorItem } from './model';
import BinderColumns from './BinderColumns';
import { WindowContext, WindowStore } from './windowStore';
import MarkBinder from '@/pages/markBinder/markBinder';
import MarkFilter from '@/pages/markFilter/markFilter';
import { MarkFilterDragProvider } from '@/pages/markFilter/reorderContext';
import FilterListDesktop from '@/pages/filterList/filterList.desktop';
import FilterListMobile from '@/pages/filterList/filterList.mobile';
import ScopeIndicator from '@/pages/scopeIndicator/ScopeIndicator';
import { installResizeObserver } from '../../../test-support/browser';
import stripStyles from '@/pages/filterList/filterList.module.scss';

const locale = vi.hoisted(() => ({ t: (key: string) => key === 'contextMenu.scopeLabel' ? 'Showing {region} only' : key }));
vi.mock('@/locale', () => ({ useTranslateUI: () => locale.t, useTranslateGame: () => locale.t }));
vi.mock('@/locale/useFontRegion', () => ({ useFontRegion: () => () => {} }));
vi.mock('@/platform/pictureInPicture', () => ({ useAppDocument: () => document }));
const initialMarkers = useMarkerStore.getState(), initialPrefs = useUiPrefsStore.getState();
const ordinary = Object.values(MARKER_TYPE_DICT).filter((type) => type.category.main !== 'files').slice(0, 2);
const fileType = Object.values(MARKER_TYPE_DICT).find((type) => type.category.main === 'files')!;
const children: SelectorItem[] = ordinary.map((typeInfo, index) => ({ typeInfo, name: `Ore ${index + 1}`, count: { total: 2, collected: index }, visible: true }));
const binder: BinderItem = {
    group: { id: 'drop:fixture', dropKey: 'fixture', dropName: 'Ore group', sharedKey: 'drop', types: ordinary },
    name: 'Ore group', count: { total: 4, collected: 1 }, visible: true, children, collapseChildren: false,
};

function enemyBinder(name: string, offset: number, size: number): BinderItem {
    const types = Object.values(MARKER_TYPE_DICT).filter(type => type.category.main !== 'files' && !ordinary.includes(type)).slice(offset, offset + size);
    const id = name.toLowerCase();
    return {
        group: { id: `tier:${id}`, dropKey: id, dropName: name, sharedKey: 'tier', types },
        name, count: { total: size, collected: 1 }, visible: true, collapseChildren: false,
        children: types.map((typeInfo, index) => ({ typeInfo, name: `Enemy ${offset + index + 1}`, count: { total: 1, collected: index === 0 ? 1 : 0 }, visible: true })),
    };
}

const childColumnKeys = (group: Element) => [...group.querySelectorAll('[data-sidebar-rows]')].map(grid =>
    [...grid.querySelectorAll('[data-key]')].map(item => item.getAttribute('data-key')));

let resize: ReturnType<typeof installResizeObserver>;
beforeEach(() => { resize = installResizeObserver(); useMarkerStore.setState({ filter: [], visibleSubregionKey: null }); });
afterEach(() => { cleanup(); useMarkerStore.setState(initialMarkers, true); useUiPrefsStore.setState(initialPrefs, true); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

it.each([false, true])('keeps binder/selector/filter-list selection consistent in the %s mobile layout', (mobile) => {
    const outside = Object.values(MARKER_TYPE_DICT).find(type => type.category.main !== 'files' && !ordinary.includes(type))!.key;
    useMarkerStore.setState({ filter: [outside, fileType.key] });
    const view = render(<><MarkBinder item={binder} />{mobile ? <FilterListMobile /> : <FilterListDesktop isSidebarOpen />}</>);
    const header = screen.getByAltText('Ore group').closest('[data-binder-keys]')!;
    const group = header.closest('[data-binder-wrap]')!;
    fireEvent.click(header);
    expect(useMarkerStore.getState().filter).toEqual([outside, fileType.key, ...ordinary.map((type) => type.key)]);
    expect(group.getAttribute('data-active')).toBe('true');
    const first = screen.getByAltText('Ore 1').closest('[data-mark-selector-item]')!;
    const second = screen.getByAltText('Ore 2').closest('[data-mark-selector-item]')!;
    expect(first.getAttribute('data-active')).toBe('true');
    fireEvent.click(first);
    expect(useMarkerStore.getState().filter).toEqual([outside, fileType.key, ordinary[1].key]);
    expect(group.getAttribute('data-active')).toBe('false');
    expect(second.getAttribute('data-active')).toBe('true');
    // File filters remain selected but have no icon in either filter strip.
    const stripImages = [...view.container.querySelectorAll('img[alt=""]')];
    expect(stripImages).toHaveLength(2);
    fireEvent.click(stripImages[0].parentElement!);
    expect(useMarkerStore.getState().filter).toEqual([outside, fileType.key]);
    expect(second.getAttribute('data-active')).toBe('false');
});

it('keeps complete binders when balancing would only move one row', () => {
    const common = enemyBinder('Common', 0, 10);
    const items = [common, enemyBinder('Elite', 10, 6), enemyBinder('Champion', 16, 1)];
    const { container } = render(<BinderColumns items={items} />);
    const [left, right] = container.querySelectorAll('[data-binder-column]');

    expect(container.querySelector('[data-binder-continuation]')).toBeNull();
    expect(childColumnKeys(left)).toEqual([common.children.map(child => child.typeInfo.key)]);
    expect(childColumnKeys(right)).toEqual(items.slice(1).map(item => item.children.map(child => child.typeInfo.key)));
});

it('stacks short binders above the continuation and keeps one header in charge of both fragments', () => {
    const long = enemyBinder('Common', 0, 15);
    const short = [binder, enemyBinder('Elite', 15, 1), enemyBinder('Champion', 16, 1)];
    const keys = long.children.map(child => child.typeInfo.key);
    const view = render(<BinderColumns items={[long, ...short]} />);
    const columns = view.container.querySelectorAll('[data-binder-column]');
    expect(columns).toHaveLength(2);
    const [left, right] = columns;
    const header = screen.getByText('Common').closest('[data-binder-keys]')!;
    const group = header.closest('[data-binder-wrap]')!;
    const continuation = right.querySelector('[data-binder-wrap][data-binder-continuation]')!;
    expect(left.firstElementChild).toBe(group);
    expect(right.lastElementChild).toBe(continuation);
    expect(group.getAttribute('data-binder-id')).toBe(long.group.id);
    expect(continuation.getAttribute('data-binder-id')).toBe(long.group.id);
    expect(continuation.querySelector('[data-binder-keys]')).toBeNull();
    const shortFragments = [...right.querySelectorAll('[data-binder-wrap]:not([data-binder-continuation])')];
    expect(shortFragments.map(fragment => fragment.getAttribute('data-binder-id')).sort()).toEqual(short.map(item => item.group.id).sort());
    for (const fragment of shortFragments) {
        const item = short.find(candidate => candidate.group.id === fragment.getAttribute('data-binder-id'))!;
        expect(childColumnKeys(fragment)).toEqual([item.children.map(child => child.typeInfo.key)]);
    }
    expect(header.getAttribute('data-binder-keys')).toBe(keys.join(','));
    expect(header.querySelector('img')).toBeNull();
    expect(screen.getAllByText('Common')).toHaveLength(1);
    expect(header.textContent).toContain('1/15');
    const [leftKeys] = childColumnKeys(group), [rightKeys] = childColumnKeys(continuation);
    expect(leftKeys.length).toBeGreaterThan(0);
    expect(rightKeys.length).toBeGreaterThan(0);
    expect([...leftKeys, ...rightKeys]).toEqual(keys);

    useMarkerStore.setState({ filter: [fileType.key] });
    fireEvent.click(header);
    expect(useMarkerStore.getState().filter).toEqual([fileType.key, ...keys]);
    expect(group.getAttribute('data-active')).toBe('true');
    for (const fragment of [group, continuation]) fireEvent.click(fragment.querySelector('[data-mark-selector-item]')!);
    expect(useMarkerStore.getState().filter).toEqual([fileType.key, ...keys.filter(key => key !== leftKeys[0] && key !== rightKeys[0])]);
    expect(group.getAttribute('data-active')).toBe('false');
    fireEvent.click(header);
    fireEvent.click(header);
    expect(useMarkerStore.getState().filter).toEqual([fileType.key]);
});

it('keeps virtual rows and box-selection targets in both staggered binder fragments', () => {
    const item = enemyBinder('Common', 0, 20);
    const keys = item.children.map(child => child.typeInfo.key);
    const store = new WindowStore(window);
    const view = render(<WindowContext.Provider value={store}>
        <div data-sidebar-scroll><BinderColumns items={[item]} /></div>
    </WindowContext.Provider>);
    const scroll = view.container.querySelector<HTMLElement>('[data-sidebar-scroll]')!;
    const grids = [...scroll.querySelectorAll<HTMLElement>('[data-sidebar-rows]')];
    expect(grids).toHaveLength(2);
    Object.defineProperty(scroll, 'clientHeight', { value: 96 });
    scroll.getBoundingClientRect = () => new DOMRect(0, 0, 410, 96);
    const start = [32, 96];
    grids.forEach((grid, index) => {
        grid.style.gridAutoRows = '32px';
        grid.getBoundingClientRect = () => new DOMRect(index * 210, start[index] - scroll.scrollTop, 200, 320);
    });

    let detach = () => {};
    act(() => { detach = store.attach(view.container); });
    try {
        const targets = store.targets();
        const split = targets.findIndex(target => target.rect.left === 210);
        expect(split).toBeGreaterThan(5);
        expect(split).toBeLessThan(keys.length - 3);
        expect(targets.map(target => target.keys)).toEqual(keys.map(key => [key]));
        expect(childColumnKeys(scroll)).toEqual([keys.slice(0, 5), keys.slice(split, split + 3)]);
        for (const [column, end] of [split - 1, keys.length - 1].entries()) {
            const left = column * 210, localIndex = column === 0 ? end : end - split;
            const top = start[column] + localIndex * 32;
            expect(targets[end]).toMatchObject({ keys: [keys[end]], rect: { left, right: left + 200, top, bottom: top + 32 }, element: undefined });
            scroll.scrollTop = top - 32;
            fireEvent.scroll(scroll);
            expect(childColumnKeys(scroll)[column].at(-1)).toBe(keys[end]);
            expect(store.targets()[end].element?.getAttribute('data-key')).toBe(keys[end]);
        }
    } finally { detach(); }
});

it('auto-collapses empty categories, allows explicit expansion, and retains children only through the close animation', () => {
    vi.useFakeTimers();
    useUiPrefsStore.setState({ markFilterExpanded: { fixture: true } });
    const view = (empty: boolean) => <MarkFilterDragProvider><MarkFilter idKey="fixture" title="Fixture category" initialEmpty={empty} itemCount={empty ? 0 : 1} typeKeys={[ordinary[0].key]}><span>Category child</span></MarkFilter></MarkFilterDragProvider>;
    const rendered = render(view(true));
    expect(screen.queryByText('Category child')).toBeNull();
    fireEvent.click(screen.getByText('Fixture category'));
    expect(screen.getByText('markFilter.emptyTitle')).toBeTruthy();
    expect(screen.getByText('Category child')).toBeTruthy();
    rendered.rerender(view(false));
    expect(screen.queryByText('markFilter.emptyTitle')).toBeNull();
    fireEvent.click(screen.getByText('Fixture category'));
    expect(screen.getByText('Category child')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(499); });
    expect(screen.getByText('Category child')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByText('Category child')).toBeNull();
});

it('clears a subregion scope without changing selected marker types', () => {
    useMarkerStore.setState({ filter: [ordinary[0].key], visibleSubregionKey: 'VL_1' });
    render(<ScopeIndicator />);
    expect(screen.getByRole('status').textContent).toContain('Showing');
    fireEvent.click(screen.getByRole('button', { name: 'contextMenu.showAllSubregions' }));
    expect(useMarkerStore.getState().visibleSubregionKey).toBeNull();
    expect(useMarkerStore.getState().filter).toEqual([ordinary[0].key]);
    expect(screen.queryByRole('status')).toBeNull();
});

it.each([false, true])('updates filter-strip edge masks and releases measurements in mobile=%s', (mobile) => {
    useMarkerStore.setState({ filter: ordinary.map((type) => type.key) });
    const width = vi.fn(); const view = render(mobile ? <FilterListMobile onContentWidthChange={width} /> : <FilterListDesktop isSidebarOpen />);
    const viewport = view.container.querySelector<HTMLElement>(`.${stripStyles.mainFilterContentContainer}`)!, inner = viewport.firstElementChild as HTMLElement;
    Object.defineProperties(viewport, { clientWidth: { configurable: true, value: 100 }, scrollWidth: { configurable: true, value: 300 } });
    Object.defineProperty(inner, 'scrollWidth', { configurable: true, value: 300 });
    act(() => { resize.notify(); });
    if (mobile) {
        expect(width).toHaveBeenLastCalledWith(300);
        fireEvent.scroll(viewport); expect(viewport.classList.contains(stripStyles.rightMaskOpacity)).toBe(true);
        viewport.scrollLeft = 100; fireEvent.scroll(viewport); expect(viewport.classList.contains(stripStyles.leftMaskOpacity)).toBe(true);
        viewport.scrollLeft = 200; fireEvent.scroll(viewport); expect(viewport.classList.contains(stripStyles.rightMaskOpacity)).toBe(false);
    } else {
        expect(viewport.classList.contains(stripStyles.rightMaskOpacity)).toBe(true);
        const wheel = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }); fireEvent(viewport, wheel);
        expect(wheel.defaultPrevented).toBe(true); expect(viewport.classList.contains(stripStyles.leftMaskOpacity)).toBe(true);
        fireEvent.wheel(viewport, { deltaY: 999 }); expect(viewport.classList.contains(stripStyles.rightMaskOpacity)).toBe(false);
    }
    view.unmount(); expect(resize.observers.every((observer) => observer.targets.size === 0)).toBe(true);
});
