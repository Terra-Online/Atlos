import type { FC, SVGProps } from 'react';
import BilibiliLogo from '@/assets/images/UI/media/bilibili.svg?react';
import BlueskyIcon from '@/assets/images/UI/media/bluesky.svg?react';
import DiscordLogo from '@/assets/images/UI/media/discord.svg?react';
import GitHubLogo from '@/assets/images/UI/media/github.svg?react';
import QQIcon from '@/assets/images/UI/media/qqicon.svg?react';
import SklandLogo from '@/assets/images/UI/media/SklandLogo';
import SkportLogo from '@/assets/images/UI/media/skport.svg?react';
import XIcon from '@/assets/images/UI/media/x.svg?react';
import { useTranslateUI } from '@/locale';
import styles from './ContactSupport.module.scss';

interface SocialLink {
    icon: FC<SVGProps<SVGSVGElement>>;
    url: string;
    name: string;
    platform: string;
}

const discord: SocialLink = {
    icon: DiscordLogo,
    url: 'https://discord.gg/BFMAKZSUG7',
    name: 'Discord',
    platform: 'discord',
};

const github: SocialLink = {
    icon: GitHubLogo,
    url: 'https://github.com/Terra-Online/Atlos',
    name: 'GitHub',
    platform: 'github',
};

const notificationLinks: SocialLink[] = [
    discord,
    github,
    {
        icon: SklandLogo,
        url: 'https://www.skland.com/profile?id=2730585909766',
        name: 'Skland',
        platform: 'skland',
    },
    {
        icon: SkportLogo,
        url: 'https://www.skport.com/profile?id=3182563593139&cate=2',
        name: 'Skport',
        platform: 'skport',
    },
];

const announcementLinks: SocialLink[] = [
    discord,
    github,
    {
        icon: BilibiliLogo,
        url: 'https://space.bilibili.com/9667080',
        name: 'Bilibili',
        platform: 'bilibili',
    },
    {
        icon: XIcon,
        url: 'https://x.com/OpenEndfieldMap',
        name: 'X',
        platform: 'x',
    },
    {
        icon: BlueskyIcon,
        url: 'https://bsky.app/profile/opendfieldmap.bsky.social',
        name: 'Bluesky',
        platform: 'bluesky',
    },
    {
        icon: QQIcon,
        url: 'https://qm.qq.com/q/JHOUzDFnus',
        name: 'QQ',
        platform: 'qq',
    },
];

export function ContactSupport({ announcement = false }: { announcement?: boolean }) {
    const t = useTranslateUI();
    const label = t('notification.support');
    const links = announcement ? announcementLinks : notificationLinks;
    return (
        <div className={announcement ? styles.announcement : styles.notification}>
            <div className={styles.supportDivider}>
                <span>{label}</span>
            </div>
            <nav className={styles.socialLinks} aria-label={label}>
                {links.map(({ icon: Icon, url, name, platform }) => (
                    <a
                        key={platform}
                        className={styles.link}
                        href={url}
                        target='_blank'
                        rel='noopener noreferrer'
                        aria-label={`${t('notification.visit')} ${name}`}
                        data-platform={platform}
                    >
                        <Icon aria-hidden='true' />
                    </a>
                ))}
            </nav>
        </div>
    );
}
