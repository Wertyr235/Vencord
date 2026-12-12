import definePlugin from "@utils/types";

const STYLE_ID = "dm-wheel-picker-style";
const PRIVATE_CHANNELS_SELECTOR = '[class*="privateChannels"]';
const SCROLLER_SELECTOR = '[class*="scroller"]';
const CHANNEL_ITEM_SELECTOR = '[class*="channel_"]';
const SELECTED_SELECTOR = '[class*="interactiveSelected"], [aria-current="page"], [aria-selected="true"]';

let styleElement: HTMLStyleElement | null = null;
let appObserver: MutationObserver | null = null;
let scrollerObserver: MutationObserver | null = null;
let resizeObserver: ResizeObserver | null = null;
let activeScroller: HTMLElement | null = null;
let knownItems = new Set<HTMLElement>();
let lastSelectedItem: HTMLElement | null = null;
let lastCenteredItem: HTMLElement | null = null;
let updateFrame = 0;
let ensureFrame = 0;

const itemStyleSnapshot = new WeakMap<HTMLElement, Map<string, { value: string; priority: string }>>();
const scrollerStyleSnapshot = new WeakMap<HTMLElement, { value: string; priority: string }>();
const CUSTOM_PROPERTIES = ["--dmw-angle", "--dmw-scale", "--dmw-opacity"];

function injectStyle() {
    document.getElementById(STYLE_ID)?.remove();

    styleElement = document.createElement("style");
    styleElement.id = STYLE_ID;
    styleElement.textContent = `
        .dmw-picker-scroller {
            overflow-y: auto !important;
            scroll-behavior: auto !important;
            scroll-snap-type: y proximity !important;
            scroll-padding-block: 42% !important;
            overscroll-behavior-y: contain !important;
        }

        .dmw-picker-scroller::before,
        .dmw-picker-scroller::after {
            content: "";
            display: block;
            width: 100%;
            height: var(--dmw-edge-space, 0px);
            min-height: var(--dmw-edge-space, 0px);
            pointer-events: none;
        }

        .dmw-picker-item {
            scroll-snap-align: center !important;
            scroll-snap-stop: normal !important;
            transform-origin: center center !important;
            transform: perspective(900px)
                rotateX(var(--dmw-angle, 0deg))
                scale(var(--dmw-scale, 1)) !important;
            opacity: var(--dmw-opacity, 1) !important;
            will-change: transform, opacity;
            transition: background-color .16s ease, opacity .12s linear !important;
        }

        .dmw-picker-center {
            border-radius: 12px !important;
            background: rgba(165, 195, 238, .11) !important;
            box-shadow: inset 0 1px rgba(255,255,255,.10) !important;
        }

        .dmw-picker-center [class*="interactive"] {
            background: rgba(165, 195, 238, .10) !important;
            border-radius: 12px !important;
        }

        @media (prefers-reduced-motion: reduce) {
            .dmw-picker-item {
                transform: none !important;
                transition: none !important;
            }
        }
    `;

    document.head.appendChild(styleElement);
}

function getChannelItems(scroller: HTMLElement): HTMLElement[] {
    const candidates = Array.from(scroller.querySelectorAll<HTMLElement>(CHANNEL_ITEM_SELECTOR));

    // Keep only the outer channel row, not nested elements that happen to
    // contain a similar CSS-module class fragment.
    return candidates.filter(item => {
        const parentChannel = item.parentElement?.closest<HTMLElement>(CHANNEL_ITEM_SELECTOR);
        return !parentChannel || !scroller.contains(parentChannel);
    });
}

function findScroller(): HTMLElement | null {
    const root = document.querySelector<HTMLElement>(PRIVATE_CHANNELS_SELECTOR);
    if (!root) return null;

    const candidates = Array.from(root.querySelectorAll<HTMLElement>(SCROLLER_SELECTOR));
    if (root.matches(SCROLLER_SELECTOR)) candidates.unshift(root);

    let best: HTMLElement | null = null;
    let bestCount = 0;

    for (const candidate of candidates) {
        const count = getChannelItems(candidate).length;
        if (count > bestCount && candidate.clientHeight > 0) {
            best = candidate;
            bestCount = count;
        }
    }

    return best;
}

