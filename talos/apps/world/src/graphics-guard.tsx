import { useWorld } from './locale';

export function GraphicsGuard({ start }: { start: () => void }) {
    const { guard } = useWorld();
    return (
        <section className='panel error world-guard' role='alert'>
            <p>{guard.message}</p>
            <button type='button' onClick={start}>
                {guard.start}
            </button>
        </section>
    );
}
