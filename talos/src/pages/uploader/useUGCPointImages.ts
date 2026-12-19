import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuthStore } from '@/store/auth';
import { useMarkerStore } from '@/store/marker';
import type { IMarkerData } from '@/data/marker';
import { UGCClientError } from '@/services/ugc/error';
import { parseTimestamp } from '@/lib/format/time';
import { isProductionReadOnly } from '@/services/http/backendEnvironment';
import {
    getUGCImageById,
    listPublicUGCImages,
    listUGCPointImages,
    resolveUGCUploadTarget,
    type PointImageLists,
    type UGCImage,
    type UGCImageActionPatch,
    type UGCSubmissionImage,
} from '@/services/ugc/client';

const isPendingStatus = (status: UGCSubmissionImage['status'] | UGCImage['status']): boolean => (
    status === 'pending_openai' || status === 'pending_audit'
);

export const isPending = (image: Pick<UGCSubmissionImage, 'status'> | Pick<UGCImage, 'status'>): boolean => (
    isPendingStatus(image.status)
);

export const isPublic = (image: Pick<UGCSubmissionImage, 'status'> | Pick<UGCImage, 'status'>): boolean => (
    image.status === 'active' || image.status === 'flagged'
);

export const getUpvoteCount = (image: UGCImage): number => (
    Number.isFinite(image.upvoteCount) ? Math.max(0, image.upvoteCount as number) : 0
);

const getImageCreatedAtTime = (image: UGCImage): number => {
    return parseTimestamp(image.createdAt)?.getTime() ?? Number.MAX_SAFE_INTEGER;
};

export type PointImagesState = {
    images: UGCImage[];
    myImages: UGCSubmissionImage[];
    setImages: React.Dispatch<React.SetStateAction<UGCImage[]>>;
    setMyImages: React.Dispatch<React.SetStateAction<UGCSubmissionImage[]>>;
    activeImages: UGCImage[];
    active: UGCImage | null;
    selectedImageId: string | null;
    setSelectedImageId: React.Dispatch<React.SetStateAction<string | null>>;
    isOwnActive: boolean;
    isActivePending: boolean;
    pendingOwn: UGCSubmissionImage | null;
    pointImages: UGCImage[];
    pointMyImages: UGCSubmissionImage[];
    loading: boolean;
    show: boolean;
    target: ReturnType<typeof resolveUGCUploadTarget>;
    requestedImage: UGCImage | null;
    setRequestedImage: React.Dispatch<React.SetStateAction<UGCImage | null>>;
    patchImageById: (imageId: string, patch: (image: UGCImage) => UGCImage) => void;
    applyServerImage: (serverImage: UGCImageActionPatch) => void;
    viewerOpen: boolean;
    setViewerOpen: React.Dispatch<React.SetStateAction<boolean>>;
};