function saveItemStyles(item: HTMLElement) {
    if (itemStyleSnapshot.has(item)) return;

    const snapshot = new Map<string, { value: string; priority: string }>();
    for (const property of CUSTOM_PROPERTIES) {
        snapshot.set(property, {
            value: item.style.getPropertyValue(property),
            priority: item.style.getPropertyPriority(property)
        });
    }
    itemStyleSnapshot.set(item, snapshot);
}

function restoreItem(item: HTMLElement) {
    item.classList.remove("dmw-picker-item", "dmw-picker-center");
    const snapshot = itemStyleSnapshot.get(item);
    if (snapshot) {
        for (const [property, saved] of snapshot) {
            if (saved.value) item.style.setProperty(property, saved.value, saved.priority);
            else item.style.removeProperty(property);
        }
        itemStyleSnapshot.delete(item);
    }
}

function getItemFromElement(element: Element, scroller: HTMLElement): HTMLElement | null {
    const direct = element.closest<HTMLElement>(CHANNEL_ITEM_SELECTOR);
    if (direct && scroller.contains(direct)) return direct;

    const interactive = element.closest<HTMLElement>('[class*="interactive"]');
    if (!interactive || !scroller.contains(interactive)) return null;

    const outer = interactive.parentElement?.closest<HTMLElement>(CHANNEL_ITEM_SELECTOR);
    return outer && scroller.contains(outer) ? outer : null;
}

function centerItem(item: HTMLElement, behavior: ScrollBehavior = "smooth") {
    const scroller = activeScroller;
    if (!scroller || !scroller.isConnected || !item.isConnected || !scroller.contains(item)) return;

    const scrollerRect = scroller.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    const scrollportCenter = scrollerRect.top + scroller.clientTop + scroller.clientHeight / 2;
    const itemCenter = itemRect.top + itemRect.height / 2;
    const desiredTop = scroller.scrollTop + itemCenter - scrollportCenter;
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);

    scroller.scrollTo({
        top: Math.max(0, Math.min(maxTop, desiredTop)),
        behavior
    });
}

function findSelectedItem(scroller: HTMLElement): HTMLElement | null {
    const selected = scroller.querySelector<HTMLElement>(SELECTED_SELECTOR);
    if (!selected) return null;
    return getItemFromElement(selected, scroller) ?? (selected.matches(CHANNEL_ITEM_SELECTOR) ? selected : null);
}

function updateEdgeSpace(scroller: HTMLElement, items: HTMLElement[]) {
    if (!scrollerStyleSnapshot.has(scroller)) {
        scrollerStyleSnapshot.set(scroller, {
            value: scroller.style.getPropertyValue("--dmw-edge-space"),
            priority: scroller.style.getPropertyPriority("--dmw-edge-space")
        });
    }

    const rowHeight = items[0]?.getBoundingClientRect().height || 44;
    const edgeSpace = Math.max(8, scroller.clientHeight / 2 - rowHeight / 2);
    scroller.style.setProperty("--dmw-edge-space", `${edgeSpace}px`);
}

function scheduleVisualUpdate() {
    if (updateFrame) return;
    updateFrame = requestAnimationFrame(() => {
        updateFrame = 0;
        updateVisuals();
    });
}

function updateVisuals() {
    const scroller = activeScroller;
    if (!scroller || !scroller.isConnected) {
        scheduleEnsureScroller();
        return;
    }

    const items = getChannelItems(scroller);
    const currentItems = new Set(items);

    for (const oldItem of knownItems) {
        if (!currentItems.has(oldItem)) {
            restoreItem(oldItem);
            knownItems.delete(oldItem);
        }
    }

    if (items.length === 0) return;
    updateEdgeSpace(scroller, items);

    const rect = scroller.getBoundingClientRect();
    const centerY = rect.top + scroller.clientTop + scroller.clientHeight / 2;
    const halfHeight = Math.max(1, scroller.clientHeight / 2);

    let nearest: HTMLElement | null = null;
    let nearestDistance = Number.POSITIVE_INFINITY;

    for (const item of items) {
        saveItemStyles(item);
        knownItems.add(item);
        item.classList.add("dmw-picker-item");

        const itemRect = item.getBoundingClientRect();
        const itemCenter = itemRect.top + itemRect.height / 2;
        const distance = (itemCenter - centerY) / halfHeight;
        const clamped = Math.max(-1.25, Math.min(1.25, distance));
        const absolute = Math.min(1, Math.abs(clamped));

        const angle = Math.max(-22, Math.min(22, clamped * -19));
        const scale = 1 - absolute * .075;
        const opacity = 1 - absolute * .24;

        item.style.setProperty("--dmw-angle", `${angle.toFixed(2)}deg`);
        item.style.setProperty("--dmw-scale", scale.toFixed(3));
        item.style.setProperty("--dmw-opacity", opacity.toFixed(3));

        const pixelDistance = Math.abs(itemCenter - centerY);
        if (pixelDistance < nearestDistance) {
            nearestDistance = pixelDistance;
            nearest = item;
        }
    }

    if (nearest !== lastCenteredItem) {
        lastCenteredItem?.classList.remove("dmw-picker-center");
        nearest?.classList.add("dmw-picker-center");
        lastCenteredItem = nearest;
    }

    const selected = findSelectedItem(scroller);
    if (selected && selected !== lastSelectedItem) {
        lastSelectedItem = selected;
        requestAnimationFrame(() => centerItem(selected, "smooth"));
    }
}

