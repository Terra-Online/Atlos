import { useTranslateUI } from '@/locale';

export function GraphicsGuard({ start }: { start: () => void }) {
    const t = useTranslateUI();
    return (
        <section className='panel error world-guard' role='alert'>
            <p>{t('world.guard.message')}</p>
            <button type='button' onClick={start}>
                {t('world.guard.start')}
            </button>
        </section>
    );
}
