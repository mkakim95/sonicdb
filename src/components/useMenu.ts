import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";

/**
 * What a popup menu owes over a row of buttons, shared by the sidebar's `+`
 * and a folder's own context menu: one open item at a time, a focus ring over
 * the items that are actually drawn, Escape and a click elsewhere closing it,
 * and the focus handed back to whatever the menu was opened from.
 *
 * `returnFocus` names that element, because the two menus are opened from
 * different things — a button, and the tree row that was right-clicked.
 */
export function useMenu(returnFocus: () => HTMLElement | null | undefined) {
  const root = ref<HTMLElement | null>(null);
  const menu = ref<HTMLElement | null>(null);
  const open = ref(false);
  /** The engines, open beside their item rather than under it. */
  const sub = ref(false);

  /**
   * The items focus moves through, in the order they are drawn. A submenu is
   * nested in the menu's own markup, so opening one simply makes the ring
   * longer: there is no second list to keep in step with what is on screen.
   */
  function items(): HTMLElement[] {
    return [
      ...(menu.value?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ??
        []),
    ].filter((item) => !item.matches(':disabled, [aria-disabled="true"]'));
  }

  function move(step: number) {
    const list = items();
    if (!list.length) return;
    const at = list.indexOf(document.activeElement as HTMLElement);
    list[(at + step + list.length) % list.length]?.focus();
  }

  async function openMenu() {
    open.value = true;
    await nextTick();
    items()[0]?.focus();
  }

  /** Closing returns the focus the menu took, unless it went somewhere itself. */
  function closeMenu(restoreFocus = true) {
    open.value = false;
    sub.value = false;
    if (restoreFocus) returnFocus()?.focus();
  }

  /**
   * Opening a submenu is idempotent on purpose: the pointer is over the item
   * before the click lands, and hovering has already opened it, so a toggle
   * here would close the submenu the click was asking for.
   */
  async function openSub() {
    sub.value = true;
    await nextTick();
    menu.value
      ?.querySelector<HTMLElement>(".submenu [role^=menuitem]")
      ?.focus();
  }

  function closeSub(focus?: HTMLElement | null) {
    sub.value = false;
    focus?.focus();
  }

  /** Escape leaves one level at a time rather than the whole menu at once. */
  function onEscape(parentItem?: HTMLElement | null) {
    if (sub.value) closeSub(parentItem);
    else closeMenu();
  }

  /** A click anywhere else is a dismissal, and takes no focus with it. */
  function onPointerDown(event: PointerEvent) {
    if (open.value && !root.value?.contains(event.target as Node))
      closeMenu(false);
  }

  /** Tabbing out of the menu closes it where it stands, focus already gone. */
  function onFocusOut(event: FocusEvent) {
    const next = event.relatedTarget as Node | null;
    if (open.value && next && !root.value?.contains(next)) closeMenu(false);
  }

  onMounted(() => document.addEventListener("pointerdown", onPointerDown));
  onBeforeUnmount(() =>
    document.removeEventListener("pointerdown", onPointerDown),
  );

  return {
    root,
    menu,
    open,
    sub,
    move,
    openMenu,
    closeMenu,
    openSub,
    closeSub,
    onEscape,
    onFocusOut,
  };
}
