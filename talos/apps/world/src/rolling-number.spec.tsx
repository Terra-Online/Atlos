import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { RollingNumber } from './rolling-number';

afterEach(cleanup);

it('keeps a single readable value through carries, reversals and sign changes', () => {
    const number = (value: string) => <RollingNumber value={value} />;
    const { container, rerender } = render(number('9.9'));
    const outgoing = () =>
        Array.from(container.querySelectorAll('[data-from]'), (digit) => [
            digit.getAttribute('data-from'),
            digit.textContent,
        ]);
    expect(outgoing()).toEqual([]);
    rerender(number('10.0'));
    expect(container.textContent).toBe('10.0');
    expect(outgoing()).toEqual([
        ['9', '0'],
        ['9', '0'],
    ]);
    rerender(number('9.0'));
    expect(container.textContent).toBe('9.0');
    expect(outgoing()).toEqual([['0', '9']]);
    rerender(number('-0.2'));
    expect(container.textContent).toBe('-0.2');
    expect(outgoing()).toEqual([
        ['9', '0'],
        ['0', '2'],
    ]);
});
