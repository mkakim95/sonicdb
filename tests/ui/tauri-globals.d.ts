import type { NativeInvoke } from "./nativeMock";

declare global {
  interface Window {
    __TAURI_INTERNALS__: {
      invoke: NativeInvoke;
      transformCallback?: (
        callback: (payload: unknown) => void,
        once?: boolean,
      ) => number;
      metadata?: { currentWindow: { label: string } };
    };
  }
}
