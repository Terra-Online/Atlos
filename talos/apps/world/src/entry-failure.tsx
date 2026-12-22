import { createRoot } from 'react-dom/client';
import '@/styles/global.scss';
import './style.scss';
import { Failure } from './failure';

export function showFailure(target: HTMLElement, reason: string) {
    createRoot(target).render(<Failure reason={reason} retry={() => location.reload()} />);
}
