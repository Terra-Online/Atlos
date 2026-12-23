import React, { useEffect, useState } from 'react';
import { useModuleImport, withModuleRecovery } from '@/lib/dom/useRetryImport';
import ErrorBoundary from '@/component/shared/ErrorBoundary';
import Modal from '@/component/modal/modal';
import { EntryButton } from '@/component/button/EntryButton';
import { useTranslateUI } from '@/locale';
import { useDevice } from '@/platform/device';
import { useAuthStore } from '@/store/auth';
import { syncTrackerConfBinding } from './session';
import {
    ENDFIELD_BINDING_REQUEST_EVENT,
    type EndfieldBindingRequestDetail,
} from '@/store/locator';

const loadBinding = withModuleRecovery(() => import('@/pages/locator/LocationBinding'));

const EndfieldBindingHost: React.FC = () => {
    const { isMobile } = useDevice();
    const t = useTranslateUI();
    const [request, setRequest] = useState<EndfieldBindingRequestDetail>();
    const open = Boolean(request);
    const { value, failed } = useModuleImport(loadBinding, open);
    const LocationBinding = value?.default;

    useEffect(() => {
        const handleRequest = (event: Event) => {
            setRequest((event as CustomEvent<EndfieldBindingRequestDetail>).detail ?? {});
        };

        // An import belongs to the requesting login, even while the binding module is loading.
        const unsubscribe = useAuthStore.subscribe((state, previous) => {
            if (state.sessionOwnerVersion !== previous.sessionOwnerVersion || state.sessionUser?.uid !== previous.sessionUser?.uid) {
                setRequest(undefined);
            }
        });
        window.addEventListener(ENDFIELD_BINDING_REQUEST_EVENT, handleRequest);
        return () => {
            unsubscribe();
            window.removeEventListener(ENDFIELD_BINDING_REQUEST_EVENT, handleRequest);
        };
    }, []);

    useEffect(() => {
        if (!open || LocationBinding || failed) return;
        const cancel = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setRequest(undefined);
        };
        document.addEventListener('keydown', cancel);
        return () => document.removeEventListener('keydown', cancel);
    }, [open, LocationBinding, failed]);

    if (!LocationBinding) return failed ? (
        <Modal open size={isMobile ? 'full' : 'l'} onClose={() => setRequest(undefined)}>
            <EntryButton label={t('common.reloadPage')} onClick={() => window.location.reload()} />
        </Modal>
    ) : null;

    return (
        <ErrorBoundary resetKeys={[open]}>
            <LocationBinding
                open={open}
                modalSize={isMobile ? 'full' : 'l'}
                enableLocatorOnBound={request?.enableLocator ?? false}
                onClose={() => setRequest(undefined)}
                onBound={(binding) => {
                    if (!request) return;
                    if (!request.enableLocator) syncTrackerConfBinding(binding);
                    setRequest(undefined);
                    void request.onBound?.();
                }}
            />
        </ErrorBoundary>
    );
};

export default React.memo(EndfieldBindingHost);
