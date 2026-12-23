import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Props as JoyrideProps, CallBackProps, StepMerged, TooltipRenderProps } from 'react-joyride';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import UserGuide from './UserGuide';
import { GuideTooltip } from './tooltip/tooltip';
import { GuideSpotlight } from './spotlight/spotlight';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { useUserGuideStore } from '@/store/userGuide';
import { useUserRecordStore } from '@/store/userRecord';
import { useMarkerStore } from '@/store/marker';
import { MARKER_TYPE_TREE, type IMarkerData } from '@/data/marker';
import { getDisplayedPointProgress } from '@/store/guideProgress';
import { GuideTasks, type GuideStep } from './tasks';
import { setRect } from '../../../test-support/browser';

const driver = vi.hoisted(() => ({ props: null as JoyrideProps | null, mounts: 0, mobile: false, target: vi.fn(), markers: vi.fn(), t: (key: string) => key }));
vi.mock('react-joyride', async (original) => {
    const { useEffect } = await import('react');
    return { ...await original<typeof import('react-joyride')>(), default: function SpyJoyride(props: JoyrideProps) {
        useEffect(() => { ++driver.mounts; }, []);
        driver.props = props;
        return <div data-testid="tour" data-run={String(props.run)} />;
    } };
});
vi.mock('@/locale', () => ({ useTranslateUI: () => driver.t, i18nInitPromise: Promise.resolve() }));
vi.mock('@/platform/device', async (original) => ({
    ...await original<typeof import('@/platform/device')>(),
    useDevice: () => ({ isMobile: driver.mobile }),
    useAppViewport: () => ({ width: 800, height: 600 }),
}));
vi.mock('@/data/marker', async (original) => ({ ...await original<typeof import('@/data/marker')>(), findFirstMarkerByType: driver.target, loadAllMarkers: driver.markers }));
const prefs = useUiPrefsStore.getState(), guide = useUserGuideStore.getState(), records = useUserRecordStore.getState();
beforeEach(() => { vi.useFakeTimers(); driver.mobile = false; driver.props = null; driver.mounts = 0; driver.target.mockReset(); driver.target.mockResolvedValue(null); driver.markers.mockReset(); driver.markers.mockResolvedValue([]); useUiPrefsStore.setState({ isUserGuideOpen: false, forceHeadbarExpanded: null }); useUserGuideStore.setState({ stepCompleted: {} }); });
afterEach(() => { cleanup(); useUiPrefsStore.setState(prefs, true); useUserGuideStore.setState(guide, true); useUserRecordStore.setState(records, true); document.body.style.overflow = ''; document.documentElement.removeAttribute('data-theme'); vi.useRealTimers(); vi.restoreAllMocks(); });
const directTasks = new GuideTasks();
const emit = (status: CallBackProps['status'], type: CallBackProps['type'] = 'tour:end', index = 0) => act(() => {
    const props = driver.props!;
    props.callback?.({ action: 'next', controlled: true, index, lifecycle: 'complete', origin: null, size: props.steps.length, status, step: props.steps[index], type });
});

it('opens the detail tutorial through the real selected-point state', async () => {
    const point: IMarkerData = { id: 'guide-detail', type: MARKER_TYPE_TREE.boss[0].key,
        subregId: 'VL_1', pos: [0, 0], x: 0, y: 0, z: 0, tier: 0 };
    driver.target.mockResolvedValue(point);
    const previous = useMarkerStore.getState();
    useUserGuideStore.setState({ stepCompleted: { 'STEP-0_welcome': true } });
    const view = render(<UserGuide />);
    try {
        await act(async () => {
            useUiPrefsStore.getState().setIsUserGuideOpen(true);
            await Promise.resolve();
        });
        const steps = driver.props!.steps as GuideStep[];
        await act(async () => { await steps.find((step) => step.id === 'STEP-23_locator-button')!.onNext?.(directTasks); });
        expect(useMarkerStore.getState().currentActivePoint).toEqual(point);
        expect(steps.some((step) => step.id === 'STEP-26_detail-container')).toBe(true);
    } finally {
        view.unmount();
        useMarkerStore.setState(previous, true);
    }
});

