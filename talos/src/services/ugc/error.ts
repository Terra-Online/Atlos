export class UGCClientError extends Error {
    readonly code: string;
    readonly status?: number;

    constructor(message: string, code = 'UGC_ERROR', status?: number) {
        super(message);
        this.name = 'UGCClientError';
        this.code = code;
        this.status = status;
    }
}

export async function readUGCError(response: Response): Promise<UGCClientError> {
    try {
        const payload = await response.json() as {
            code?: string;
            message?: string;
            error?: {
                code?: string;
                message?: string;
            };
        };
        const rawCode = payload.code || payload.error?.code || `HTTP_${response.status}`;
        const code = normalizeUGCErrorCode(rawCode, response.status);
        const message = payload.message || payload.error?.message || code;
        return new UGCClientError(message, code, response.status);
    } catch {
        return new UGCClientError(
            `HTTP ${response.status}`,
            normalizeUGCErrorCode(`HTTP_${response.status}`, response.status),
            response.status,
        );
    }
}

function normalizeUGCErrorCode(code: string, status?: number): string {
    if (status === 429 || code === 'RATE_LIMITED') return 'rateLimited';
    if (code === 'MIME_NOT_ALLOWED') return 'unsupportedType';
    if (code === 'UPLOAD_SIZE_INVALID') return 'fileTooLarge';
    if (code === 'IMAGE_PROCESSING_FAILED') return 'imageDecodeFailed';
    return code;
}
