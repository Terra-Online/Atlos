import { getFontRegionForLocale } from '@/lib/i18n/lang';
import { readInitialLocale } from '@/lib/i18n/runtime';
import { fontLoader } from './fontLoader';

// World's async entry can arrive before the parser creates the font owner.
const preload = () => void fontLoader(document, getFontRegionForLocale(readInitialLocale()));
if (document.body) preload();
else document.addEventListener('DOMContentLoaded', preload, { once: true });
