import { afterEach, expect, it, vi } from 'vitest';
import { ensureStreamIteration } from './stream-iteration';
import { failureHelp } from './failure-help';
import { world } from './locale/data/ui/en-US.json';
import { needsCompatibility, startupProblem } from './runtime';

afterEach(() => vi.unstubAllGlobals());

it('distinguishes insecure pages, missing APIs and hosts that only lack optional JS features', () => {
    vi.stubGlobal('isSecureContext', false);
    vi.stubGlobal('navigator', {});
    expect(startupProblem()).toBe('insecure');
    vi.stubGlobal('isSecureContext', true);
    expect(startupProblem()).toBe('api');
    vi.stubGlobal('WebGL2RenderingContext', class {});
    vi.stubGlobal('Worker', class {});
    expect(startupProblem()).toBeUndefined();
    vi.stubGlobal('WebGL2RenderingContext', undefined);
    const requestAdapter = vi.fn();
    vi.stubGlobal('navigator', { gpu: { requestAdapter } });
    vi.stubGlobal('Worker', undefined);
    expect(startupProblem()).toBe('runtime');
    vi.stubGlobal('Worker', class {});
    vi.stubGlobal('Iterator', undefined);
    expect(startupProblem()).toBeUndefined();
    expect(needsCompatibility()).toBe(true);
    expect(requestAdapter).not.toHaveBeenCalled();
});

it('reads streams without native iteration, propagates failures and releases the lock on early exit', async () => {
    class ReaderStream<T> extends ReadableStream<T> {}
    for (const key of ['values', Symbol.asyncIterator])
        Object.defineProperty(ReaderStream.prototype, key, { configurable: true, value: undefined });
    vi.stubGlobal('ReadableStream', ReaderStream);
    expect(needsCompatibility()).toBe(true);
    ensureStreamIteration();
    const contents = new ReaderStream<number>({
        start(controller) {
            controller.enqueue(1);
            controller.enqueue(2);
            controller.close();
        },
    });
    const values: number[] = [];
    for await (const part of contents) values.push(part);
    expect(values).toEqual([1, 2]);
    expect(contents.locked).toBe(false);

    const cancel = vi.fn();
    const pending = new ReaderStream<number>({ start: c => c.enqueue(1), cancel });
    for await (const part of pending) {
        expect(part).toBe(1);
        break;
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(pending.locked).toBe(false);

    const broken = new ReaderStream({ start: c => c.error(new Error('read failed')) });
    await expect(broken[Symbol.asyncIterator]().next()).rejects.toThrow('read failed');
    expect(broken.locked).toBe(false);
});

it.each([
    ['Chrome/159.0', 'chrome://settings/system', 'chrome://gpu'],
    ['Chrome/159.0 Edg/159.0', 'edge://settings/system', 'edge://gpu'],
    ['Firefox/162.0', 'about:preferences#general', 'about:support'],
])('only offers the relevant settings when adapter access fails on %s', (userAgent, settings, diagnostics) => {
    vi.stubGlobal('navigator', { userAgent });
    const help = world.failure.help;
    const advice = failureHelp(help, undefined, { stage: 'adapter', preference: 'default' });
    expect(advice).toContain(settings);
    expect(advice).toContain(diagnostics);
    expect(failureHelp(help, undefined, { stage: 'adapter', preference: 'default', compatibilityOnly: true }))
        .toBe(help.compatibility);
    expect(failureHelp(help, undefined, { stage: 'device', preference: 'low-power' })).toBe(help.device);
    expect(failureHelp(help)).toBe('');
});

it('recommends an Android browser with WebGPU instead of desktop settings', () => {
    vi.stubGlobal('navigator', { userAgent: 'Android Chrome/159.0 Mobile' });
    const advice = failureHelp(world.failure.help, 'api');
    expect(advice).toContain('Chrome 121');
    expect(advice).not.toContain('chrome://');
});

it('names the active renderer on context loss and still identifies decoder failures', () => {
    const help = world.failure.help;
    const gl = { backend: 'webgl2', stage: 'renderer', preference: 'default' } as const;
    expect(failureHelp(help, undefined, gl)).toContain('WebGL2 rendering stopped');
    expect(failureHelp(help, undefined, { ...gl, stage: 'decoder' })).toBe(help.runtime);
    expect(failureHelp(help, undefined, { stage: 'renderer', preference: 'default' }))
        .toContain('WebGPU rendering stopped');
});
