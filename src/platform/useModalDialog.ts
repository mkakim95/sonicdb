import type { Ref } from "vue";

// Save the opener once, including for dialogs that are reopened while loading.
export function useModalDialog(
  dialog: Readonly<Ref<HTMLDialogElement | null>>,
) {
  let opener: HTMLElement | null = null;
  function open() {
    if (!dialog.value || dialog.value.open) return;
    opener =
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    dialog.value.showModal();
  }
  function close() {
    if (!dialog.value || dialog.value.open === false) return;
    dialog.value.close();
    if (opener?.isConnected) opener.focus({ preventScroll: true });
    opener = null;
  }
  function onBackdrop(event: MouseEvent, dismiss: () => void) {
    if (event.target !== dialog.value || !dialog.value) return;
    const bounds = dialog.value.getBoundingClientRect();
    if (
      event.clientX < bounds.left ||
      event.clientX >= bounds.right ||
      event.clientY < bounds.top ||
      event.clientY >= bounds.bottom
    )
      dismiss();
  }
  return { open, close, onBackdrop };
}
