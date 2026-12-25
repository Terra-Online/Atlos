import { useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { useMarkerStore } from '@/store/marker';
import { getUGCCommentById, type UGCCommentNode } from '@/services/ugc/client';
import { flatList, isVisible } from '@/pages/detail/comment/commentsTree';
import { mergeCommentContext } from '@/pages/detail/comment/commentContext';

type Options = {
    markerId: string;
    active: boolean;
    loading: boolean;
    comments: UGCCommentNode[];
    setComments: Dispatch<SetStateAction<UGCCommentNode[]>>;
    listRef: RefObject<HTMLDivElement | null>;
    revealAncestors?: (ids: string[]) => void;
};

export function useCommentLink({ markerId, active, loading, comments, setComments, listRef, revealAncestors }: Options) {
    const request = useMarkerStore(state => state.commentOpenRequest);
    const [highlightedId, setHighlightedId] = useState<string | null>(null);

    useEffect(() => {
        if (!request) return;
        setHighlightedId(null);
    }, [request]);

    useEffect(() => {
        setHighlightedId(null);
    }, [markerId]);

    useEffect(() => {
        if (!request || request.markerId !== markerId || !active || loading) return;
        let disposed = false;
        let frame = 0;
        const isCurrent = () => !disposed && useMarkerStore.getState().commentOpenRequest === request;
        const finish = () => {
            if (isCurrent()) useMarkerStore.getState().clearCommentOpenRequest();
        };
        const byId = new Map(flatList(comments).map(comment => [comment.id, comment]));
        const target = byId.get(request.commentId);
        if (target) {
            if (target.type === 'comment' && !isVisible(target.status)) {
                finish();
                return;
            }
            const ancestors: string[] = [];
            let parentId = target.parentId;
            while (parentId && byId.has(parentId)) {
                ancestors.push(parentId);
                const parent = byId.get(parentId);
                byId.delete(parentId);
                parentId = parent?.parentId ?? null;
            }
            revealAncestors?.(ancestors);
            frame = window.requestAnimationFrame(() => {
                if (!isCurrent()) return;
                const list = listRef.current;
                const element = Array.from(list?.querySelectorAll<HTMLElement>('[data-comment-id]') ?? [])
                    .find(node => node.dataset.commentId === request.commentId);
                if (!list || !element) return;
                list.scrollTo({
                    top: list.scrollTop + element.getBoundingClientRect().top - list.getBoundingClientRect().top
                        - (list.clientHeight - element.offsetHeight) / 2,
                    behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
                });
                finish();
                setHighlightedId(request.commentId);
            });
        } else {
            void getUGCCommentById(markerId, request.commentId).then(context => {
                if (!isCurrent()) return;
                if (context.targetId !== request.commentId || !context.path.some(comment => comment.id === request.commentId)) {
                    finish();
                    return;
                }
                setComments(current => mergeCommentContext(current, context));
            }).catch(() => {
                // An unavailable link leaves the marker open without moving focus.
                finish();
            });
        }
        return () => { disposed = true; window.cancelAnimationFrame(frame); };
    }, [active, comments, listRef, loading, markerId, request, revealAncestors, setComments]);

    return { highlightedId };
}
