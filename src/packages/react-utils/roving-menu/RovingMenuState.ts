// SPDX-FileCopyrightText: 2023-2025 Open Pioneer project (https://github.com/open-pioneer)
// SPDX-License-Identifier: Apache-2.0

import { Reactive, reactive } from "@conterra/reactivity-core";
import { createLogger } from "@open-pioneer/core";
import { sourceId } from "open-pioneer:source-info";
import { createContext, KeyboardEvent, FocusEvent, RefObject } from "react";

const LOG = createLogger(sourceId);

// Mostly for debugging parent/child links. Not used for lookups.
export const MENU_ID_ATTR = "data-roving-menu-id";

// Children of the menu have this attribute to signal which menu they belong to.
export const MENU_OWNER_ATTR = "data-roving-menu-parent";

// Children of the menu use this as their unique id (in the context of the menu).
export const MENU_VALUE_ATTR = "data-roving-menu-value";

// Same as above, but for access via node.dataset
export const MENU_VALUE_JS = "rovingMenuValue";

const NOT_DISABLED_SELECTOR = ":not([disabled],[aria-disabled='true'])";

/**
 * Shared context for Menu <--> MenuItem coordination.
 *
 * @internal
 */
export const MenuStateContext = createContext<RovingMenuState | undefined>(undefined);

declare const MENU_STATE_BRAND: unique symbol;

/**
 * The menu state represents the internal state of the menu.
 *
 * The internals are currently hidden.
 *
 * @group Roving menu
 */
export interface RovingMenuState {
    [MENU_STATE_BRAND]: void;
}

/**
 * Checked cast for the internal menu state.
 * @internal
 */
export function getInternalState(menuState: RovingMenuState): InternalMenuState {
    if (!(menuState instanceof InternalMenuState)) {
        throw new Error("Invalid menu state.");
    }
    return menuState as unknown as InternalMenuState;
}

export interface MenuStateOptions {
    menuId: string;
    orientation: "horizontal" | "vertical";
    menuRef: RefObject<HTMLElement | null>;
    wrap: boolean;
    active: boolean;
    isActiveInParent?: () => boolean;
}

/**
 * Internal model class; created by the menu and accessible by the menu items.
 *
 * @internal
 */
export class InternalMenuState {
    #active: Reactive<boolean>;

    // True if the menu is currently active in its parent menu (used for nesting).
    // Note: reactive function
    #isActiveInParent: () => boolean;

    #menuRef: RefObject<HTMLElement | null>;

    // Value of the currently active item
    #current = reactive<string | undefined>();

    // Fallback search of the active item that is waiting for the end of the current commit
    #pendingUnmount: { value: string; hadFocus: boolean; index: number } | undefined;

    readonly menuId: string;
    readonly orientation: "horizontal" | "vertical";
    readonly wrap: boolean;

    constructor(options: MenuStateOptions) {
        this.menuId = options.menuId;
        this.wrap = options.wrap;
        this.orientation = options.orientation;
        this.#active = reactive(options.active);
        this.#menuRef = options.menuRef;
        this.#isActiveInParent = options.isActiveInParent ?? (() => true);
    }

    get active(): boolean {
        return this.#active.value;
    }

    set active(value: boolean) {
        this.#active.value = value;
    }

