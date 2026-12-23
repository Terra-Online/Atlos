import { afterEach, expect, it, vi } from 'vitest';

const storageKey = 'ui-prefs';

const loadPrefs = async (viewportWidth: number, persisted?: { version: number; state: object }) => {
    vi.stubGlobal('innerWidth', viewportWidth);
    vi.resetModules();
    if (persisted) localStorage.setItem(storageKey, JSON.stringify(persisted));
    return (await import('./uiPrefs')).useUiPrefsStore.getState();
};

afterEach(() => {
    localStorage.removeItem(storageKey);
    vi.unstubAllGlobals();
});

it('defaults to daylight for new and existing profiles and remembers opting into theme changes', async () => {
    expect((await loadPrefs(1440)).prefsSatelliteTheme).toBe(false);
    const prefs = await loadPrefs(1440, { version: 1, state: { theme: 'dark' } });
    expect(prefs.prefsSatelliteTheme).toBe(false);
    prefs.setPrefsSatelliteTheme(true);
    expect((await loadPrefs(1440)).prefsSatelliteTheme).toBe(true);
    prefs.setPrefsSatelliteTheme(false);
    expect((await loadPrefs(1440)).prefsSatelliteTheme).toBe(false);
});

it.each([
    [1440, 500],
    [1919, 500],
    [1920, 600],
    [2559, 600],
    [2560, 699],
])('opens a new sidebar at viewport width %i with a %ipx three-column layout', async (viewport, width) => {
    expect(await loadPrefs(viewport)).toMatchObject({ sidebarOpen: true, sidebarWidth: width });
});

it('restores a saved closed sidebar and custom width', async () => {
    const prefs = await loadPrefs(2560, {
        version: 1,
        state: { prefsSidebarEnabled: true, sidebarOpen: false, sidebarWidthV2: 360 },
    });
    expect(prefs).toMatchObject({ sidebarOpen: false, sidebarWidth: 360 });
});

it('uses the new defaults when sidebar persistence is disabled', async () => {
    const prefs = await loadPrefs(2560, {
        version: 1,
        state: { prefsSidebarEnabled: false, sidebarOpen: false, sidebarWidthV2: 360 },
    });
    expect(prefs).toMatchObject({ prefsSidebarEnabled: false, sidebarOpen: true, sidebarWidth: 699 });
});

it.each([
    [{ sidebarWidth: 450 }, 450],
    [{ sidebarWidth: 350 }, 500],
    [{ sidebarWidth: 450, sidebarWidthV2: 360 }, 360],
])('retains the version-zero sidebar migration for %j', async (state, width) => {
    const prefs = await loadPrefs(2560, {
        version: 0,
        state: { prefsSidebarEnabled: true, sidebarOpen: false, ...state },
    });
    expect(prefs).toMatchObject({ sidebarOpen: false, sidebarWidth: width });
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toMatchObject({
        version: 1,
        state: { sidebarWidthV2: width },
    });
});
