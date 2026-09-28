/**
 * Start the write inside the user gesture, before async text resolves, so
 * WebKit keeps clipboard authorization. Callers retain their own read errors.
 */
export async function writeClipboardText(text: Promise<string>): Promise<void> {
  if (typeof ClipboardItem !== "undefined")
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": text.then(
          (value) => new Blob([value], { type: "text/plain" }),
        ),
      }),
    ]);
  else await navigator.clipboard.writeText(await text);
}
