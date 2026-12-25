import { UGCClientError } from './error';

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const CLIENT_WEBP_MAX_BYTES = 4 * 1024 * 1024;
const CLIENT_WEBP_MAX_EDGE = 2160;
const CLIENT_WEBP_QUALITY = 0.8;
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

export function clipboardImages(clipboard: DataTransfer): File[] {
    const files = Array.from(clipboard.files ?? []);
    const candidates = files.length ? files : Array.from(clipboard.items ?? [])
        .filter((item) => item.kind === 'file')
        .flatMap((item) => item.getAsFile() ?? []);
    return candidates.filter((file) => file.type.startsWith('image/') || HEIC_EXT_RE.test(file.name));
}

export function validateAttachments(retainedBytes: number[], files: File[]): void {
    if (retainedBytes.length + files.length > 10) {
        throw new UGCClientError('Too many attachments.', 'FEEDBACK_ATTACHMENT_COUNT');
    }
    files.forEach(validateUploadImage);
    const total = retainedBytes.reduce((sum, size) => sum + size, 0)
        + files.reduce((sum, file) => sum + file.size, 0);
    if (total > 24 * 1024 * 1024) {
        throw new UGCClientError('Attachments are too large.', 'FEEDBACK_ATTACHMENT_TOTAL');
    }
}

export function validateUploadImage(file: File): void {
    const normalizedType = file.type.toLowerCase();
    if (!uploadMime.has(normalizedType) && !HEIC_EXT_RE.test(file.name)) {
        throw new UGCClientError('Unsupported image type.', 'unsupportedType');
    }

    if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
        throw new UGCClientError('Image is too large.', 'fileTooLarge');
    }
}

// VP8X may be followed by padded ICC, alpha or other chunks before the image.
function isLosslessWebp(buffer: ArrayBuffer): boolean {
    const view = new DataView(buffer);
    for (let offset = 12; offset + 8 <= view.byteLength;) {
        const tag = view.getUint32(offset);
        if (tag === 0x5650384c) return true; // VP8L
        if (tag === 0x56503820 || tag === 0x414e494d) return false; // VP8 or ANIM
        const size = view.getUint32(offset + 4, true);
        offset += 8 + size + (size & 1);
    }
    return false;
}

export async function prepareClientUploadImage(
    file: File,
    onProgress?: (progress: number) => void,
): Promise<File> {
    if (file.type.toLowerCase() === 'image/heic' || file.type.toLowerCase() === 'image/heif' || HEIC_EXT_RE.test(file.name)) {
        onProgress?.(0.35);
        return file;
    }

    if (file.size >= CLIENT_WEBP_MAX_BYTES) {
        onProgress?.(0.08);
        return file;
    }

    onProgress?.(0.08);
    let bitmap: ImageBitmap;
    try {
        bitmap = await createImageBitmap(file);
    } catch {
        throw new UGCClientError('Image could not be decoded.', 'imageDecodeFailed');
    }
    try {
        const edge = Math.max(bitmap.width, bitmap.height);
        if (edge >= CLIENT_WEBP_MAX_EDGE) {
            onProgress?.(0.18);
            return file;
        }

        if (file.type.toLowerCase() === 'image/webp' && !isLosslessWebp(await file.arrayBuffer())) {
            onProgress?.(0.35);
            return file;
        }

        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            throw new UGCClientError('Canvas unavailable.', 'imageProcessingUnavailable');
        }
        ctx.drawImage(bitmap, 0, 0);
        onProgress?.(0.2);

        const blob = await new Promise<Blob | null>((resolve) => {
            canvas.toBlob(resolve, 'image/webp', CLIENT_WEBP_QUALITY);
        });
        if (!blob || blob.size <= 0 || blob.size > MAX_UPLOAD_BYTES) {
            throw new UGCClientError('Processed image is too large.', 'processedTooLarge');
        }

        onProgress?.(0.35);
        return new File([blob], replaceExtension(file.name, 'webp'), { type: 'image/webp' });
    } finally {
        bitmap.close();
    }
}

function replaceExtension(filename: string, ext: string): string {
    const base = filename.replace(/\.[^.]+$/, '');
    return `${base || 'upload'}.${ext}`;
}

export function uploadErrorText(error: unknown, t: (key: string) => string): string {
    if (error instanceof UGCClientError) {
        if (error.code === 'FEEDBACK_ATTACHMENT_COUNT') return t('feedback.attachmentCount');
        if (error.code === 'FEEDBACK_ATTACHMENT_TOTAL') return t('feedback.attachmentTotal');
        const translated = t(`detail.errors.${error.code}`);
        const fallback = t(error.status ? 'detail.errors.backendUnknown' : 'detail.errors.uploadFailed');
        return typeof translated === 'string' && translated ? translated : fallback;
    }
    return t('detail.errors.uploadFailed');
}
