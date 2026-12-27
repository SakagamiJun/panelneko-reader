import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Kbd } from "@/components/ui/kbd";
import { SettingGroup, SettingRow } from "@/components/ui/setting-row";
import type { AppSettings } from "@/lib/contracts";
import { cn } from "@/lib/utils";

const IGNORED_MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Meta",
  "Alt",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Tab",
]);

const SHORTCUT_ACTIONS = [
  { action: "nextPage", labelKey: "settings.shortcutAction_nextPage" },
  { action: "prevPage", labelKey: "settings.shortcutAction_prevPage" },
  { action: "nextChapter", labelKey: "settings.shortcutAction_nextChapter" },
  { action: "prevChapter", labelKey: "settings.shortcutAction_prevChapter" },
  { action: "toggleMode", labelKey: "settings.shortcutAction_toggleMode" },
  { action: "backToLibrary", labelKey: "settings.shortcutAction_backToLibrary" },
  { action: "toggleMenu", labelKey: "settings.shortcutAction_toggleMenu" },
] as const;

export interface ShortcutsTabProps {
  form: AppSettings;
  updateField: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
}

export function ShortcutsTab({ form, updateField }: ShortcutsTabProps) {
  const { t } = useTranslation();
  const [editingAction, setEditingAction] = useState<string | null>(null);
  const [duplicateError, setDuplicateError] = useState<string | null>(null);

  const handleUpdateShortcut = useCallback(
    (action: string, key: string) => {
      const currentShortcuts = form.shortcuts || {};
      const normalized = key.toLowerCase();
      const conflict = SHORTCUT_ACTIONS.find(
        (item) =>
          item.action !== action &&
          (currentShortcuts[item.action] ?? "").toLowerCase() === normalized
      );
      if (conflict) {
        setDuplicateError(
          t("settings.shortcutDuplicate", {
            key,
            action: t(conflict.labelKey),
          })
        );
        return;
      }

      setDuplicateError(null);
      updateField("shortcuts", { ...currentShortcuts, [action]: key });
    },
    [form.shortcuts, t, updateField]
  );

  useEffect(() => {
    if (!editingAction) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (IGNORED_MODIFIER_KEYS.has(e.key)) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.key !== "Escape") {
        handleUpdateShortcut(editingAction, e.key);
      } else {
        setDuplicateError(null);
      }
      setEditingAction(null);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [editingAction, handleUpdateShortcut]);

  return (
    <div className="space-y-5">
      {duplicateError && (
        <div className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
          {duplicateError}
        </div>
      )}

      <SettingGroup
        title={t("settings.shortcuts")}
        description={t("settings.shortcutsDesc")}
      >
        {SHORTCUT_ACTIONS.map(({ action, labelKey }) => {
          const isEditing = editingAction === action;
          const value = form.shortcuts?.[action] ?? "";

          return (
            <SettingRow
              key={action}
              title={t(labelKey)}
              control={
                <button
                  type="button"
                  onClick={() => {
                    setDuplicateError(null);
                    setEditingAction(isEditing ? null : action);
                  }}
                  className={cn(
                    "flex items-center justify-center min-w-[5.5rem] h-7 px-2.5 rounded-lg border text-xs font-mono transition-all cursor-pointer",
                    isEditing
                      ? "border-primary ring-1 ring-primary/40 bg-primary/10 text-primary font-semibold"
                      : "border-border/70 bg-muted/40 hover:bg-muted text-foreground"
                  )}
                >
                  {isEditing ? (
                    <span className="text-[11px] text-primary">{t("settings.pressAnyKey")}</span>
                  ) : value ? (
                    <Kbd size="sm">{value}</Kbd>
                  ) : (
                    <span className="text-muted-foreground text-[11px]">
                      {t("settings.shortcutNotSet")}
                    </span>
                  )}
                </button>
              }
            />
          );
        })}
      </SettingGroup>
    </div>
  );
}
