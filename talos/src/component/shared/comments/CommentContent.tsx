import { Fragment, useState, type MouseEvent, type ReactNode } from 'react';
import classNames from 'classnames';
import PopoverTooltip from '@/component/popover/popover';
import { useTranslateUI } from '@/locale';
import styles from './CommentContent.module.scss';
import { commentEmojiToken } from '@/component/shared/comments/emojiData';
import { parseCommentContent, type CommentInlineNode } from '@/component/shared/comments/commentMarkdown';
import { hasPointNavigation, navigateToMarkerId } from '@/services/map/navigation';
import { readShortPointLink } from '@/services/routing/runtime';

const LinkLabel = ({ host }: { host: string }) => {
    const tUI = useTranslateUI();
    return (tUI('detail.comments.goToHost') || 'Go to {host}').replace('{host}', host);
};

const handleLinkClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const anchor = event.currentTarget;
    if (!hasPointNavigation() || anchor.closest('[inert]')) return;
    const { href, protocol, ownerDocument } = anchor;
    if (protocol !== 'http:' && protocol !== 'https:') return;
    const target = readShortPointLink(new URL(href));
    if (!target) return;
    event.preventDefault();
    void navigateToMarkerId(target.pointId, {
        content: target.content,
        onUnavailable: () => ownerDocument.defaultView?.location.assign(href),
    });
};

type SpoilerProps = {
    children: ReactNode;
    className?: string;
    revealLabel?: string;
    preview?: boolean;
};

export const CommentSpoiler = ({ children, className, revealLabel, preview }: SpoilerProps) => {
    const tUI = useTranslateUI();
    const [revealed, setRevealed] = useState(false);
    const [focused, setFocused] = useState(false);
    const [hovered, setHovered] = useState(false);
    const tooltip = revealed
        ? tUI('detail.comments.spoilerRevealed')
        : revealLabel ?? tUI('detail.comments.spoilerHidden');
    return (
        <PopoverTooltip content={tooltip} placement="top" anchor="first-line" gap={8} visible={focused || hovered}>
            <span
                className={classNames(styles.commentSpoiler, className, {
                    [styles.commentSpoilerWithPreview]: preview,
                })}
                data-revealed={revealed}
                role="button"
                tabIndex={0}
                aria-expanded={revealed}
                aria-label={revealLabel ?? 'Spoiler'}
                onMouseEnter={() => setHovered(true)}
                onMouseLeave={() => setHovered(false)}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onClick={(event) => {
                    if (revealed) return;
                    // The first click reveals the spoiler, including any links inside it.
                    event.preventDefault();
                    event.stopPropagation();
                    setRevealed(true);
                }}
                onKeyDown={(event) => {
                    if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault();
                        event.stopPropagation();
                        setRevealed(true);
                    }
                }}
            >
                <span className={styles.commentSpoilerContent} aria-hidden={!revealed} inert={!revealed}>
                    {children}
                </span>
            </span>
        </PopoverTooltip>
    );
};

const renderNodes = (nodes: CommentInlineNode[]) => nodes.map((node, index) => {
    if (typeof node === 'string') return <Fragment key={`text-${index}`}>{node}</Fragment>;
    if (node.type === 'emoji') {
        return (
            <img
                key={`emoji-${node.id}-${index}`}
                className={styles.commentEmoji}
                src={node.url}
                alt={commentEmojiToken(node.id)}
                title={commentEmojiToken(node.id)}
                draggable={false}
            />
        );
    }
    if (node.type === 'link' || node.type === 'autolink') {
        const label = node.type === 'link' ? renderNodes(node.children) : <LinkLabel host={node.host} />;
        return (
            <PopoverTooltip
                key={`link-${index}`}
                content={node.type === 'autolink' ? node.text : node.href}
                placement="bottom"
                anchor="first-line"
                gap={6}
                wrap
            >
                <a
                    className={styles.commentMarkdownLink}
                    href={node.href}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    onClick={handleLinkClick}
                >
                    {label}
                </a>
            </PopoverTooltip>
        );
    }

    const children = renderNodes(node.children);
    const key = `${node.format}-${index}`;
    switch (node.format) {
        case 'bold': return <strong key={key}>{children}</strong>;
        case 'italic': return <em key={key}>{children}</em>;
        case 'boldItalic': return <strong key={key}><em>{children}</em></strong>;
        case 'underline': return <u key={key}>{children}</u>;
        case 'strike': return <s key={key}>{children}</s>;
        case 'spoiler': return <CommentSpoiler key={key}>{children}</CommentSpoiler>;
        case 'code': return <code key={key} className={styles.commentMarkdownCode}>{children}</code>;
    }
});

export const CommentContent = ({ content }: { content: string }) => (
    <Fragment key={content}>{renderNodes(parseCommentContent(content))}</Fragment>
);
