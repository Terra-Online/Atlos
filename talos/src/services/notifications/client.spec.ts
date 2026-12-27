import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/http/authRuntime', () => ({ getAuthBase: () => 'https://benchmark.invalid', getAuthHeaders: () => ({}) }));
vi.mock('@/services/http/request', () => ({ requestJson: vi.fn() }));
import { applyNotificationRead, normalizeNotificationItem, subscribeNotificationLive } from './client';

class Socket extends EventTarget {
    static OPEN = 1;
    static CONNECTING = 0;
    static instances: Socket[] = [];
    readyState = 0;
    send = vi.fn();
    close = vi.fn();
    constructor(_url: string) { super(); Socket.instances.push(this); }
    open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
    message(data: string) { this.dispatchEvent(new MessageEvent('message', { data })); }
}

describe('notification heartbeat compatibility', () => {
    let stop: () => void;
    beforeEach(() => {
        vi.useFakeTimers(); Socket.instances = [];
        vi.stubGlobal('WebSocket', Socket);
        stop = subscribeNotificationLive({ onUpdate: vi.fn() });
        Socket.instances[0].open();
    });
    afterEach(() => { stop(); vi.useRealTimers(); vi.unstubAllGlobals(); });

    it.each([
        ['offline', 'online', 'browser offline'],
        ['pagehide', 'pageshow', 'page hidden'],
    ])('closes cleanly on %s and resumes a single heartbeat on %s', (pause, resume, reason) => {
        const first = Socket.instances[0];
        window.dispatchEvent(new Event(pause));
        expect(first.close).toHaveBeenCalledExactlyOnceWith(1000, reason);
        vi.advanceTimersByTime(120_000);
        expect(first.send).not.toHaveBeenCalled();
        expect(Socket.instances).toHaveLength(1);
        window.dispatchEvent(new Event(resume));
        window.dispatchEvent(new Event(resume));
        expect(Socket.instances).toHaveLength(2);
        const next = Socket.instances[1];
        next.open();
        first.open();
        first.dispatchEvent(new Event('close'));
        vi.advanceTimersByTime(50_000);
        expect(first.send).not.toHaveBeenCalled();
        expect(next.send).toHaveBeenCalledExactlyOnceWith('OEMping1');
        next.message('OEMping1');
        vi.advanceTimersByTime(15_000);
        expect(next.close).not.toHaveBeenCalled();
        expect(Socket.instances).toHaveLength(2);
    });

    it('does not reopen a hidden page when connectivity returns', () => {
        window.dispatchEvent(new Event('pagehide'));
        window.dispatchEvent(new Event('offline'));
        window.dispatchEvent(new Event('online'));
        vi.advanceTimersByTime(120_000);
        expect(Socket.instances).toHaveLength(1);
        expect(Socket.instances[0].close).toHaveBeenCalledOnce();
        window.dispatchEvent(new Event('pageshow'));
        expect(Socket.instances).toHaveLength(2);
    });

    it('uses platform echo for healthy connections without changing the interval', () => {
        const socket = Socket.instances[0];
        vi.advanceTimersByTime(49_999); expect(socket.send).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1); expect(socket.send).toHaveBeenLastCalledWith('OEMping1');
        socket.message('OEMping1');
        vi.advanceTimersByTime(50_000); expect(socket.send).toHaveBeenLastCalledWith('OEMping1');
        socket.message('OEMping1');
        vi.advanceTimersByTime(15_000); expect(socket.close).not.toHaveBeenCalled();
    });

    it('ignores a late static echo after timeout and retains the two-miss close policy', () => {
        const socket = Socket.instances[0];
        vi.advanceTimersByTime(65_000);
        expect(socket.close).not.toHaveBeenCalled();
        vi.advanceTimersByTime(35_000);
        const token = socket.send.mock.calls.at(-1)![0] as string;
        expect(token).toMatch(/^[A-Za-z0-9]{8}$/); expect(token).not.toBe('OEMping1');
        socket.message('OEMping1');
        vi.advanceTimersByTime(15_000);
        expect(socket.close).toHaveBeenCalledWith(4000, 'notification heartbeat timeout');
    });

    it('accepts a nonce acknowledgement after recovery and stays in nonce mode', () => {
        const socket = Socket.instances[0];
        vi.advanceTimersByTime(100_000);
        socket.message(socket.send.mock.calls.at(-1)![0] as string);
        vi.advanceTimersByTime(50_000);
        const token = socket.send.mock.calls.at(-1)![0] as string;
        expect(token).not.toBe('OEMping1'); socket.message(token);
        vi.advanceTimersByTime(15_000); expect(socket.close).not.toHaveBeenCalled();
    });
});


it('accepts read updates and ignores an obsolete ready snapshot without polling', () => {
    vi.stubGlobal('WebSocket', Socket);
    const onRead = vi.fn(), onReady = vi.fn();
    const stop = subscribeNotificationLive({ onUpdate: vi.fn(), onRead, onReady });
    try {
        const socket = Socket.instances.at(-1)!;
        socket.open();
        const update = { category: 'system', ids: ['one'], readAt: '2026-10-28T00:00:00Z', unread: { system: 0, community: 1, total: 1 } };
        socket.message(JSON.stringify({ event: 'notification.read', ...update }));
        socket.message(JSON.stringify({ event: 'notification.ready', unread: { system: 10, community: 1, total: 11 } }));
        expect(onRead).toHaveBeenCalledExactlyOnceWith(update);
        expect(onReady).not.toHaveBeenCalled();
        socket.message(JSON.stringify({ event: 'notification.read', ...update, ids: 'bad' }));
        expect(onRead).toHaveBeenCalledOnce();
    } finally { stop(); vi.unstubAllGlobals(); }
});

it('keeps an older event unread when it arrives in the inbox after a read-all', () => {
    const readAt = '2026-10-28T00:00:00Z';
    const raw = { type: 'community.comment.vote', createdAt: '2026-10-27T00:00:00Z' };
    const late = normalizeNotificationItem({ ...raw, id: 'late', projectedAt: '2026-10-29T00:00:00Z' })!;
    const legacy = normalizeNotificationItem({ ...raw, id: 'legacy' })!;
    const result = applyNotificationRead([late, legacy], {
        category: 'community', ids: null, readAt, unread: { system: 0, community: 1, total: 1 },
    });
    expect(result.map((item) => item.readAt)).toEqual([null, readAt]);
});