    get #currentValue(): string | undefined {
        return this.#current.value;
    }

    /**
     * Returns true if the menu item with the given value is currently active.
     *
     * The active menu item can receive the focus via keyboard navigation (tab).
     */
    isActive(value: string): boolean {
        return this.active && this.#isActiveInParent() && this.#currentValue === value;
    }

    /**
     * Called when the menu itself is focused.
     * The focus handler moves focus to the active child.
     *
     * This is used to implement nested menus.
     */
    onFocus(e: FocusEvent) {
        if (e.target !== e.currentTarget) {
            return; // Focus event from child
        }

        const activeValue = this.#currentValue;
        if (activeValue != null) {
            const item = getMenuItem(this.#menuRef, this.menuId, activeValue);
            if (item) {
                LOG.debug("Forwarding menu focus to item", item);
                item.focus();
            } else {
                LOG.debug("Failed to find menu item for active value");
            }
        }
    }

    /**
     * Called when a key is pressed on the menu root element.
     */
    onKeyDown(event: KeyboardEvent): void {
        if (event.defaultPrevented) {
            return; // Keyboard event from child
        }

        const direction = getNavDirection(event, this.orientation);
        if (!direction) {
            return;
        }

        const items = getMenuItems(this.#menuRef, this.menuId);
        const target = getFocusTarget(items, this.#currentValue, direction, this.wrap);
        if (!target) {
            // No candidate in the requested direction.
            return;
        }

        event.preventDefault();
        this.#navigateToItem(target);
        target.focus();
    }

    /**
     * Called by items when they mount.
     *
     * This will activate the first item to ensure that at least one item is focusable.
     */
    onItemMount(value: string): void {
        if (!this.#currentValue) {
            this.#activateItem(value);
        }
    }

    /**
     * Called by items when they unmount.
     * Also used to handle the case when an item becomes disabled while focused.
     *
     * This will move the active value to another item to ensure that one item is focusable.
     *
     * The search is deferred to a microtask because React calls this during the mutation phase,
     * when the DOM of later siblings is not yet up to date.
     */
    onItemUnmount(value: string, hadFocus: boolean): void {
        if (!this.isActive(value)) {
            return;
        }

        if (this.#pendingUnmount) {
            this.#pendingUnmount.hadFocus ||= hadFocus;
            return;
        }
        // The item may be gone when the search runs, its old position keeps the fallback close to it
        const index = findItemIndex(getMenuItems(this.#menuRef, this.menuId, true, false), value);
        this.#pendingUnmount = { value, hadFocus, index };
        queueMicrotask(() => this.#resolvePendingUnmount());
    }

    /**
     * Called by items when they receive focus.
     *
     * This is redundant when using arrow key navigation, but its important if
     * the item receives focus from the outside (e.g. programmatically) to sync it
     * with the menu's state.
     */
    onItemFocus(value: string): void {
        this.#activateItem(value);
    }

    #resolvePendingUnmount(): void {
        const pending = this.#pendingUnmount;
        this.#pendingUnmount = undefined;
        if (!pending || this.#currentValue !== pending.value) {
            return; // Another item was activated in the meantime
        }
        if (getMenuItem(this.#menuRef, this.menuId, pending.value)) {
            return; // Item is enabled again
        }

        this.#navigateToNextFocusableItem(pending.value, pending.hadFocus, pending.index);
    }

    #navigateToNextFocusableItem(disabledValue: string, hadFocus: boolean, oldIndex: number): void {
        const items = getMenuItems(this.#menuRef, this.menuId, true, false);
        const disabledIndex = findItemIndex(items, disabledValue);

        let target;
        if (disabledIndex === -1) {
            if (oldIndex === -1) {
                target = getFocusTarget(items, -1, "home", false);
            } else {
                // Item was removed: its old position separates "forward" from "backward"
                const index = Math.min(oldIndex, items.length);
                target =
                    getFocusTarget(items, index - 1, "forward", false) ??
                    getFocusTarget(items, index, "backward", false);
            }
        } else {
            // Attempt to move focus to something sensible
            target =
                getFocusTarget(items, disabledIndex, "forward", false) ??
                getFocusTarget(items, disabledIndex, "backward", false);
        }

        if (target) {
            this.#navigateToItem(target);
            if (hadFocus) {
                LOG.debug("Restoring focus within menu to", target);
                requestAnimationFrame(() => target.focus());
            }
            return;
        }
        this.#activateItem(undefined);
    }

    #navigateToItem(target: HTMLElement) {
        const value = getItemValue(target);
        if (!value) {
            LOG.warn("Menu item without a value", value);
            return;
        }
        this.#activateItem(value);
    }

    #activateItem(value: string | undefined): void {
        this.#current.value = value;
    }
}

type NavDirection = "backward" | "forward" | "home" | "end";

function getNavDirection(
    event: KeyboardEvent,
    orientation: "horizontal" | "vertical"
): NavDirection | undefined {
    switch (event.key) {
        case "ArrowUp": {
            if (orientation === "vertical") {
                return "backward";
            }
            break;
        }
        case "ArrowDown": {
            if (orientation === "vertical") {
                return "forward";
            }
            break;
        }
        case "ArrowLeft": {
            if (orientation === "horizontal") {
                return "backward";
            }
            break;
        }
        case "ArrowRight": {
            if (orientation === "horizontal") {
                return "forward";
            }
            break;
        }
        case "Home":
            return "home";
        case "End":
            return "end";
    }
}

function getFocusTarget(
    items: HTMLElement[],
    current: string | number | undefined,
    direction: NavDirection,
    wrap: boolean
): HTMLElement | undefined {
    if (items.length === 0) {
        return undefined;
    }

    let currentIndex = -1;
    if (typeof current === "number") {
        currentIndex = current;
    } else if (typeof current === "string") {
        currentIndex = findItemIndex(items, current);
    }

    if (direction === "home" || (currentIndex === -1 && direction !== "end")) {
        const index = items.findIndex((item) => !isDisabled(item));
        const el = items[index];
        return el;
    }
    if (direction === "end") {
        const index = items.findLastIndex((item) => !isDisabled(item));
        const el = items[index];
        return el;
    }

    if (direction === "forward") {
        for (let nextIndex = currentIndex + 1; ;) {
            if (nextIndex >= items.length) {
                if (!wrap) {
                    break;
                }
                nextIndex = 0;
            }
            if (nextIndex === currentIndex) {
                break;
            }

            // oxlint-disable-next-line @typescript-eslint/no-non-null-assertion
            const item = items[nextIndex]!;
            if (!isDisabled(item)) {
                return item;
            }
            nextIndex += 1;
        }
    } else {
        for (let nextIndex = currentIndex - 1; ;) {
            if (nextIndex < 0) {
                if (!wrap) {
                    break;
                }
                nextIndex = items.length - 1;
            }
            if (nextIndex === currentIndex) {
                break;
            }

            // oxlint-disable-next-line @typescript-eslint/no-non-null-assertion
            const item = items[nextIndex]!;
            if (!isDisabled(item)) {
                return item;
            }
            nextIndex -= 1;
        }
    }
    return undefined;
}

function findItemIndex(items: HTMLElement[], value: string) {
    return items.findIndex((item) => getItemValue(item) === value);
}

function getMenuItems(
    menuRef: RefObject<HTMLElement | null>,
    menuId: string,
    unmount = false,
    excludeDisabled = true
): HTMLElement[] {
    const owner = menuRef.current;
    if (!owner) {
        if (unmount) {
            // List may no longer be in the DOM
            return [];
        } else {
            throw new Error(
                "Menu parent not found in DOM. Was the 'ref' prop applied correctly to the container?"
            );
        }
    }

    const escapedId = CSS.escape(menuId);
    let selector = `[${MENU_OWNER_ATTR}=${escapedId}]`;
    if (excludeDisabled) {
        selector += NOT_DISABLED_SELECTOR;
    }
    const children = owner.querySelectorAll(selector);
    return Array.from(children) as HTMLElement[];
}

function getMenuItem(
    menuRef: RefObject<HTMLElement | null>,
    menuId: string,
    value: string
): HTMLElement | undefined {
    const owner = menuRef.current;
    if (!owner) {
        return undefined;
    }

    const escapedMenuId = CSS.escape(menuId);
    const escapedValue = CSS.escape(value);
    const node = owner.querySelector(
        `[${MENU_OWNER_ATTR}=${escapedMenuId}][${MENU_VALUE_ATTR}=${escapedValue}]${NOT_DISABLED_SELECTOR}`
    );
    return (node ?? undefined) as HTMLElement | undefined;
}

function getItemValue(item: HTMLElement | undefined): string | undefined {
    return item?.dataset[MENU_VALUE_JS] ?? undefined;
}

function isDisabled(item: HTMLElement): boolean {
    // oxlint-disable-next-line @typescript-eslint/no-explicit-any
    return !!(item as any).disabled || item.getAttribute("aria-disabled") === "true";
}
