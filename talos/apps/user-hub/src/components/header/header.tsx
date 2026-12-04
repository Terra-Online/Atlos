import { useTheme } from '@main/platform/useTheme';
import { HeadBar, HeadItem } from '@main/component/shared/siteShell/headBar/headBar';
import { useEffect, useState } from 'react';
import Modal from '@main/component/modal/modal';
import { useModuleImport, withModuleRecovery } from '@main/lib/dom/useRetryImport';
import { EntryButton } from '@main/component/button/EntryButton';
import { cleanupTheme, initTheme, toggleTheme } from '@main/platform/theme';
import { useTranslateUI as useTranslateMainUI } from '@main/locale';
import { getFontRegionForLocale } from '@main/locale';
import { preloadFontRegion } from '@main/locale/fontLoader';
import { useTranslateUI, applyLocaleData, preloadLocale, type Bundle } from '@hub/locale';
import Darkmode from '@main/assets/logos/darkmode.svg?react';
import I18n from '@main/assets/logos/i18n.svg?react';
import Refresh from '@main/assets/images/UI/refresh.svg?react';
import styles from './header.module.scss';
const loadLanguage = withModuleRecovery(() => import('@main/component/shared/language/language'));

type Props = {
    busy: boolean;
    onRefresh: () => void;
};

export default function Header({ busy, onRefresh }: Props) {
    const t = useTranslateUI();
    const main = useTranslateMainUI();
    const isDark = useTheme() === 'dark';
    const [languageOpen, setLanguageOpen] = useState(false);
    const { value, failed } = useModuleImport(loadLanguage, languageOpen);
    const Language = value?.default;
    const languagePending = languageOpen && !Language && !failed;

    useEffect(() => {
        initTheme();
        return cleanupTheme;
    }, []);

    useEffect(() => {
        if (!languagePending) return;
        const cancel = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setLanguageOpen(false);
        };
        document.addEventListener('keydown', cancel);
        return () => document.removeEventListener('keydown', cancel);
    }, [languagePending]);

    const themeLabel = main(isDark ? 'headbar.lightmode' : 'headbar.darkmode');

    return (
        <>
            <header className={styles.header}>
                <div className={styles.host}>
                    <HeadBar>
                        <HeadItem
                            icon={Darkmode}
                            tooltip={themeLabel}
                            guideKey='dark-mode'
                            onClick={toggleTheme}
                        />
                        <HeadItem
                            icon={I18n}
                            tooltip={main('headbar.language')}
                            disabled={languagePending}
                            onClick={() => setLanguageOpen(true)}
                        />
                        <HeadItem
                            icon={Refresh}
                            tooltip={t('userHub.refresh')}
                            guideKey='refresh'
                            onClick={onRefresh}
                            disabled={busy}
                        />
                    </HeadBar>
                </div>
            </header>
            {languageOpen && (
                Language ? (
                    <Language
                        open
                        onClose={() => setLanguageOpen(false)}
                        onChange={setLanguageOpen}
                        prepareLocale={preloadLocale}
                        commitLocale={(locale, data) => {
                            applyLocaleData(locale, data as Bundle);
                        }}
                        preloadFonts={(locale) => {
                            const region = getFontRegionForLocale(locale);
                            if (region) preloadFontRegion(region);
                        }}
                    />
                ) : failed ? (
                    <Modal open title={main('headbar.language')} onClose={() => setLanguageOpen(false)}>
                        <EntryButton label={main('common.reloadPage')} onClick={() => window.location.reload()} />
                    </Modal>
                ) : null
            )}
        </>
    );
}
