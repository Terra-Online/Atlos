import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { registerSurfacePointNavigation } from '@/services/map/navigation';
import { encodePointIdToken } from '@/services/routing/pointToken';
import { installPopover } from '../../../../test-support/browser';
import { CommentContent } from './CommentContent';

vi.mock('@/locale', async () => {
    const { default: labels } = await import('@/locale/data/ui/en-US.json');
    const { goToHost, goToPoint } = labels.detail.comments;
    return { useTranslateUI: () => (key: string) => key === 'detail.comments.goToPoint' ? goToPoint : goToHost };
});

let popover: ReturnType<typeof installPopover> | undefined;
let unregister: (() => void) | undefined;
afterEach(() => {
    cleanup();
    popover?.restore();
    popover = undefined;
    unregister?.();
    unregister = undefined;
});

it.each(['http://example.com', 'https://example.com/?xxxxxxx'])(
    'folds %s and reveals the exact destination on hover or keyboard focus',
    (href) => {
        popover = installPopover();
        render(<CommentContent content={`See ${href}.`} />);

        const folded = screen.getByRole('link', { name: 'Go to example.com' });
        expect(folded.getAttribute('href')).toBe(href);

        fireEvent.pointerOver(folded);
        const tooltip = screen.getByRole('tooltip');
        expect(popover.isOpen(tooltip)).toBe(true);
        expect(tooltip.textContent).toBe(href);
        expect(folded.getAttribute('aria-describedby')).toBe(tooltip.id);

        fireEvent.pointerDown(folded);
        expect(screen.queryByRole('tooltip')).toBeNull();
        act(() => popover?.focusVisible(folded));
        expect(screen.getByRole('tooltip').textContent).toBe(href);
    },
);

it('keeps surrounding punctuation, code, and Markdown link labels intact', () => {
    const href = 'HTTPS://example.com/wiki/A_(B)?q=__x__&e=:sns_001:&id=1';
    const { container } = render(<CommentContent content={
        `链接 (${href})， [https://label.example](https://actual.example) \`https://code.example\``
    } />);

    const [autolink, labeled] = screen.getAllByRole('link');
    expect(autolink.getAttribute('href')).toBe(href);
    expect(labeled.textContent).toBe('https://label.example');
    expect(labeled.getAttribute('href')).toBe('https://actual.example');
    expect(container.textContent).toContain('链接 (Go to example.com)，');
    expect(container.querySelector('code')?.textContent).toBe('https://code.example');
    expect(container.querySelector('img,u,a a')).toBeNull();
});

const pointId = '9800000003';
const pointToken = encodePointIdToken(pointId);

it.each(['oem.re', 'opendfieldmap.org', 'opendfieldmap.cn'])(
    'navigates from a %s point link with the original content target',
    async (host) => {
        const navigate = vi.fn();
        unregister = registerSurfacePointNavigation(navigate);
        const text = `${host}/${pointToken}?commentId=reply%2F1`;
        const href = `https://${text}`;
        render(<CommentContent content={host === 'oem.re' ? text : href} />);
        const link = screen.getByRole('link', { name: 'Go to point' });
        expect(link.getAttribute('href')).toBe(href);
        expect(link.getAttribute('aria-description')).toBe(host === 'oem.re' ? text : href);
        expect(fireEvent.click(link)).toBe(false);
        await waitFor(() => expect(navigate).toHaveBeenCalledWith({
            pointId, regionKey: 'Dijiang', subregionKey: 'DJ_1', content: { kind: 'comment', id: 'reply/1' },
        }));
    },
);

it('leaves modified clicks, external links, and clicks outside the map to the browser', () => {
    const href = `https://oem.re/${pointToken}`;
    render(<CommentContent content={`${href} https://oem.re.example/${pointToken}`} />);
    const internal = screen.getByRole('link', { name: 'Go to point' });
    expect(fireEvent.click(internal)).toBe(true);

    const navigate = vi.fn();
    unregister = registerSurfacePointNavigation(navigate);
    expect(fireEvent.click(internal, { ctrlKey: true })).toBe(true);
    expect(fireEvent.click(screen.getByRole('link', { name: 'Go to oem.re.example' }))).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
});

it('keeps the real point URL in the popover and respects explicit labels and non-point paths', () => {
    popover = installPopover();
    const href = 'https://oem.re/0dL4XkZ';
    const query = 'https://opendfieldmap.cn/?r=VL&p=9800000003';
    render(<CommentContent content={`(${href}) ${query} [Start](${href}) https://opendfieldmap.org/intel/`} />);
    const points = screen.getAllByRole('link', { name: 'Go to point' });
    expect(points.map(point => point.getAttribute('href'))).toEqual([href, query]);
    expect(screen.getByRole('link', { name: 'Start' }).getAttribute('href')).toBe(href);
    expect(screen.getByRole('link', { name: 'Go to opendfieldmap.org' })).toBeTruthy();
    fireEvent.pointerOver(points[0]);
    expect(screen.getByRole('tooltip').textContent).toBe(href);
});
