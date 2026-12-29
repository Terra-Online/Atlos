import { expect, it } from 'vitest';
import { normalizeRuby, plainRubyText, rubyFontText, rubyParts } from './ruby.js';

it('reads generated ruby and the old game syntax with either tag case', () => {
    const source = '<P="ゆうだい" PADDING=0>幽台</P>実験場';
    const exported = '<ruby>幽台<rt>ゆうだい</rt></ruby>実験場';
    const parts = [{ text: '幽台', reading: 'ゆうだい' }, { text: '実験場' }];
    expect(normalizeRuby(source)).toBe(exported);
    expect(rubyParts(source)).toEqual(parts);
    expect(rubyParts(exported)).toEqual(parts);
    expect(plainRubyText(exported)).toBe('幽台実験場');
    expect(rubyFontText(exported)).toBe('幽台ゆうだい実験場');
});

it('keeps text between multiple readings and treats unsupported markup as text', () => {
    const source = '<p="ゆきさいし" padding=0>雪祭司</p>の<p="こや" padding=0>小屋</p>';
    expect(rubyParts(source)).toEqual([
        { text: '雪祭司', reading: 'ゆきさいし' },
        { text: 'の' },
        { text: '小屋', reading: 'こや' },
    ]);
    const unsupported = '<ruby class="custom"><img></ruby>';
    expect(rubyParts(unsupported)).toEqual([{ text: unsupported }]);
});
