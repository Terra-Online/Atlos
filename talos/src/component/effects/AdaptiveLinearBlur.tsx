import { useEffect, useRef, type RefObject } from 'react';
import { LinearBlur } from 'progressive-blur';
import { usePerformanceMode } from '@/store/uiPrefs';
import styles from './AdaptiveLinearBlur.module.scss';

type AdaptiveLinearBlurProps = (
    | { side: 'top' | 'bottom'; surfaceColor?: string }
    | { side: 'left' | 'right'; surfaceColor: string }
) & {
    targetRef: RefObject<HTMLElement | null>;
    visible?: boolean;
    strength: number;
    falloffPercentage?: number;
    className?: string;
}

const isFirefox = (): boolean => {
    if (typeof navigator === 'undefined') return false;
    const userAgent = navigator.userAgent;
    return /Firefox\//i.test(userAgent) && !/Seamonkey\//i.test(userAgent);
};

const AdaptiveLinearBlur = ({
    side,
    targetRef,
    visible = true,
    strength,
    surfaceColor,
    falloffPercentage,
    className,
}: AdaptiveLinearBlurProps) => {
    const performanceMode = usePerformanceMode();
    const mask = performanceMode || isFirefox();
    const horizontal = side === 'left' || side === 'right';
    const fadeRef = useRef<HTMLDivElement>(null);
    const visibleRef = useRef(visible);
    const updateRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        const target = targetRef.current;
        const fade = fadeRef.current;
        if (!mask || surfaceColor !== undefined || !target || !fade) return;
        const property = `--scroll-fade-${side}`;
        let animation: Animation | undefined;
        const stopAnimation = () => {
            const previous = animation;
            animation = undefined;
            if (previous) { previous.onfinish = null; previous.cancel(); }
        };
        let height = -1;
        const updateClass = () =>
            target.classList.toggle(
                styles.maskTarget,
                ['top', 'bottom'].some(
                    (edge) =>
                        parseFloat(
                            getComputedStyle(target).getPropertyValue(
                                `--scroll-fade-${edge}`,
                            ),
                        ) > 0,
                ),
            );
        const update = () => {
            const next = visibleRef.current
                ? (fade.offsetHeight * (falloffPercentage ?? 100)) / 100
                : 0;
            if (height === next) return;
            height = next;
            const current =
                getComputedStyle(target).getPropertyValue(property) || '0px';
            stopAnimation();
            target.style.setProperty(property, `${next}px`);
            if (
                typeof target.animate === 'function' &&
                parseFloat(current) !== next
            ) {
                target.classList.add(styles.maskTarget);
                const nextAnimation = target.animate(
                    [{ [property]: current }, { [property]: `${next}px` }],
                    {
                        duration: 250,
                        easing: 'ease-out',
                    },
                );
                animation = nextAnimation;
                nextAnimation.onfinish = () => {
                    if (animation !== nextAnimation) return;
                    animation = undefined;
                    updateClass();
                };
            } else updateClass();
        };
        updateRef.current = update;
        // Mask the scroll viewport itself so its real background shows through.
        // The transparent marker retains each caller's existing fade dimensions.
        update();
        const observer = new ResizeObserver(update);
        observer.observe(fade);
        return () => {
            observer.disconnect();
            stopAnimation();
            updateRef.current = null;
            target.style.removeProperty(property);
            updateClass();
        };
    }, [mask, surfaceColor, targetRef, side, falloffPercentage]);

    useEffect(() => {
        visibleRef.current = visible;
        updateRef.current?.();
    }, [visible]);

    if (surfaceColor !== undefined) {
        // Constrain the stronger filters to the edge itself. A full-height
        // backdrop can leave a sharp seam over high-contrast images.
        const steps = horizontal ? 4 : 8;
        return (
            <div aria-hidden="true" className={className}>
                {/* A solid surface only needs the tint in performance mode.
                    Masking the viewport would also fade its sticky controls. */}
                {!mask && Array.from({ length: steps }, (_, index) => {
                    const coverage = steps - index;
                    const radius = strength * ((index + 1) / steps) ** 2;
                    const filter = `blur(${radius}px)`;
                    return (
                        <span key={index} className={styles.edgeLayer} style={{
                            [side]: 0,
                            [horizontal ? 'width' : 'height']: `${coverage / steps * 100}%`,
                            ...(horizontal ? { top: 0, bottom: 0, [side === 'left' ? 'right' : 'left']: 'auto' } : {}),
                            backdropFilter: filter,
                            WebkitBackdropFilter: filter,
                            maskImage: `linear-gradient(to ${side}, transparent, black ${100 / coverage}%)`,
                        }} />
                    );
                })}
                <span className={styles.edgeTint} style={{
                    backgroundImage: `linear-gradient(to ${side}, transparent, ${surfaceColor})`,
                }} />
            </div>
        );
    }

    if (!mask) {
        return (
            <LinearBlur
                side={side}
                strength={strength}
                falloffPercentage={falloffPercentage}
                className={className}
            />
        );
    }

    return (
        <div
            ref={fadeRef}
            aria-hidden='true'
            data-side={side}
            className={[styles.performanceFade, className]
                .filter(Boolean)
                .join(' ')}
        />
    );
};

export default AdaptiveLinearBlur;
