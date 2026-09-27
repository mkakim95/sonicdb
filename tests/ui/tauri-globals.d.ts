export {};

declare global {
  interface Window {
    /** The Tauri IPC bridge, which each UI spec replaces with its own mock. */
    __TAURI_INTERNALS__: any;
  }
}
