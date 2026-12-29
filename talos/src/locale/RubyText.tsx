import { rubyParts } from '@/lib/i18n/ruby.js';

export function RubyText({ text }: { text: string }) {
    return <>{rubyParts(text).map(({ text: base, reading }, index) =>
        reading ? <ruby key={index}>{base}<rt>{reading}</rt></ruby> : base,
    )}</>;
}
