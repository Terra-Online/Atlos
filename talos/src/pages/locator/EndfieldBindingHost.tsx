import React, { useEffect, useRef, useState } from 'react';
import { useModuleImport, withModuleRecovery } from '@/lib/dom/useRetryImport';
import ErrorBoundary from '@/component/shared/ErrorBoundary';
import Modal from '@/component/modal/modal';
import { EntryButton } from '@/component/button/EntryButton';
import { useTranslateUI } from '@/locale';
import { useDevice } from '@/platform/device';
import { syncTrackerConfBinding } from './session';
import {
    ENDFIELD_BINDING_REQUEST_EVENT,
    type EndfieldBindingRequestDetail,
} from '@/store/locator';

const loadBinding = withModuleRecovery(() => import('@/pages/locator/LocationBinding'));

const EndfieldBindingHost: React.FC = () => {
    const { isMobile } = useDevice();
    const t = useTranslateUI();
    const [open, setOpen] = useState(false);
    const [mounted, setMounted] = useState(false);
    const { value, failed } = useModuleImport(loadBinding, open);
    const LocationBinding = value?.default;
    const requestRef = useRef<EndfieldBindingRequestDetail>({});

    useEffect(() => {
        const handleRequest = (event: Event) => {
            requestRef.current = (event as CustomEvent<EndfieldBindingRequestDetail>).detail ?? {};
            setMounted(true);
            setOpen(true);
        };

        window.addEventListener(ENDFIELD_BINDING_REQUEST_EVENT, handleRequest);
        return () => {
            window.removeEventListener(ENDFIELD_BINDING_REQUEST_EVENT, handleRequest);
        };
    }, []);

    useEffect(() => {
        if (!open || LocationBinding || failed) return;
        const cancel = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('keydown', cancel);
        return () => document.removeEventListener('keydown', cancel);
    }, [open, LocationBinding, failed]);

    if (!mounted) return null;
    if (!LocationBinding) return failed ? (
        <Modal open size={isMobile ? 'full' : 'l'} onChange={setOpen}>
            <EntryButton label={t('common.reloadPage')} onClick={() => window.location.reload()} />
        </Modal>
    ) : null;

    return (
        <ErrorBoundary resetKeys={[open]}>
            <LocationBinding
                open={open}
                modalSize={isMobile ? 'full' : 'l'}
                enableLocatorOnBound={requestRef.current.enableLocator ?? false}
                onClose={() => setOpen(false)}
                onBound={(binding) => {
                    if (!requestRef.current.enableLocator) syncTrackerConfBinding(binding);
                    setOpen(false);
                    void requestRef.current.onBound?.();
                }}
            />
        </ErrorBoundary>
    );
};

export default React.memo(EndfieldBindingHost);
