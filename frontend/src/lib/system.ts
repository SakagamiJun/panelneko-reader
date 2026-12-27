import type { AppSettings, Locale, ThemeMode } from "@/lib/contracts";
import { isWailsEnvironment } from "@/lib/runtime";
import { System } from "@wailsio/runtime";

export function resolveLocale(
  settings: Pick<AppSettings, "localeMode" | "locale">,
  candidates?: ReadonlyArray<string>
): Locale {
  if (settings.localeMode === "manual") {
    if (settings.locale === "zh-CN" || settings.locale === "ja" || settings.locale === "en") {
      return settings.locale;
    }
    return "en";
  }

  const locales = candidates && candidates.length > 0 ? candidates : navigator.languages;
  const primary = locales[0]?.toLowerCase() ?? "en";
  if (primary.startsWith("zh")) {
    return "zh-CN";
  }
  if (primary.startsWith("ja")) {
    return "ja";
  }
  return "en";
}

export function resolveTheme(mode: ThemeMode, prefersDark: boolean) {
  if (mode === "light") {
    return "light" as const;
  }
  if (mode === "dark") {
    return "dark" as const;
  }
  return prefersDark ? ("dark" as const) : ("light" as const);
}

export function isMacPlatform(): boolean {
  if (isWailsEnvironment()) {
    return System.IsMac();
  }
  if (typeof navigator === "undefined") {
    return false;
  }
  return (
    /Mac|iPod|iPhone|iPad/.test(navigator.platform || "") ||
    /Macintosh|Mac OS X/.test(navigator.userAgent || "")
  );
}
