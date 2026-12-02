import { Matrix4, Vector3 } from 'three';
import { rubyParts } from '@/lib/i18n/ruby.js';
import type { Portal, Region } from '../../model/region';
import type { FramingLayout, Rect } from './regionFraming';
import { defaultCameraDirection } from './regionComposition';
import { portalArrowSize, projectPortalArrow } from '../../components/portal/portalArrow';
import styles from '../../components/portal/portalButton.module.scss';
import headbarStyles from '@/component/shared/siteShell/headBar/headbar.module.scss';

// Only measure HUD with viewport-relative placement. The desktop sidebar and
// the controls it translates overlay the full-screen regional map.
const hudSelector = `[data-layer-fit], .${headbarStyles.glassMaterial}, [data-map-point-detail="floating"]`;

function scope(host: HTMLElement) {
    return host.closest('[data-map-ui-hidden]') ?? host.parentElement ?? host;
}

export function readFramingHud(host: HTMLElement, destination?: Pick<Region, 'points'>) {
    const { clientWidth: width, clientHeight: height } = host;
    const viewport = host.getBoundingClientRect();
    const occluders: Rect[] = [];
    for (const element of scope(host).querySelectorAll<HTMLElement>(hudSelector)) {
        const pointId = element.dataset.layerDestinationDetail;
        // The same card will become visible when the regional scene takes over.
        const destinationDetail = pointId && destination && element.dataset.state === 'open' &&
            Object.prototype.hasOwnProperty.call(destination.points, pointId);
        if (pointId && !destinationDetail) continue;
        if ((destinationDetail ? element.parentElement : element)?.closest('[aria-hidden="true"]')) continue;
        const css = getComputedStyle(element);
        if ((!destinationDetail && css.visibility === 'hidden') || css.display === 'none' || css.opacity === '0') continue;
        const box = element.getBoundingClientRect();
        const padding = 7;
        if (!box.width || !box.height || box.right <= viewport.left || box.left >= viewport.right ||
            box.bottom <= viewport.top || box.top >= viewport.bottom) continue;
        occluders.push({ left: Math.max(0, box.left - viewport.left - padding),
            right: Math.min(width, box.right - viewport.left + padding),
            top: Math.max(0, box.top - viewport.top - padding),
            bottom: Math.min(height, box.bottom - viewport.top + padding) });
    }
    return { width, height, occluders };
}

export function readFramingLayout(host: HTMLElement, region: Region, getText: (portal: Portal) => string, compact: boolean): FramingLayout {
    const hud = readFramingHud(host, region);
    const portals = new Map<string, Rect>();
    if (compact || !region.portals.length) return { ...hud, portals, compact };

    const projected = new Matrix4().lookAt(defaultCameraDirection(region.level), new Vector3(), new Vector3(0, 1, 0)).transpose();
    const probe = host.ownerDocument.createElement('div');
    probe.className = styles.portalTarget;
    probe.style.visibility = 'hidden';
    const label = probe.appendChild(host.ownerDocument.createElement('span'));
    label.className = styles.portalLabel;
    const text = label.appendChild(host.ownerDocument.createElement('span'));
    host.appendChild(probe);
    try {
        const arrowTravel = Number.parseFloat(getComputedStyle(probe).getPropertyValue('--portal-arrow-travel')) || 0;
        for (const portal of region.portals) {
            text.replaceChildren();
            for (const part of rubyParts(getText(portal))) {
                if (part.reading) {
                    const ruby = text.appendChild(host.ownerDocument.createElement('ruby'));
                    ruby.append(part.text);
                    ruby.appendChild(host.ownerDocument.createElement('rt')).textContent = part.reading;
                } else {
                    text.append(part.text);
                }
            }
            const { matrix: [xx, yx, xy], height } = projectPortalArrow(portal.bearing, projected);
            const padding = 4; // Painted corners and the arrow and label shadows.
            const arrowHalfWidth = (Math.abs(xx) * portalArrowSize.width + Math.abs(xy) * portalArrowSize.height) / 2;
            const labelHalfWidth = label.offsetWidth / 2;
            portals.set(portal.id, {
                left: Math.min(-labelHalfWidth, -arrowHalfWidth + Math.min(0, xx) * arrowTravel) - padding,
                right: Math.max(labelHalfWidth, arrowHalfWidth + Math.max(0, xx) * arrowTravel) + padding,
                top: -height / 2 + Math.min(0, yx) * arrowTravel - padding,
                bottom: 16 + label.offsetHeight + (height - portalArrowSize.height) / 2 + Math.max(0, yx) * arrowTravel + padding,
            });
        }
    } finally {
        probe.remove();
    }
    return { ...hud, portals };
}

// Let measured HUD boxes, their transitions, and font changes settle before refitting.
export function watchFramingLayout(host: HTMLElement, refit: () => void) {
    const root = scope(host);
    const win = host.ownerDocument.defaultView ?? window;
    let timer: number | undefined;
    const schedule = () => {
        win.clearTimeout(timer);
        timer = win.setTimeout(refit, 100);
    };
    const resize = new ResizeObserver(schedule);
    const observeBoxes = () => {
        resize.disconnect();
        for (const element of root.querySelectorAll(hudSelector)) resize.observe(element);
        schedule();
    };
    const containsHud = (node: Node) => {
        if (node.nodeType !== 1) return false;
        const element = node as Element;
        return element.matches(hudSelector) || Boolean(element.querySelector(hudSelector));
    };
    const mutate = new MutationObserver((changes) => {
        if (changes.some(({ type, target, attributeName, addedNodes, removedNodes }) => {
            if (type === 'childList') return [...addedNodes, ...removedNodes].some(containsHud);
            if (attributeName === 'data-layer-fit' || attributeName === 'data-map-ui-hidden') return true;
            if (attributeName === 'aria-hidden') return containsHud(target);
            return (target as Element).matches(hudSelector);
        })) observeBoxes();
    });
    mutate.observe(root, { subtree: true, childList: true, attributes: true,
        attributeFilter: ['data-map-ui-hidden', 'data-layer-fit', 'data-state', 'aria-hidden', 'class'] });
    const settled = (event: Event) => {
        if ((event.target as Element | null)?.matches?.(hudSelector)) schedule();
    };
    root.addEventListener('transitionend', settled);
    host.ownerDocument.fonts.addEventListener('loadingdone', schedule);
    observeBoxes();
    return () => {
        win.clearTimeout(timer);
        mutate.disconnect();
        resize.disconnect();
        root.removeEventListener('transitionend', settled);
        host.ownerDocument.fonts.removeEventListener('loadingdone', schedule);
    };
}