it.each([false, true])('auto-opens only the welcome tip on mobile=%s and acknowledges it without completing detailed Help', async (mobile) => {
    driver.mobile = mobile; const ready = vi.fn(); render(<UserGuide onReady={ready} />);
    await act(async () => { await Promise.resolve(); });
    expect(ready).toHaveBeenCalledOnce();
    expect(driver.props?.run).toBe(true);
    expect(driver.props?.steps).toHaveLength(1);
    expect(driver.target).not.toHaveBeenCalled();
    const intro = mobile ? 'MSTEP-0_welcome' : 'STEP-0_welcome';
    emit('finished');
    expect(useUserGuideStore.getState().stepCompleted[intro]).toBe(true);
    expect(Object.entries(useUserGuideStore.getState().stepCompleted).filter(([id]) => id !== intro).every(([, completed]) => !completed)).toBe(true);
    expect(useUiPrefsStore.getState().isUserGuideOpen).toBe(false);
    expect(driver.props?.run).toBe(false);
});

it('resumes detailed Help at the first unfinished step and pauses when UI is hidden without losing progress', async () => {
    useUserGuideStore.setState({ stepCompleted: { 'STEP-0_welcome': true, 'STEP-1_sidebar-toggle': true } });
    const ready = vi.fn(); const view = render(<UserGuide visible onReady={ready} />); await act(async () => { await Promise.resolve(); });
    expect(driver.props?.run).toBe(false);
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    expect(driver.props?.stepIndex).toBe(1);
    expect(driver.props?.steps[1].content).toBe('guide.search');
    view.rerender(<UserGuide visible={false} onReady={ready} />);
    expect(driver.props?.run).toBe(false);
    expect(useUiPrefsStore.getState().isUserGuideOpen).toBe(true);
    view.rerender(<UserGuide visible onReady={ready} />);
    expect(driver.props?.run).toBe(true);
    expect(driver.props?.stepIndex).toBe(1);
    expect(ready).toHaveBeenCalledOnce();
});

it('releases all temporary guide controls, including mobile headbar expansion, when detailed Help is skipped', async () => {
    driver.mobile = true;
    useUserGuideStore.setState({ stepCompleted: { 'MSTEP-0_welcome': true } });
    render(<UserGuide />); await act(async () => { await Promise.resolve(); });
    act(() => { useUiPrefsStore.setState({ isUserGuideOpen: true, forceHeadbarExpanded: true, forceRegionSubOpen: true, forceLayerSubOpen: true, mobileDrawerSnapIndex: 2 }); });
    emit('skipped');
    expect(useUiPrefsStore.getState()).toMatchObject({ isUserGuideOpen: false, forceHeadbarExpanded: null, forceRegionSubOpen: false, forceLayerSubOpen: false, mobileDrawerSnapIndex: null, desktopDrawerSnapIndex: null });
});

it.each([false, true])('preserves real progress while demonstrating completion and clearing on mobile=%s', async (mobile) => {
    driver.mobile = mobile;
    const type = MARKER_TYPE_TREE.boss[0].key;
    const point = (id: string): IMarkerData => ({ id, type, subregId: 'VL_1', pos: [0, 0], x: 0, y: 0, z: 0, tier: 0 });
    driver.markers.mockResolvedValue([point('guide-existing'), point('guide-new')]);
    useUserRecordStore.setState({ activePoints: ['guide-existing', 'other-type'], activeArchives: ['saved-archive'], updatedAt: 7 });
    const original = useUserRecordStore.getState();
    useUserGuideStore.setState({ stepCompleted: { [mobile ? 'MSTEP-0_welcome' : 'STEP-0_welcome']: true } });
    render(<UserGuide />); await act(async () => { await Promise.resolve(); });
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    const steps = driver.props!.steps as GuideStep[];
    const complete = steps.find((step) => step.id.endsWith('_selector-complete'))!;
    const clear = steps.find((step) => step.id === (mobile ? 'MSTEP-22_trigger-switch' : 'STEP-7_trigger-handle'))!;
    await act(async () => { await complete.onNext?.(directTasks); });
    expect(useUserRecordStore.getState()).toBe(original);
    expect(getDisplayedPointProgress()).toEqual(['guide-existing', 'other-type', 'guide-new']);
    await act(async () => { await clear.onNext?.(directTasks); });
    expect(useUserRecordStore.getState()).toBe(original);
    expect(getDisplayedPointProgress()).toEqual(['other-type']);
    emit('skipped');
    expect(getDisplayedPointProgress()).toBe(original.activePoints);
});

