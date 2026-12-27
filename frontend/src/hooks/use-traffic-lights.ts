import { useSyncExternalStore } from "react";
import { isMacPlatform } from "@/lib/system";
import { isWailsEnvironment } from "@/lib/runtime";
import { Events, Window as WailsWindow } from "@wailsio/runtime";

function checkDomFullscreen(): boolean {
  if (typeof window === "undefined") {
    return false;
  }

  const isDocFs = Boolean(document.fullscreenElement);
  const isMediaFs =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: fullscreen)").matches;

  return Boolean(isDocFs || isMediaFs);
}

let fullscreenSnapshot = checkDomFullscreen();
const listeners = new Set<() => void>();
let cleanupStore: (() => void) | null = null;

function setFullscreenSnapshot(next: boolean) {
  if (fullscreenSnapshot === next) {
    return;
  }
  fullscreenSnapshot = next;
  for (const listener of listeners) {
    listener();
  }
}

function attachFullscreenListeners(): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  let active = true;

  const syncFromDom = () => {
    setFullscreenSnapshot(checkDomFullscreen());
  };

  if (isWailsEnvironment()) {
    WailsWindow.IsFullscreen()
      .then((wailsFs) => {
        if (active && typeof wailsFs === "boolean") {
          setFullscreenSnapshot(wailsFs);
        }
      })
      .catch((err) => {
        console.warn("Failed to query Wails fullscreen state:", err);
      });
  } else {
    syncFromDom();
  }

  document.addEventListener("fullscreenchange", syncFromDom);

  let offFs: (() => void) | undefined;
  let offUnFs: (() => void) | undefined;

  if (isWailsEnvironment()) {
    try {
      offFs = Events.On(Events.Types.Common.WindowFullscreen, () => {
        setFullscreenSnapshot(true);
      });
      offUnFs = Events.On(Events.Types.Common.WindowUnFullscreen, () => {
        setFullscreenSnapshot(false);
      });
    } catch (err) {
      console.warn("Failed to subscribe to Wails fullscreen events:", err);
    }
  }

  return () => {
    active = false;
    document.removeEventListener("fullscreenchange", syncFromDom);
    if (offFs) offFs();
    if (offUnFs) offUnFs();
  };
}

function subscribeFullscreen(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    cleanupStore = attachFullscreenListeners();
  }

  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && cleanupStore) {
      cleanupStore();
      cleanupStore = null;
    }
  };
}

function getFullscreenSnapshot(): boolean {
  return fullscreenSnapshot;
}

export function useFullscreen(): boolean {
  return useSyncExternalStore(subscribeFullscreen, getFullscreenSnapshot, () => false);
}

export function useHasTrafficLights(): boolean {
  const isMac = isMacPlatform();
  const isFullscreen = useFullscreen();
  return isMac && !isFullscreen;
}
