import { useAuthStore } from '@/store/auth';
import { requestSessionRevalidation } from '@/services/auth/sessionEvents';
import { isVerifiedAnonymousSession } from '@/services/auth/sessionReadiness';
import { createMarkerQueue, failedBatchMarkers, listByMarkerIds, runUGCBatches, type MarkerBatchPayload } from './batch';
import { readUGCError, UGCClientError } from './error';
import { MARKER_IMAGE_LIMIT, MAX_GALLERY_IMAGES } from './imageGallery';
import { prepareClientUploadImage, validateAttachments, validateUploadImage } from './imageUpload';
import { ReadCache } from './readCache';
import { ugcQueryBase } from './queryBase';
export { UGCClientError } from './error';
import { getAuthBase, getAuthHeaders } from '@/services/http/authRuntime';
import { requestJson as requestHttpJson } from '@/services/http/request';
import { MARKER_TYPE_DICT, type IMarkerData } from '@/data/marker';
import { buildPointShareToken } from '@/services/routing/share';

export type UGCUploadableCategory = 'collection' | 'archives' | 'exploration';

export type UGCUploadTarget = IMarkerData & {
    uploadCategory: UGCUploadableCategory;
};

export type UGCSubmissionStatus =
    | 'pending_openai'
    | 'pending_audit'
    | 'active'
    | 'flagged'
    | 'stale';

export type UGCImage = {
    id: string;
    snapshotId?: string;
    markerId: string;
    url: string;
    content: string | null;
    author?: {
        nickname: string;
        publicUid: string;
    } | null;
    createdAt: string;
    upvoteCount?: number;
    upvoted?: boolean;
    flagged?: boolean;
    status?: UGCSubmissionStatus;
};

export type UGCCommentVoteValue = -1 | 0 | 1;

export type UGCCommentAuthor = {
    nickname: string;
    publicUid: string;
    role?: 'p' | 'a';
    avatar?: number;
};

export type UGCCommentAttachment = { id: string; spoiler: boolean; sourceSizeBytes: number };
export type UGCCommentAttachmentInput = UGCCommentAttachment | { key: string; file: File; spoiler: boolean };
type ScreenshotUpload = { attachments: UGCCommentAttachmentInput[]; clientRequestId: string };

export type UGCComment = {
    type: 'comment';
    id: string;
    // Unsaved optimistic content has no server snapshot yet.
    snapshotId?: string;
    markerId: string;
    poiHash?: string;
    poiType?: string;
    parentId: string | null;
    depth: number;
    content: string;
    attachments?: UGCCommentAttachment[];
    translatedContent?: string;
    translationSourceLanguage?: string;
    translationTargetLanguage?: string;
    translationHidden?: boolean;
    translationStatus?: 'translating' | 'failed';
    author?: UGCCommentAuthor | null;
    createdAt: string;
    score: number;
    viewerVote?: UGCCommentVoteValue;
    flagged?: boolean;
    status?: UGCSubmissionStatus;
    replyCount: number;
    replies: UGCCommentNode[];
};

export type UGCCommentPlaceholder = {
    type: 'placeholder';
    id: string;
    markerId: string;
    parentId: string | null;
    depth: number;
    replyCount: number;
    replies: UGCCommentNode[];
};

export type UGCCommentNode = UGCComment | UGCCommentPlaceholder;

export type UGCCommentContext = {
    targetId: string;
    path: UGCCommentNode[];
    replies: UGCCommentNode[];
    repliesTruncated: boolean;
};

export async function getUGCCommentById(markerId: string, commentId: string): Promise<UGCCommentContext> {
    const accountVersion = useAuthStore.getState().sessionVersion;
    const search = new URLSearchParams({ markerId });
    const response = await fetch(
        `${ugcQueryBase}/comments/${encodeURIComponent(commentId)}?${search.toString()}`,
        { credentials: 'include', headers: getAuthHeaders() },
    );
    if (!response.ok) throw await readUGCError(response);
    const payload = await response.json() as { item?: UGCCommentContext };
    if (useAuthStore.getState().sessionVersion !== accountVersion) {
        throw new UGCClientError('Session changed during comment read.', 'SESSION_CHANGED');
    }
    if (!payload.item) throw new UGCClientError('Comment response is missing.', 'UGC_ERROR');
    return payload.item;
}