it.each(['finished', 'skipped', 'closed', 'unmounted'] as const)('discards both the displayed demo and an in-flight action when Help is %s', async (boundary) => {
    const type = MARKER_TYPE_TREE.boss[0].key;
    const point: IMarkerData = { id: 'pending-demo', type, subregId: 'VL_1', pos: [0, 0], x: 0, y: 0, z: 0, tier: 0 };
    driver.markers.mockResolvedValue([point]);
    useUserRecordStore.setState({ activePoints: ['real'], updatedAt: 7 });
    useUserGuideStore.setState({ stepCompleted: { 'STEP-0_welcome': true } });
    const view = render(<UserGuide />); await act(async () => { await Promise.resolve(); });
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    const complete = (driver.props!.steps as GuideStep[]).find((step) => step.id.endsWith('_selector-complete'))!;
    await act(async () => { await complete.onNext?.(directTasks); });
    expect(getDisplayedPointProgress()).toEqual(['real', 'pending-demo']);
    let resolve!: (points: IMarkerData[]) => void;
    driver.markers.mockReturnValueOnce(new Promise<IMarkerData[]>((done) => { resolve = done; }));
    const pending = complete.onNext?.(directTasks);
    if (boundary === 'unmounted') view.unmount();
    else if (boundary === 'closed') act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(false); });
    else emit(boundary);
    expect(getDisplayedPointProgress()).toEqual(['real']);
    await act(async () => { resolve([point]); await pending; });
    expect(getDisplayedPointProgress()).toEqual(['real']);
    expect(useUserRecordStore.getState().updatedAt).toBe(7);
});

it('starts a fresh demo owner when Help closes and reopens in the same React batch', async () => {
    const type = MARKER_TYPE_TREE.boss[0].key;
    const point: IMarkerData = { id: 'pending-demo', type, subregId: 'VL_1', pos: [0, 0], x: 0, y: 0, z: 0, tier: 0 };
    useUserRecordStore.setState({ activePoints: ['real'], updatedAt: 7 });
    useUserGuideStore.setState({ stepCompleted: { 'STEP-0_welcome': true } });
    render(<UserGuide />); await act(async () => { await Promise.resolve(); });
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    let resolve!: (points: IMarkerData[]) => void;
    driver.markers.mockReturnValueOnce(new Promise<IMarkerData[]>((done) => { resolve = done; }));
    const complete = (driver.props!.steps as GuideStep[]).find((step) => step.id.endsWith('_selector-complete'))!;
    const pending = complete.onNext?.(directTasks);
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(false); useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    await act(async () => { resolve([point]); await pending; });
    expect(getDisplayedPointProgress()).toEqual(['real']);
    driver.markers.mockResolvedValue([point]);
    await act(async () => { await complete.onNext?.(directTasks); });
    expect(getDisplayedPointProgress()).toEqual(['real', 'pending-demo']);
});

it('does not advance a reopened walkthrough when an earlier step action finishes late', async () => {
    useUserGuideStore.setState({ stepCompleted: { 'STEP-0_welcome': true } });
    render(<UserGuide />); await act(async () => { await Promise.resolve(); });
    const steps = driver.props!.steps as GuideStep[];
    const index = steps.findIndex((step) => step.id.endsWith('_selector-complete'));
    act(() => {
        useUserGuideStore.getState().setStepCompletedBulk(Object.fromEntries(steps.slice(0, index).map((step) => [step.id, true])));
        useUiPrefsStore.getState().setIsUserGuideOpen(true);
    });
    expect(driver.props!.stepIndex).toBe(index);
    let resolve!: (points: IMarkerData[]) => void;
    driver.markers.mockReturnValueOnce(new Promise<IMarkerData[]>((done) => { resolve = done; }));
    emit('running', 'step:after', index);
    emit('skipped');
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    expect(driver.props!.stepIndex).toBe(0);
    await act(async () => { resolve([]); await Promise.resolve(); });
    expect(driver.props!.stepIndex).toBe(0);
});

