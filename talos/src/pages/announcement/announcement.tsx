import React, { useState, useEffect } from 'react';
import ReactMarkdown from 'react-markdown';
import Feed from '@/component/feed/Feed';
import styles from '@/pages/announcement/announcement.module.scss';
import { useTranslateUI } from '@/locale';
import AnnouncementIcon from '@/assets/logos/announce.svg?react';
import Modal from '@/component/modal/modal';
import { TabView } from '@/component/tabView';
import { ContactSupport } from '@/component/shared/contact/ContactSupport';
import {
    getAnnouncementDebugMode,
    setAnnouncementLastRead,
} from '@/services/announcements/client';

export interface AnnItem {
    id: string;
    title: string;
    description: string;
    content: string;
    date?: string;
}

export interface AnnModalProps {
    open: boolean;
    onClose?: () => void;
    onChange?: (open: boolean) => void;
    onHasUnread?: (hasUnread: boolean) => void;
    announcements?: AnnItem[];
}

const AnnModal: React.FC<AnnModalProps> = ({ open, onClose, onChange, onHasUnread, announcements: passedAnnouncements = [] }) => {
    const t = useTranslateUI();
    const [activeIndex, setActiveIndex] = useState(0);
    const announcements = passedAnnouncements;
    const activeItem = announcements[activeIndex] ?? announcements[0];
    const isForceUnreadDebug = getAnnouncementDebugMode() === 'force-unread';
    const activeKey = activeItem?.id ?? announcements[0]?.id ?? '';
    const markdown = activeItem?.content.trimEnd() ?? '';

    useEffect(() => {
        if (activeIndex >= announcements.length) {
            setActiveIndex(0);
        }
    }, [activeIndex, announcements.length]);

    // Mark as read when opened
    useEffect(() => {
        if (open && announcements.length > 0 && !isForceUnreadDebug) {
            const latestId = announcements[0]?.id;
            const latestDate = announcements[0]?.date;
            setAnnouncementLastRead({ id: latestId, date: latestDate });
            onHasUnread?.(false);
        }
    }, [open, announcements, onHasUnread, isForceUnreadDebug]);

    const handleClose = () => {
        onClose?.();
    };

    return (
        <Modal
            open={open}
            fontScope="background"
            onClose={handleClose}
            onChange={onChange}
            title={t('announcement.title')}
            // The modal stays mounted for its exit animation. Closed
            // announcements are not visible and must not make a language
            // switch wait for their prose packs.
            fontRuns={[{ faces: ['h', 'r'], text: open ? announcements.map((item) => item.title).join('') + (activeItem?.content || '') : '' }]}
            icon={<AnnouncementIcon aria-hidden="true" />}
            iconScale={0.8}
            size='full'
            keepMounted={true}
            scrollFades={false}
            contentClassName={styles.modalContent}
        >
            <div className={styles.body}>
                {announcements.length === 0 ? (
                    <div className={styles.emptyState}>
                        <p>{t('announcement.empty')}</p>
                    </div>
                ) : (
                    <>
                        <TabView
                            items={announcements.map((item) => ({
                                key: item.id,
                                label: item.title,
                                description: item.description,
                            }))}
                            activeKey={activeKey}
                            onChange={(key) => {
                                const nextIndex = announcements.findIndex((item) => item.id === key);
                                if (nextIndex >= 0) setActiveIndex(nextIndex);
                            }}
                        />

                        <Feed resetKey={activeKey} fadeSurfaceColor="var(--modal-bg)" footer={<ContactSupport announcement />}>
                            <article className={styles.content}>
                                <ReactMarkdown allowElement={(node, _index, parent) => {
                                    if (node.tagName !== 'ul' || parent?.type !== 'root' ||
                                        node.position?.end.offset !== markdown.length) return true;
                                    // Older posts end with a hand-written contact directory in every locale.
                                    const list = markdown.slice(node.position.start.offset);
                                    return !(list.includes('](https://discord.gg/BFMAKZSUG7)') &&
                                        list.includes('](mailto:support@opendfieldmap.org)'));
                                }}>{markdown}</ReactMarkdown>
                            </article>
                        </Feed>
                    </>
                )}
            </div>
        </Modal>
    );
};

export default React.memo(AnnModal);
