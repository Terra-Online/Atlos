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

it('shortens long bare links and reveals their exact destinations on hover or keyboard focus', () => {
    const href = 'https://example.com/?xxxxxxx';
    popover = installPopover();
    render(<CommentContent content={`See ${href} or https://example.org.`} />);

    const folded = screen.getByRole('link', { name: 'Go to example.com' });
    expect(folded.getAttribute('href')).toBe(href);
    const short = screen.getByRole('link', { name: 'https://example.org' });
    expect(short.getAttribute('href')).toBe('https://example.org');

    fireEvent.pointerOver(folded);
    const tooltip = screen.getByRole('tooltip');
    expect(popover.isOpen(tooltip)).toBe(true);
    expect(tooltip.textContent).toBe(href);
    expect(folded.getAttribute('aria-describedby')).toBe(tooltip.id);

    fireEvent.pointerDown(folded);
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => popover?.focusVisible(folded));
    expect(screen.getByRole('tooltip').textContent).toBe(href);
});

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