export type UGCUploadSubmission = {
    id: string;
    markerId: string;
    status: UGCSubmissionStatus;
    filePath: string;
    snapshotId: string;
};

export type UGCSubmissionImage = UGCImage & {
    poiHash: string;
    poiType: string;
    snapshotId: string;
    filePath: string;
    flagCount?: number;
    status: UGCSubmissionStatus;
};

export type UGCCommentSubmission = {
    id: string;
    markerId: string;
    parentId: string | null;
    depth: number;
    status: UGCSubmissionStatus;
    snapshotId: string;
    attachments?: UGCCommentAttachment[];
};

type ImageCacheEntry = {
    expiresAt: number;
    images: UGCImage[];
};

type CommentCacheEntry = {
    expiresAt: number;
    comments: UGCCommentNode[];
};

type SubmissionCacheEntry = {
    expiresAt: number;
    images: UGCSubmissionImage[];
};

const UGC_API_BASE = `${getAuthBase()}/uploads/v1`;
export function getUGCCommentAttachmentUrl(id: string, snapshotId: string, attachmentId: string): string {
    return `${UGC_API_BASE}/comments/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapshotId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

const PRIVATE_IMAGE_CACHE_POSITIVE_TTL_MS = 5 * 60 * 1000;
const PUBLIC_IMAGE_CACHE_POSITIVE_TTL_MS = 30 * 1000;
const IMAGE_CACHE_EMPTY_TTL_MS = 10 * 1000;
const COMMENT_CACHE_POSITIVE_TTL_MS = 30 * 1000;
const COMMENT_CACHE_EMPTY_TTL_MS = 10 * 1000;
const SUBMISSION_CACHE_TTL_MS = 0;
const UGC_UPLOADABLE_CATEGORIES = new Set<UGCUploadableCategory>([
    'collection',
    'archives',
    'exploration',
]);
const imageCache = new ReadCache<ImageCacheEntry>();
const publicImageCache = new ReadCache<ImageCacheEntry>();
const commentCache = new ReadCache<CommentCacheEntry>();
const publicCommentCache = new ReadCache<CommentCacheEntry>();
const submissionCache = new ReadCache<SubmissionCacheEntry>();
let commentAccountVersion = useAuthStore.getState().sessionVersion;
function syncCommentAccount(): number {
    const version = useAuthStore.getState().sessionVersion;
    if (version !== commentAccountVersion) {
        commentCache.clear();
        publicCommentCache.clear();
        commentAccountVersion = version;
        queueComments = createCommentQueue(version, false);
        queuePublicComments = createCommentQueue(version, true);
    }
    return version;
}

export const invalidateUGCImageCache = (markerId: string): void => {
    imageCache.delete(markerId);
};

export const invalidateUGCPublicImageCache = (markerId: string): void => {
    publicImageCache.delete(markerId);
};

export const invalidateUGCSubmissionCache = (markerId: string): void => {
    submissionCache.delete(markerId);
};

export const invalidateUGCCommentCache = (markerId: string): void => {
    commentCache.delete(markerId);
    publicCommentCache.delete(markerId);
};

export const peekUGCImages = (markerId: string): UGCImage[] | null => {
    const cached = imageCache.get(markerId);
    if (!cached || cached.expiresAt <= Date.now()) {
        return null;
    }
    return cached.images;
};

export const peekPublicUGCImages = (markerId: string): UGCImage[] | null => {
    const cached = publicImageCache.get(markerId);
    if (!cached || cached.expiresAt <= Date.now()) {
        return null;
    }
    return cached.images;
};

const commentCacheFor = (publicOnly: boolean) => publicOnly ? publicCommentCache : commentCache;

export const peekUGCComments = (markerId: string): UGCCommentNode[] | null => {
    syncCommentAccount();
    return commentCacheFor(isVerifiedAnonymousSession()).get(markerId)?.comments ?? null;
};

export const peekUGCMyImages = (markerId: string): UGCSubmissionImage[] | null => {
    const cached = submissionCache.get(markerId);
    if (!cached || cached.expiresAt <= Date.now()) {
        return null;
    }
    return cached.images;
};

export function resolveUGCUploadTarget(point: IMarkerData): UGCUploadTarget | null {
    const category = MARKER_TYPE_DICT[point.type]?.category?.sub;
    if (!isUGCUploadableCategory(category)) {
        return null;
    }
    return {
        ...point,
        uploadCategory: category,
    };
}

export async function listUGCImages(markerId: string): Promise<UGCImage[]> {
    return listUGCImagesByMarkerIds([markerId]).then((grouped) => grouped[markerId] ?? []);
}

export async function listPublicUGCImages(markerId: string): Promise<UGCImage[]> {
    return listPublicUGCImagesByMarkerIds([markerId]).then((grouped) => grouped[markerId] ?? []);
}

export async function listUGCComments(markerId: string): Promise<UGCCommentNode[]> {
    return listUGCCommentsByMarkerIds([markerId]).then((grouped) => grouped[markerId] ?? []);
}

export async function listUGCImagesByMarkerIds(markerIds: string[]): Promise<Record<string, UGCImage[]>> {
    return listByMarkerIds(markerIds, peekUGCImages, queueImages);
}

export async function listPublicUGCImagesByMarkerIds(markerIds: string[]): Promise<Record<string, UGCImage[]>> {
    return listByMarkerIds(markerIds, peekPublicUGCImages, queuePublicImages);
}

export async function listUGCCommentsByMarkerIds(markerIds: string[]): Promise<Record<string, UGCCommentNode[]>> {
    const version = syncCommentAccount();
    const publicOnly = isVerifiedAnonymousSession();
    const cache = commentCacheFor(publicOnly);
    const items = await listByMarkerIds(
        markerIds,
        (markerId) => cache.get(markerId)?.comments ?? null,
        publicOnly ? queuePublicComments : queueComments,
    );
    assertCommentSession(version, publicOnly);
    return items;
}

export async function listUGCMyImages(markerId: string): Promise<UGCSubmissionImage[]> {
    return listUGCMyImagesByMarkerIds([markerId]).then((grouped) => grouped[markerId] ?? []);
}

export type PointImageLists = { images?: UGCImage[]; myImages?: UGCSubmissionImage[] };

// A newly opened detail needs current eligibility. Share only in-flight detail reads.
let pointImageAccount = { uid: '', pending: new Map<string, Promise<PointImageLists>>() };

export function listUGCPointImages(markerId: string, userId?: string): Promise<PointImageLists> {
    const uid = userId ?? '';
    if (pointImageAccount.uid !== uid) {
        imageCache.clear();
        pointImageAccount = { uid, pending: new Map() };
    }
    const account = pointImageAccount;
    const pending = account.pending.get(markerId);
    if (pending) return pending;
    const request = readPointImages(markerId, Boolean(userId)).finally(() => {
        account.pending.delete(markerId);
    });
    account.pending.set(markerId, request);
    return request;
}

async function readPointImages(markerId: string, includeMine: boolean): Promise<PointImageLists> {
    const result: PointImageLists = {};
    let sessionExpired = false;
    await runUGCBatches([markerId], async () => {
        const scope = import.meta.env.DEV ? 'test' : 'prod';
        // One metadata read lets the gallery finish a series crossing the normal page boundary.
        const search = new URLSearchParams({ markerId, scope, limit: String(MAX_GALLERY_IMAGES), view: 'detail' });
        if (includeMine) search.set('includeMine', '1');
        const response = await fetch(`${ugcQueryBase}/images?${search}`, includeMine
            ? { credentials: 'include', headers: getAuthHeaders() }
            : { credentials: 'omit' });
        if (includeMine && (response.status === 401 || response.status === 403)) {
            sessionExpired = true;
            return;
        }
        if (!response.ok) throw await readUGCError(response);
        if (!includeMine) {
            const payload = await response.json() as MarkerBatchPayload<UGCImage>;
            if (!failedBatchMarkers(payload, [markerId]).has(markerId)) {
                result.images = payload.items.map(normalizeUGCImage);
            }
            result.myImages = [];
            return;
        }
        const payload = await response.json() as {
            images: MarkerBatchPayload<UGCImage> & { error?: unknown };
            mine: { items: UGCSubmissionImage[]; error?: unknown };
        };
        if (!payload.images.error && !failedBatchMarkers(payload.images, [markerId]).has(markerId)) {
            result.images = payload.images.items.map(normalizeUGCImage);
        }
        if (!payload.mine.error) result.myImages = payload.mine.items.map(normalizeUGCSubmissionImage);
    });
    if (sessionExpired) return { images: (await readPointImages(markerId, false)).images };
    return result;
}

export async function getUGCImageById(markerId: string, imageId: string): Promise<UGCImage> {
    const scope = import.meta.env.DEV ? 'test' : 'prod';
    const search = new URLSearchParams({
        markerId,
        scope,
    });
    const response = await fetch(
        `${ugcQueryBase}/images/${encodeURIComponent(imageId)}?${search.toString()}`,
        {
            credentials: 'include',
            headers: getAuthHeaders(),
        },
    );
    if (!response.ok) {
        throw await readUGCError(response);
    }
    const payload = await response.json() as { item?: UGCImage };
    if (!payload.item) {
        throw new UGCClientError('Image response is missing.', 'UGC_ERROR');
    }
    return normalizeUGCImage(payload.item);
}

export async function listUGCMyImagesByMarkerIds(markerIds: string[]): Promise<Record<string, UGCSubmissionImage[]>> {
    return listByMarkerIds(markerIds, peekUGCMyImages, queueSubmissions);
}

export async function uploadUGCImage(
    point: UGCUploadTarget,
    file: File,
    onProgress?: (progress: number) => void,
    onUploadSent?: () => void,
): Promise<UGCUploadSubmission> {
    validateUploadImage(file);
    const preparedFile = await prepareClientUploadImage(file, onProgress);
    const formData = new FormData();
    formData.set('markerId', point.id);
    formData.set('poiHash', buildPoiHash(point));
    formData.set('poiType', point.type);
    formData.set('file', preparedFile);

    const payload = await uploadFormData<{
        submission?: UGCUploadSubmission;
    }>(`${UGC_API_BASE}/images`, formData, (progress) => {
        onProgress?.(0.35 + progress * 0.65);
    }, () => {
        onProgress?.(1);
        onUploadSent?.();
    });
    if (!payload.submission) {
        throw new UGCClientError('Upload response missing submission.', 'uploadInvalidResponse');
    }

    invalidateUGCImageCache(point.id);
    invalidateUGCPublicImageCache(point.id);
    invalidateUGCSubmissionCache(point.id);
    return payload.submission;
}

export async function submitUGCComment(
    point: IMarkerData,
    content: string,
    parentId?: string | null,
    upload?: ScreenshotUpload,
): Promise<UGCCommentSubmission> {
    const url = `${UGC_API_BASE}/comments`;
    const fields = {
        markerId: point.id,
        poiHash: buildPoiHash(point),
        poiType: point.type,
        content,
        ...(parentId ? { parentId } : {}),
    };
    const payload = upload
        ? await uploadCommentScreenshots(url, fields, upload)
        : await postJson<{ submission?: UGCCommentSubmission }>(url, fields);

    if (!payload.submission) {
        throw new UGCClientError('Comment response missing submission.', 'commentInvalidResponse');
    }

    invalidateUGCCommentCache(point.id);
    return payload.submission;
}

export async function editUGCComment(
    commentId: string,
    content: string,
    parentSnapshotId: string,
    upload?: ScreenshotUpload,
): Promise<UGCCommentSubmission> {
    const url = `${UGC_API_BASE}/comments/${encodeURIComponent(commentId)}/edit`;
    const fields = { content, parentSnapshotId };
    const payload = upload
        ? await uploadCommentScreenshots(url, fields, upload)
        : await postJson<{ submission?: UGCCommentSubmission }>(url, fields);

    if (!payload.submission) {
        throw new UGCClientError(
            'Comment edit response missing submission.',
            'commentInvalidResponse',
        );
    }

    invalidateUGCCommentCache(payload.submission.markerId);
    return payload.submission;
}

export type UGCImageActionPatch = Partial<Pick<UGCImage, 'upvoteCount' | 'upvoted' | 'flagged' | 'status'>> & {
    id: string;
};

export type UGCCommentActionPatch = Partial<Pick<UGCComment, 'content' | 'score' | 'viewerVote' | 'flagged' | 'status'>> & {
    id: string;
};

type UGCImageActionResponse = {
    ok?: boolean;
    upvoteCount?: number;
    flagCount?: number;
    status?: UGCSubmissionStatus;
};

type UGCCommentActionResponse = {
    ok?: boolean;
    vote?: UGCCommentVoteValue;
    score?: number;
    flagCount?: number;
    status?: UGCSubmissionStatus;
    content?: string;
};

export type UGCCommentTrans = {
    snapshotId?: string;
    commentId: string;
    translatedContent?: string;
    sourceLanguage?: string;
    targetLanguage: string;
    provider: string;
    glossaryApplied: boolean;
    cached: boolean;
    error?: string;
};

export type UGCCommentTransOptions = {
    cachedOnly?: boolean;
    sourceLang?: string;
};

export async function toggleUGCImageUpvote(imageId: string, upvoted: boolean): Promise<UGCImageActionPatch> {
    return updateUGCImageAction(imageId, upvoted ? 'upvote' : 'unvote');
}

export async function toggleUGCImageFlag(imageId: string, flagged: boolean): Promise<UGCImageActionPatch> {
    return updateUGCImageAction(imageId, flagged ? 'flag' : 'unflag');
}

export async function deleteUGCImage(
    imageId: string,
): Promise<{ authorDeletedAt: string }> {
    return deleteUGCSubmission('images', imageId);
}

export async function voteUGCComment(commentId: string, value: 1 | -1): Promise<UGCCommentActionPatch> {
    return updateUGCCommentAction(commentId, value === 1 ? 'upvote' : 'downvote');
}

export async function toggleUGCCommentFlag(commentId: string, flagged: boolean): Promise<UGCCommentActionPatch> {
    return updateUGCCommentAction(commentId, flagged ? 'flag' : 'unflag');
}

export async function deleteUGCComment(
    commentId: string,
): Promise<{ authorDeletedAt: string }> {
    return deleteUGCSubmission('comments', commentId);
}

async function deleteUGCSubmission(
    kind: 'comments' | 'images',
    id: string,
): Promise<{ authorDeletedAt: string }> {
    const response = await fetch(
        `${UGC_API_BASE}/${kind}/${encodeURIComponent(id)}`,
        {
            method: 'DELETE',
            credentials: 'include',
            headers: getAuthHeaders(),
        },
    );
    if (!response.ok) throw await readUGCError(response);
    const payload = (await response.json()) as {
        ok?: boolean;
        authorDeletedAt?: string;
    };
    if (payload.ok !== true || !payload.authorDeletedAt) {
        throw new UGCClientError(
            'Deletion response is invalid.',
            'deleteInvalidResponse',
        );
    }
    return { authorDeletedAt: payload.authorDeletedAt };
}

export async function transUGCComments(
    commentIds: string[],
    targetLang: string,
    sourceLangOrOptions?: string | UGCCommentTransOptions,
): Promise<UGCCommentTrans[]> {
    const normalizedIds = [...new Set(commentIds.map((id) => id.trim()).filter(Boolean))];
    if (normalizedIds.length === 0) return [];
    const options = typeof sourceLangOrOptions === 'string'
        ? { sourceLang: sourceLangOrOptions }
        : sourceLangOrOptions;

    const payload = await postJson<{ items: UGCCommentTrans[] }>(
        `${UGC_API_BASE}/comments/translations`,
        {
            commentIds: normalizedIds,
            targetLanguage: targetLang,
            ...(options?.sourceLang ? { sourceLanguage: options.sourceLang } : {}),
            ...(options?.cachedOnly ? { cachedOnly: true } : {}),
        },
        !options?.cachedOnly,
    );

    return payload.items;
}

async function updateUGCImageAction(imageId: string, action: string): Promise<UGCImageActionPatch> {
    const response = await fetch(`${UGC_API_BASE}/images/${encodeURIComponent(imageId)}/${action}`, {
        method: 'POST',
        credentials: 'include',
        headers: getAuthHeaders(),
    });

    if (!response.ok) {
        throw await readUGCError(response);
    }

    const payload = await response.json() as UGCImageActionResponse;

    if (payload.ok !== true) {
        throw new UGCClientError('Image action response is invalid.', 'imageActionInvalidResponse');
    }

    const patch: UGCImageActionPatch = { id: imageId };
    if (Number.isFinite(payload.upvoteCount)) {
        patch.upvoteCount = Math.max(0, payload.upvoteCount as number);
        patch.upvoted = action === 'upvote';
    }
    if (Number.isFinite(payload.flagCount)) {
        patch.flagged = action === 'flag';
    }
    if (payload.status) {
        patch.status = payload.status;
    }
    return patch;
}

async function updateUGCCommentAction(commentId: string, action: string): Promise<UGCCommentActionPatch> {
    const payload = await postJson<UGCCommentActionResponse>(
        `${UGC_API_BASE}/comments/${encodeURIComponent(commentId)}/${action}`,
    );

    if (payload.ok !== true) {
        throw new UGCClientError('Comment action response is invalid.', 'commentActionInvalidResponse');
    }

    const patch: UGCCommentActionPatch = { id: commentId };
    if (Number.isFinite(payload.score)) {
        patch.score = Math.trunc(payload.score as number);
    }
    if (payload.vote === -1 || payload.vote === 0 || payload.vote === 1) {
        patch.viewerVote = payload.vote;
    }
    if (Number.isFinite(payload.flagCount)) {
        patch.flagged = action === 'flag';
    }
    if (payload.status) {
        patch.status = payload.status;
    }
    return patch;
}

function buildPoiHash(point: IMarkerData): string {
    const token = buildPointShareToken(point);
    return token.startsWith('?') ? point.id : token;
}

function isUGCUploadableCategory(value: unknown): value is UGCUploadableCategory {
    return typeof value === 'string' && UGC_UPLOADABLE_CATEGORIES.has(value as UGCUploadableCategory);
}

// Queue scheduling is shared; permissions, normalization and cache policy remain
// local to each resource. In particular, mine does not use public partial-result rules.
async function fetchMarkerBatch(path: string, publicOnly: boolean): Promise<Response> {
    const response = await fetch(`${ugcQueryBase}${path}`, {
        credentials: publicOnly ? 'omit' : 'include',
        ...(publicOnly ? {} : { headers: getAuthHeaders() }),
    });
    if (!response.ok) throw await readUGCError(response);
    return response;
}

async function readMarkerBatch<T>(path: string, publicOnly = false): Promise<MarkerBatchPayload<T>> {
    const response = await fetchMarkerBatch(path, publicOnly);
    return response.json() as Promise<MarkerBatchPayload<T>>;
}

const batchScope = import.meta.env.DEV ? 'test' : 'prod';
const queueImages = createMarkerQueue<UGCImage>({
    read: (ids) => readMarkerBatch(`/images?markerIds=${encodeURIComponent(ids.join(','))}&limit=${MARKER_IMAGE_LIMIT}&scope=${batchScope}`),
    normalize: normalizeUGCImage,
    store: (markerId, images) => imageCache.set(markerId, {
        expiresAt: Date.now() + (images.length ? PRIVATE_IMAGE_CACHE_POSITIVE_TTL_MS : IMAGE_CACHE_EMPTY_TTL_MS), images,
    }),
});
const queuePublicImages = createMarkerQueue<UGCImage>({
    read: (ids) => readMarkerBatch(`/images?markerIds=${encodeURIComponent(ids.join(','))}&limit=${MARKER_IMAGE_LIMIT}&scope=${batchScope}&publicOnly=1`, true),
    normalize: normalizeUGCImage,
    store: (markerId, images) => publicImageCache.set(markerId, {
        expiresAt: Date.now() + (images.length ? PUBLIC_IMAGE_CACHE_POSITIVE_TTL_MS : IMAGE_CACHE_EMPTY_TTL_MS), images,
    }),
});
// Each session gets its own in-flight deduplication. An old queued read must
// neither use a new account's credentials nor populate its comment cache.
let queueComments = createCommentQueue(commentAccountVersion, false);
let queuePublicComments = createCommentQueue(commentAccountVersion, true);

function assertCommentSession(version: number, publicOnly: boolean): void {
    if (useAuthStore.getState().sessionVersion !== version || (publicOnly && !isVerifiedAnonymousSession()))
        throw new UGCClientError('Session changed during comment read.', 'SESSION_CHANGED');
}

function publicCommentTtl(response: Response, partial: boolean | undefined): number {
    const directives = (response.headers?.get('cache-control') ?? '').toLowerCase().split(',').map((value) => value.trim());
    // Serve successful markers from partial or uncacheable responses only to the current caller.
    if (partial || !directives.includes('public')
        || directives.some((value) => value === 'private' || value === 'no-store' || value === 'no-cache')) return 0;
    const seconds = directives.map((value) => /^max-age\s*=\s*"?([0-9]+)"?$/.exec(value)?.[1]).find((value) => value !== undefined);
    return seconds === undefined ? 0 : Number(seconds) * 1000;
}

function createCommentQueue(version: number, publicOnly: boolean) {
    const cache = commentCacheFor(publicOnly);
    return createMarkerQueue<UGCCommentNode>({
        read: async (ids) => {
            assertCommentSession(version, publicOnly);
            const query = `markerIds=${encodeURIComponent(ids.join(','))}&limit=20&replyLimit=10&scope=${batchScope}`;
            const response = await fetchMarkerBatch(`/comments?${query}${publicOnly ? '&publicOnly=1' : ''}`, publicOnly);
            const payload = await response.json() as MarkerBatchPayload<UGCCommentNode>;
            assertCommentSession(version, publicOnly);
            return publicOnly ? { ...payload, cacheTtlMs: publicCommentTtl(response, payload.partial) } : payload;
        },
        normalize: (comment) => comment,
        store: (markerId, comments, responseTtl) => {
            assertCommentSession(version, publicOnly);
            const ttl = Math.min(
                comments.length ? COMMENT_CACHE_POSITIVE_TTL_MS : COMMENT_CACHE_EMPTY_TTL_MS,
                publicOnly ? (responseTtl ?? 0) : Infinity,
            );
            if (ttl > 0) cache.set(markerId, { expiresAt: Date.now() + ttl, comments });
        },
    });
}
const queueSubmissions = createMarkerQueue<UGCSubmissionImage>({
    read: async (ids) => {
        const { items } = await readMarkerBatch<UGCSubmissionImage>(`/images/mine?markerIds=${encodeURIComponent(ids.join(','))}&limit=${MARKER_IMAGE_LIMIT}&scope=${batchScope}`);
        return { items };
    },
    normalize: normalizeUGCSubmissionImage,
    store: (markerId, images) => submissionCache.set(markerId, {
        expiresAt: Date.now() + SUBMISSION_CACHE_TTL_MS, images,
    }),
});

function normalizeUGCImage(image: UGCImage): UGCImage {
    if (!import.meta.env.DEV) {
        return image;
    }

    const filePath = extractObjectPathFromUrl(image.url);
    if (!filePath) {
        return image;
    }

    return {
        ...image,
        url: `${UGC_API_BASE}/public-file/${encodeObjectPath(filePath)}`,
    };
}

function normalizeUGCSubmissionImage(image: UGCSubmissionImage): UGCSubmissionImage {
    if (!import.meta.env.DEV) {
        return image;
    }

    const filePath = image.filePath;
    if (!filePath) {
        return image;
    }

    return {
        ...image,
        filePath,
        url: `${UGC_API_BASE}/${usesPrivateImageFile(image.status) ? 'file' : 'public-file'}/${encodeObjectPath(filePath)}`,
    };
}

function usesPrivateImageFile(status: UGCSubmissionStatus | undefined): boolean {
    return status === 'pending_openai' || status === 'pending_audit' || status === 'stale';
}

function extractObjectPathFromUrl(rawUrl: string): string | null {
    try {
        const url = new URL(rawUrl, window.location.origin);
        const publicFileMarker = '/uploads/v1/public-file/';
        const publicFileIndex = url.pathname.indexOf(publicFileMarker);
        if (publicFileIndex >= 0) {
            return decodeURIComponent(url.pathname.slice(publicFileIndex + publicFileMarker.length));
        }
        return decodeURIComponent(url.pathname.replace(/^\/+/, '')) || null;
    } catch {
        return null;
    }
}

function encodeObjectPath(path: string): string {
    return path.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

async function postJson<T>(url: string, body?: unknown, includeCredentials = true): Promise<T> {
    return requestHttpJson(
        url,
        '',
        {
            method: 'POST',
            credentials: includeCredentials ? 'include' : 'omit',
            headers: getAuthHeaders(),
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        readUGCError,
    );
}

async function uploadCommentScreenshots(
    url: string,
    fields: Record<string, string>,
    { attachments, clientRequestId }: ScreenshotUpload,
): Promise<{ submission?: UGCCommentSubmission }> {
    const owner = useAuthStore.getState();
    const sameOwner = () => {
        const session = useAuthStore.getState();
        return session.sessionOwnerVersion === owner.sessionOwnerVersion && session.sessionUser?.uid === owner.sessionUser?.uid;
    };
    const files: File[] = [];
    const retained: number[] = [];
    const manifest = attachments.map(item => {
        if ('file' in item) return { fileIndex: files.push(item.file) - 1, spoiler: item.spoiler };
        retained.push(item.sourceSizeBytes);
        return { id: item.id, spoiler: item.spoiler };
    });
    validateAttachments(retained, files);
    if (!files.length) {
        return postJson(url, { ...fields, clientRequestId, attachments: manifest });
    }
    // Send originals as in feedback so retained sizes count against the same limit on edits.
    // Recheck identity just before dispatch, after pending session updates.
    await Promise.resolve();
    if (!owner.sessionUser || !sameOwner()) {
        throw new UGCClientError('Session changed during screenshot preparation.', 'SESSION_CHANGED');
    }
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    form.set('expectedPublicUid', owner.sessionUser.uid);
    form.set('clientRequestId', clientRequestId);
    form.set('attachments', JSON.stringify(manifest));
    files.forEach(file => form.append('file', file));
    try {
        return await uploadFormData(url, form);
    } catch (error) {
        if (error instanceof UGCClientError && error.code === 'COMMENT_ACCOUNT_CHANGED' && sameOwner()) {
            // A different tab changed the cookie. Release this owner's private drafts before reading the new session.
            owner.clearSessionUser();
            void import('@/services/auth/sessionLifecycle').then(({ refreshSessionUser }) => refreshSessionUser()).catch(() => undefined);
        }
        throw error;
    }
}

function uploadFormData<T>(
    url: string,
    formData: FormData,
    onProgress?: (progress: number) => void,
    onUploadSent?: () => void,
): Promise<T> {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url);
        xhr.withCredentials = true;

        xhr.upload.onprogress = (event) => {
            if (!event.lengthComputable || !onProgress) return;
            onProgress(Math.min(0.98, Math.max(0, event.loaded / event.total)));
        };

        xhr.upload.onload = () => {
            onUploadSent?.();
        };

        xhr.onload = () => {
            const response = new Response(xhr.responseText, {
                status: xhr.status,
                headers: {
                    'content-type': xhr.getResponseHeader('content-type') || 'application/json',
                },
            });
            if (xhr.status < 200 || xhr.status >= 300) {
                if (xhr.status === 401) requestSessionRevalidation();
                void readUGCError(response).then(reject);
                return;
            }

            try {
                resolve(JSON.parse(xhr.responseText) as T);
            } catch {
                reject(new UGCClientError('Upload response is invalid JSON.', 'uploadInvalidResponse'));
            }
        };

        xhr.onerror = () => reject(new UGCClientError('Upload failed.', 'uploadNetwork'));
        xhr.onabort = () => reject(new UGCClientError('Upload aborted.', 'uploadAborted'));
        xhr.send(formData);
    });
}