it('does not advance a reopened walkthrough when the earlier transition delay expires', async () => {
    useUserGuideStore.setState({ stepCompleted: { 'STEP-0_welcome': true } });
    render(<UserGuide />); await act(async () => { await Promise.resolve(); });
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    expect(driver.props!.stepIndex).toBe(0);
    emit('running', 'step:after', 0);
    emit('skipped');
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    act(() => { vi.advanceTimersByTime(300); });
    expect(driver.props!.stepIndex).toBe(0);
});

it('cancels missing-target retries instead of remounting a newer walkthrough', async () => {
    useUserGuideStore.setState({ stepCompleted: { 'STEP-0_welcome': true } });
    render(<UserGuide />); await act(async () => { await Promise.resolve(); });
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    emit('running', 'error:target_not_found', 0);
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(false); });
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    await act(() => vi.advanceTimersToNextFrame());
    await act(() => vi.advanceTimersToNextFrame());
    const mounts = driver.mounts;
    await act(() => vi.advanceTimersByTime(500));
    expect(driver.mounts).toBe(mounts);
    expect(driver.props!.run).toBe(true);
});

it('cancels a mobile step waiting for a target before it can scroll a later page', async () => {
    driver.mobile = true;
    useUserGuideStore.setState({ stepCompleted: { 'MSTEP-0_welcome': true } });
    render(<UserGuide />); await act(async () => { await Promise.resolve(); });
    const steps = driver.props!.steps as GuideStep[];
    const index = steps.findIndex((step) => step.id === 'MSTEP-20_selector-select');
    act(() => {
        useUserGuideStore.getState().setStepCompletedBulk(Object.fromEntries(steps.slice(0, index).map((step) => [step.id, true])));
        useUiPrefsStore.getState().setIsUserGuideOpen(true);
    });
    expect(driver.props!.stepIndex).toBe(index);
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(false); });
    const target = document.createElement('div');
    target.dataset.key = MARKER_TYPE_TREE.boss[0].key;
    const scroll = vi.fn(); target.scrollIntoView = scroll;
    document.body.append(target);
    try {
        await act(() => vi.advanceTimersByTime(1500));
        expect(scroll).not.toHaveBeenCalled();
        expect(driver.props!.run).toBe(false);
    } finally { target.remove(); }
});

it('does not apply an abandoned async action after moving back within the same walkthrough', async () => {
    useUserGuideStore.setState({ stepCompleted: { 'STEP-0_welcome': true } });
    useUserRecordStore.setState({ activePoints: ['saved'], updatedAt: 7 });
    render(<UserGuide />); await act(async () => { await Promise.resolve(); });
    const steps = driver.props!.steps as GuideStep[];
    const index = steps.findIndex((step) => step.id.endsWith('_selector-complete'));
    act(() => {
        useUserGuideStore.getState().setStepCompletedBulk(Object.fromEntries(steps.slice(0, index).map((step) => [step.id, true])));
        useUiPrefsStore.getState().setIsUserGuideOpen(true);
    });
    let resolve!: (points: IMarkerData[]) => void;
    driver.markers.mockReturnValueOnce(new Promise<IMarkerData[]>((done) => { resolve = done; }));
    emit('running', 'step:after', index);
    act(() => {
        const props = driver.props!;
        props.callback?.({ action: 'prev', controlled: true, index, lifecycle: 'complete', origin: null, size: props.steps.length, status: 'running', step: props.steps[index], type: 'step:after' });
    });
    const type = MARKER_TYPE_TREE.boss[0].key;
    await act(async () => { resolve([{ id: 'late', type, subregId: 'VL_1', pos: [0, 0], x: 0, y: 0, z: 0, tier: 0 }]); await Promise.resolve(); });
    expect(driver.props!.stepIndex).toBe(index - 1);
    expect(getDisplayedPointProgress()).toEqual(['saved']);
});

it('finishes detailed Help after acknowledging the intro through its step callback', async () => {
    render(<UserGuide />); await act(async () => { await Promise.resolve(); });
    emit('running', 'step:after', 0);
    expect(useUiPrefsStore.getState().isUserGuideOpen).toBe(false);
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    expect(driver.props!.steps.length).toBeGreaterThan(1);
    emit('finished');
    expect(Object.values(useUserGuideStore.getState().stepCompleted).every(Boolean)).toBe(true);
    expect(useUiPrefsStore.getState().isUserGuideOpen).toBe(false);
});

