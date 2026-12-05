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
    // Match the viewport units used by DOM rectangles when a WebView applies CSS zoom.
    const viewport = document.documentElement.getBoundingClientRect();
    const x =
      viewport.left + event.clientX * (viewport.width / window.innerWidth);
    const y =
      viewport.top + event.clientY * (viewport.height / window.innerHeight);
    if (
      x < bounds.left ||
      x >= bounds.right ||
      y < bounds.top ||
      y >= bounds.bottom
    )
      dismiss();
  }
  return { open, close, onBackdrop };
}
