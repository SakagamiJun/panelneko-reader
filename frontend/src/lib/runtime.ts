import { Clipboard, Events, Window as WailsWindow } from "@wailsio/runtime";

interface WailsRuntimeWindow extends Window {
  _wails?: {
    environment?: {
      OS?: string;
    };
  };
}

export function isWailsEnvironment(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  return Boolean((window as WailsRuntimeWindow)._wails?.environment?.OS);
}

export async function toggleWindowFullscreen(): Promise<void> {
  if (isWailsEnvironment()) {
    try {
      await WailsWindow.ToggleFullscreen();
      return;
    } catch (err) {
      console.warn("Wails ToggleFullscreen failed, falling back to DOM fullscreen:", err);
    }
  }

  if (typeof document !== "undefined") {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
    } else {
      await document.exitFullscreen();
    }
  }
}

export function emitRuntimeEvent(eventName: string, payload: unknown): void {
  if (!isWailsEnvironment()) {
    return;
  }
  void Events.Emit(eventName, payload).catch((err) => {
    console.warn(`Failed to emit runtime event "${eventName}":`, err);
  });
}

export async function copyToClipboard(text: string): Promise<void> {
  if (isWailsEnvironment()) {
    try {
      await Clipboard.SetText(text);
      return;
    } catch (err) {
      console.warn("Wails Clipboard.SetText failed, falling back to navigator.clipboard:", err);
    }
  }

  if (typeof navigator !== "undefined" && navigator.clipboard) {
    await navigator.clipboard.writeText(text);
  }
}

export async function readFromClipboard(): Promise<string> {
  if (isWailsEnvironment()) {
    try {
      return (await Clipboard.Text()) ?? "";
    } catch (err) {
      console.warn("Wails Clipboard.Text failed, falling back to navigator.clipboard:", err);
    }
  }

  if (typeof navigator !== "undefined" && navigator.clipboard) {
    return await navigator.clipboard.readText();
  }
  return "";
}