it('handles a rejected target preparation without an unhandled retry promise', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    useUserGuideStore.setState({ stepCompleted: { 'STEP-0_welcome': true } });
    render(<UserGuide />); await act(async () => { await Promise.resolve(); });
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    (driver.props!.steps as GuideStep[])[0].onBefore = () => Promise.reject(new Error('target preparation failed'));
    emit('running', 'error:target_not_found', 0);
    await act(async () => { await Promise.resolve(); });
    expect(error).toHaveBeenCalledWith('Step retry failed', expect.objectContaining({ message: 'target preparation failed' }));
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(false); });
    const mounts = driver.mounts;
    await act(() => vi.advanceTimersByTime(500));
    expect(driver.mounts).toBe(mounts);
});

const tooltipStep = (intro: boolean): StepMerged & { hideProgress: boolean } => ({ target: 'body', content: 'Guide content', hideProgress: intro, disableBeacon: true, disableCloseOnEsc: false, disableOverlay: true, disableOverlayClose: true, disableScrollParentFix: false, disableScrolling: true,
    event: 'click', hideBackButton: false, hideCloseButton: false, hideFooter: false, isFixed: false, locale: {}, offset: 10, placement: 'bottom', showProgress: true, showSkipButton: true, spotlightClicks: false, spotlightPadding: 10,
    styles: { beacon: {}, beaconInner: {}, beaconOuter: {}, buttonBack: {}, buttonClose: {}, buttonNext: {}, buttonSkip: {}, options: {}, overlay: {}, overlayLegacy: {}, overlayLegacyCenter: {}, spotlight: {}, spotlightLegacy: {}, tooltip: {}, tooltipContainer: {}, tooltipContent: {}, tooltipFooter: {}, tooltipFooterSpacer: {}, tooltipTitle: {} } });
const tooltipProps = (intro: boolean, next = vi.fn(), skip = vi.fn()): TooltipRenderProps => {
    const button = (label: string, onClick: () => void) => ({ 'aria-label': label, 'data-action': '', role: 'button', title: label, onClick });
    return { continuous: true, index: 0, isLastStep: false, size: 4, step: tooltipStep(intro), backProps: button('Back', vi.fn()), closeProps: button('Close', vi.fn()), primaryProps: button('Next', next), skipProps: button('Skip', skip), tooltipProps: { 'aria-modal': true, role: 'dialog', ref: () => {} } };
};

it('keeps the intro tooltip a closeable tip and gives detailed Help progress, skip and first-step back protection', () => {
    const next = vi.fn(), skip = vi.fn(); const view = render(<GuideTooltip {...tooltipProps(true, next, skip)} />);
    expect(screen.getByText('OEM')).toBeTruthy();
    expect(screen.queryByText('25%')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'common.close' })); expect(next).toHaveBeenCalledOnce();
    view.rerender(<GuideTooltip {...tooltipProps(false, next, skip)} />);
    expect(screen.getByText('25%')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Back' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Next' })); expect(next).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'common.skip' })); expect(skip).toHaveBeenCalledOnce();
});

it('positions and removes the spotlight for a disappearing target and stops advancing when inactive', () => {
    const target = document.createElement('button'); document.body.append(target); setRect(target, 20, 30, 100, 40);
    const advance = vi.fn(); const locate = () => target.isConnected ? target : null;
    const view = render(<GuideSpotlight active getCurrentTarget={locate} onAdvance={advance} padding={10} />);
    expect(view.container.querySelector<HTMLElement>('[style]')?.style.left).toBe('10px');
    fireEvent.click(view.container.firstElementChild!); expect(advance).toHaveBeenCalledOnce();
    target.remove(); act(() => { vi.advanceTimersToNextFrame(); });
    expect(view.container.querySelector('[style]')).toBeNull();
    view.rerender(<GuideSpotlight active={false} getCurrentTarget={locate} onAdvance={advance} />);
    fireEvent.click(view.container.firstElementChild!); expect(advance).toHaveBeenCalledOnce();
});