const useUGCPointImages = (point: IMarkerData, enabled: boolean): PointImagesState => {
    const user = useAuthStore((state) => state.sessionUser);
    const target = useMemo(() => resolveUGCUploadTarget(point), [point]);
    const [images, setImages] = useState<UGCImage[]>([]);
    const [myImages, setMyImages] = useState<UGCSubmissionImage[]>([]);
    const [requestedImage, setRequestedImage] = useState<UGCImage | null>(null);
    const [missingPublicIds, setMissingPublicIds] = useState<ReadonlySet<string>>(() => new Set());
    const [loading, setLoading] = useState(true);
    const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
    const [viewerOpen, setViewerOpen] = useState(false);
    const loadedDetailRef = useRef<string | null>(null);
    const imageOpenRequest = useMarkerStore((state) => state.imageOpenRequest);
    const clearImageOpenRequest = useMarkerStore((state) => state.clearImageOpenRequest);

    const userId = user?.uid;
    const detailKey = `${point.id}:${userId ?? 'anonymous'}`;
    useEffect(() => {
        loadedDetailRef.current = null;
        setImages([]);
        setMyImages([]);
        setMissingPublicIds(new Set());
        setRequestedImage(null);
        setSelectedImageId(null);
        setViewerOpen(false);
    }, [point.id, userId]);

    useEffect(() => {
        if (!target || !enabled) {
            setLoading(false);
            return;
        }
        if (loadedDetailRef.current === detailKey) {
            setLoading(false);
            return;
        }
        let disposed = false;
        setLoading(true);
        const read: Promise<PointImageLists> = isProductionReadOnly
            ? listPublicUGCImages(point.id).then((images) => ({ images }))
            : listUGCPointImages(point.id, userId);
        void read.then((result) => {
            if (disposed) return;
            setImages(result.images ?? []);
            if (!isProductionReadOnly) setMyImages(result.myImages ?? []);
            if (result.images !== undefined && (isProductionReadOnly || result.myImages !== undefined)) {
                loadedDetailRef.current = detailKey;
            }
        }).catch(() => undefined).finally(() => {
            if (!disposed) setLoading(false);
        });
        return () => { disposed = true; };
    }, [detailKey, point.id, target, userId, enabled]);

    const pointImages = useMemo(() => {
        const merged = new Map(
            images
                .filter((image) => image.markerId === point.id)
                .map((image) => [image.id, image] as const),
        );
        if (requestedImage?.markerId === point.id) {
            merged.set(requestedImage.id, requestedImage);
        }
        return [...merged.values()];
    }, [images, point.id, requestedImage]);
    const pointMyImages = useMemo(
        () => myImages.filter((image) => image.markerId === point.id),
        [myImages, point.id],
    );

    const activeImages = useMemo(() => {
        const merged = new Map<string, UGCImage>();
        for (const image of pointImages) {
            if (image.status !== 'stale' && !missingPublicIds.has(image.id)) merged.set(image.id, image);
        }
        for (const own of pointMyImages) {
            if (isPending(own) || (isPublic(own) && !missingPublicIds.has(own.id))) {
                const current = merged.get(own.id);
                merged.set(own.id, { ...current, ...own, author: current?.author ?? own.author });
            } else {
                // A retained owner record can outlive the public list entry.
                merged.delete(own.id);
            }
        }

        return [...merged.values()].sort((a, b) => {
            const pendingDelta = Number(isPending(b)) - Number(isPending(a));
            if (pendingDelta !== 0) return pendingDelta;
            return getImageCreatedAtTime(b) - getImageCreatedAtTime(a);
        });
    }, [pointImages, pointMyImages, missingPublicIds]);

    const active = useMemo(() => {
        if (activeImages.length === 0) return null;
        return activeImages.find((image) => image.id === selectedImageId) ?? activeImages[0];
    }, [activeImages, selectedImageId]);

    useEffect(() => {
        if (selectedImageId && activeImages.some((image) => image.id === selectedImageId)) return;
        if (selectedImageId) setViewerOpen(false);
        setSelectedImageId(activeImages[0]?.id ?? null);
    }, [activeImages, selectedImageId]);

    const isOwnActive = Boolean(active && user && (
        pointMyImages.some((image) => image.id === active.id)
        || active.author?.publicUid === user.uid
    ));
    const isActivePending = Boolean(active && isPending(active));
    const pendingOwn = useMemo(
        () => pointMyImages.find(isPending) ?? null,
        [pointMyImages],
    );

    useEffect(() => {
        if (!imageOpenRequest || imageOpenRequest.markerId !== point.id) {
            return;
        }
        const { imageId } = imageOpenRequest;
        setRequestedImage(null);
        setViewerOpen(false);
        let cancelled = false;
        // A shared image can only be opened if it is in the public feed.
        const read = isProductionReadOnly
            ? listPublicUGCImages(point.id).then((images) => images.find((image) => image.id === imageId))
            : getUGCImageById(point.id, imageId);
        void read
            .then((image) => {
                if (cancelled) return;
                if (!image) {
                    clearImageOpenRequest();
                    return;
                }
                setMissingPublicIds((current) => {
                    if (!current.has(image.id)) return current;
                    const next = new Set(current);
                    next.delete(image.id);
                    return next;
                });
                setRequestedImage(image);
                setSelectedImageId(image.id);
                setViewerOpen(true);
                clearImageOpenRequest();
            })
            .catch((error: unknown) => {
                if (cancelled) return;
                if (error instanceof UGCClientError && error.status === 404) {
                    setMissingPublicIds((current) => new Set(current).add(imageId));
                }
                clearImageOpenRequest();
            });

        return () => {
            cancelled = true;
        };
    }, [clearImageOpenRequest, imageOpenRequest, point.id]);

    const patchImageById = useCallback((imageId: string, patch: (image: UGCImage) => UGCImage) => {
        setImages((current) => current.map((image) => (image.id === imageId ? patch(image) : image)));
        setMyImages((current) => current.map((image) => (image.id === imageId ? patch(image) as UGCSubmissionImage : image)));
        setRequestedImage((current) => (current?.id === imageId ? patch(current) : current));
    }, []);

    const applyServerImage = useCallback((serverImage: UGCImageActionPatch) => {
        setImages((current) => current.map((image) => (image.id === serverImage.id ? {
            ...image,
            ...serverImage,
        } : image)));
        setMyImages((current) => current.map((image) => (image.id === serverImage.id ? {
            ...image,
            ...serverImage,
            status: (serverImage as UGCSubmissionImage).status ?? image.status,
        } : image)));
        setRequestedImage((current) => (current?.id === serverImage.id
            ? { ...current, ...serverImage }
            : current));
    }, []);


    return {
        images,
        myImages,
        setImages,
        setMyImages,
        activeImages,
        active,
        selectedImageId,
        setSelectedImageId,
        isOwnActive,
        isActivePending,
        pendingOwn,
        pointImages,
        pointMyImages,
        loading,
        show: Boolean(target) || pointImages.length > 0,
        target,
        requestedImage,
        setRequestedImage,
        patchImageById,
        applyServerImage,
        viewerOpen,
        setViewerOpen,
    };
};

export default useUGCPointImages;
