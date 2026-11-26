import { actions } from "../data/store";

/** Put text on the clipboard. Falls back to a hidden textarea where the async API is unavailable. */
export async function writeClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

/** Copy and say so with a toast. */
export async function copy(text: string, label = "Copied") {
  await writeClipboard(text);
  actions.toast(label);
}
