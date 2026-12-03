import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { installPopover } from '../../../../test-support/browser';
import { CommentContent } from './CommentContent';

vi.mock('@/locale', () => ({ useTranslateUI: () => () => 'Go to {host}' }));

let popover: ReturnType<typeof installPopover> | undefined;
afterEach(() => {
    cleanup();
    popover?.restore();
    popover = undefined;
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
