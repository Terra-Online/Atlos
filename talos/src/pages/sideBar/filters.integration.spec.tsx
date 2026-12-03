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

function longBinder(size: number): BinderItem {
    const types = Object.values(MARKER_TYPE_DICT).filter(type => type.category.main !== 'files' && !ordinary.includes(type)).slice(0, size);
    return {
        group: { id: 'tier:common', dropKey: 'common', dropName: 'Common', sharedKey: 'tier', types },
        name: 'Common', count: { total: size, collected: 1 }, visible: true, collapseChildren: false,
        children: types.map((typeInfo, index) => ({ typeInfo, name: `Enemy ${index + 1}`, count: { total: 1, collected: index === 0 ? 1 : 0 }, visible: true })),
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
    const view = render(<><MarkBinder item={binder} mobile={mobile} />{mobile ? <FilterListMobile /> : <FilterListDesktop isSidebarOpen />}</>);
    const header = screen.getByAltText('Ore group').closest('[data-binder-wrap]')!;
    fireEvent.click(header);
    expect(useMarkerStore.getState().filter).toEqual([outside, fileType.key, ...ordinary.map((type) => type.key)]);
    expect(header.getAttribute('data-active')).toBe('true');
    const first = screen.getByAltText('Ore 1').closest('[data-mark-selector-item]')!;
    const second = screen.getByAltText('Ore 2').closest('[data-mark-selector-item]')!;
    expect(first.getAttribute('data-active')).toBe('true');
    fireEvent.click(first);
    expect(useMarkerStore.getState().filter).toEqual([outside, fileType.key, ordinary[1].key]);
    expect(header.getAttribute('data-active')).toBe('false');
    expect(second.getAttribute('data-active')).toBe('true');
    // File filters remain selected but have no icon in either filter strip.
    const stripImages = [...view.container.querySelectorAll('img[alt=""]')];
    expect(stripImages).toHaveLength(2);
    fireEvent.click(stripImages[0].parentElement!);
    expect(useMarkerStore.getState().filter).toEqual([outside, fileType.key]);
    expect(second.getAttribute('data-active')).toBe('false');
});

it('splits only the long desktop binder and keeps one header in charge of both columns', () => {
    const long = longBinder(9);
    const keys = long.children.map(child => child.typeInfo.key);
    const items = [binder, long];
    const view = render(<BinderColumns items={items} mobile={false} />);
    const header = screen.getByText('Common').closest('[data-binder-keys]')!;
    const group = header.closest('[data-binder-wrap]')!;
    const short = screen.getByText('Ore group').closest('[data-binder-wrap]')!;
    expect(header.getAttribute('data-binder-keys')).toBe(keys.join(','));
    expect(header.querySelector('img')).toBeNull();
    expect(screen.getAllByText('Common')).toHaveLength(1);
    expect(group.textContent).toContain('1/9');
    expect(childColumnKeys(group)).toEqual([keys.slice(0, 4), keys.slice(4)]);
    expect(childColumnKeys(short)).toEqual([ordinary.map(type => type.key)]);

    useMarkerStore.setState({ filter: [fileType.key] });
    fireEvent.click(header);
    expect(useMarkerStore.getState().filter).toEqual([fileType.key, ...keys]);
    expect(group.getAttribute('data-active')).toBe('true');
    const rightChild = screen.getByAltText('Enemy 6').closest('[data-mark-selector-item]')!;
    fireEvent.click(rightChild);
    expect(useMarkerStore.getState().filter).toEqual([fileType.key, ...keys.filter(key => key !== keys[5])]);
    expect(group.getAttribute('data-active')).toBe('false');
    fireEvent.click(header);
    fireEvent.click(header);
    expect(useMarkerStore.getState().filter).toEqual([fileType.key]);

    for (const mobile of [false, true]) {
        view.rerender(<BinderColumns items={items} mobile={mobile} singleColumn={!mobile} />);
        const singleGroup = screen.getByText('Common').closest('[data-binder-wrap]')!;
        expect(childColumnKeys(singleGroup)).toEqual([keys]);
        expect(singleGroup.querySelectorAll('[data-binder-keys]')).toHaveLength(1);
    }
});

it('keeps virtual row positions and selection targets in both halves of a long binder', () => {
    const item = longBinder(20);
    const keys = item.children.map(child => child.typeInfo.key);
    const store = new WindowStore(window);
    const view = render(<WindowContext.Provider value={store}>
        <div data-sidebar-scroll><BinderColumns items={[item]} mobile={false} /></div>
    </WindowContext.Provider>);
    const scroll = view.container.querySelector<HTMLElement>('[data-sidebar-scroll]')!;
    const grids = [...scroll.querySelectorAll<HTMLElement>('[data-sidebar-rows]')];
    Object.defineProperty(scroll, 'clientHeight', { value: 64 });
    scroll.getBoundingClientRect = () => new DOMRect(0, 0, 410, 64);
    grids.forEach((grid, index) => {
        grid.style.gridAutoRows = '32px';
        grid.getBoundingClientRect = () => new DOMRect(index * 210, -scroll.scrollTop, 200, 320);
    });

    let detach = () => {};
    act(() => { detach = store.attach(view.container); });
    try {
        expect(childColumnKeys(scroll)).toEqual([keys.slice(0, 4), keys.slice(10, 14)]);
        const rightEnd = store.targets().find(target => target.keys[0] === keys[19]);
        expect(rightEnd?.element).toBeUndefined();
        expect(rightEnd?.rect).toEqual({ left: 210, right: 410, top: 288, bottom: 320 });
        scroll.scrollTop = 256;
        fireEvent.scroll(scroll);
        expect(childColumnKeys(scroll).map(column => column.at(-1))).toEqual([keys[9], keys[19]]);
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
