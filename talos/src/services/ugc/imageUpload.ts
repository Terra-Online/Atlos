import { UGCClientError } from './error';

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const SUPPORTED_UPLOAD_MIME_TYPES = [
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/avif',
    'image/heic',
    'image/heif',
] as const;
export const HEIC_EXT_RE = /\.(heic|heif)$/i;

const uploadMime = new Set<string>(SUPPORTED_UPLOAD_MIME_TYPES);
export const UPLOAD_ACCEPT = [...SUPPORTED_UPLOAD_MIME_TYPES, '.heic', '.heif'].join(',');

export function validateUploadImage(file: File): void {
    const normalizedType = file.type.toLowerCase();
    if (!uploadMime.has(normalizedType) && !HEIC_EXT_RE.test(file.name)) {
        throw new UGCClientError('Unsupported image type.', 'unsupportedType');
    }

    if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
        throw new UGCClientError('Image is too large.', 'fileTooLarge');
    }
}

export function uploadErrorText(error: unknown, t: (key: string) => string): string {
    if (error instanceof UGCClientError) {
        const translated = t(`detail.errors.${error.code}`);
        const fallback = t(error.status ? 'detail.errors.backendUnknown' : 'detail.errors.uploadFailed');
        return typeof translated === 'string' && translated ? translated : fallback;
    }
    return t('detail.errors.uploadFailed');
}