function attachScroller(scroller: HTMLElement) {
    if (activeScroller === scroller) return;

    detachScroller();
    activeScroller = scroller;
    activeScroller.classList.add("dmw-picker-scroller");
    activeScroller.addEventListener("scroll", scheduleVisualUpdate, { passive: true });

    scrollerObserver = new MutationObserver(() => scheduleVisualUpdate());
    scrollerObserver.observe(activeScroller, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["class", "aria-current", "aria-selected"]
    });

    resizeObserver = new ResizeObserver(() => scheduleVisualUpdate());
    resizeObserver.observe(activeScroller);

    lastSelectedItem = null;
    lastCenteredItem = null;
    scheduleVisualUpdate();
}

function detachScroller() {
    if (activeScroller) {
        activeScroller.removeEventListener("scroll", scheduleVisualUpdate);
        activeScroller.classList.remove("dmw-picker-scroller");

        const saved = scrollerStyleSnapshot.get(activeScroller);
        if (saved) {
            if (saved.value) activeScroller.style.setProperty("--dmw-edge-space", saved.value, saved.priority);
            else activeScroller.style.removeProperty("--dmw-edge-space");
            scrollerStyleSnapshot.delete(activeScroller);
        }
    }

    scrollerObserver?.disconnect();
    scrollerObserver = null;
    resizeObserver?.disconnect();
    resizeObserver = null;

    for (const item of knownItems) restoreItem(item);
    knownItems.clear();

    activeScroller = null;
    lastSelectedItem = null;
    lastCenteredItem = null;
}

function scheduleEnsureScroller() {
    if (ensureFrame) return;
    ensureFrame = requestAnimationFrame(() => {
        ensureFrame = 0;
        const found = findScroller();
        if (found) attachScroller(found);
        else if (activeScroller && !activeScroller.isConnected) detachScroller();
    });
}

function onDocumentClick(event: MouseEvent) {
    if (!activeScroller || !(event.target instanceof Element)) return;

    const item = getItemFromElement(event.target, activeScroller);
    if (!item) return;

    // Let Discord process the click/select first, then center the clicked DM.
    requestAnimationFrame(() => {
        requestAnimationFrame(() => centerItem(item, "smooth"));
    });
}

export default definePlugin({
    name: "DmWheelPicker",
    description: "Smooth DM wheel scrolling with center-on-click and a subtle 3D picker effect.",
    authors: [{ name: "Custom", id: 1n }],

    start() {
        injectStyle();
        scheduleEnsureScroller();
        window.addEventListener("click", onDocumentClick, true);

        appObserver = new MutationObserver(() => scheduleEnsureScroller());
        const appRoot = document.querySelector("#app-mount") ?? document.body;
        appObserver.observe(appRoot, { childList: true, subtree: true });
    },

    stop() {
        window.removeEventListener("click", onDocumentClick, true);
        appObserver?.disconnect();
        appObserver = null;
        detachScroller();

        if (updateFrame) cancelAnimationFrame(updateFrame);
        if (ensureFrame) cancelAnimationFrame(ensureFrame);
        updateFrame = 0;
        ensureFrame = 0;

        styleElement?.remove();
        styleElement = null;
    }
});
