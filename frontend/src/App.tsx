import { useEffect, useState, useRef, useMemo, useCallback } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Folder, Loader2 } from "lucide-react";
import { AppHeader } from "@/components/app-header";
import { LibraryGrid, type LibraryScrollSnapshot } from "@/components/library/library-grid";
import { SettingsDialog, type SettingsTab } from "@/components/sections/settings-dialog";
import { OnlineSearchDialog } from "@/components/sections/online-search-dialog";
import { MangaBatchLinkDialog } from "@/components/sections/manga-batch-link-dialog";
import { ReaderController } from "@/components/reader-controller";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { UpdateToast } from "@/components/ui/update-toast";
import { OfflineToast } from "@/components/ui/offline-toast";
import { FloatingCard } from "@/components/ui/floating-card";
import { appAdapter } from "@/lib/api";
import {
  type AppSettings,
  EVENTS,
  type LibraryManga,
  type LibrarySource,
  type MangaOnlineLink,
  type UpdateCheckResult,
} from "@/lib/contracts";
import { i18n } from "@/lib/i18n";
import { emitRuntimeEvent, isWailsEnvironment } from "@/lib/runtime";
import { Events } from "@wailsio/runtime";
import { resolveLocale, resolveTheme } from "@/lib/system";
import { isEditableTarget } from "@/lib/utils";

function computeSourcesSignature(sources?: LibrarySource[]) {
  if (!sources) return "";
  return sources.map((s) => `${s.id}:${s.path}:${s.enabled}:${s.mangaCount || 0}`).join("|");
}

function getCollectionViewKey(collectionPath: string, sourceID?: string | null) {
  return `collection:${sourceID || "default"}::${collectionPath}`;
}

export default function App() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsDefaultTab, setSettingsDefaultTab] = useState<SettingsTab>("general");
  const [selectedCollectionPath, setSelectedCollectionPath] = useState<string | null>(null);
  const [selectedCollectionSourceID, setSelectedCollectionSourceID] = useState<string | null>(null);
  const [selectedLibraryID, setSelectedLibraryID] = useState<string | null>(null);
  const [readerMode, setReaderMode] = useState<"scroll" | "paged">("paged");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedSourceID, setSelectedSourceID] = useState<string>("all");
  const [showOffline, setShowOffline] = useState(false);
  const [offlineMangaAlert, setOfflineMangaAlert] = useState<LibraryManga | null>(null);
  const [collectionToToggle, setCollectionToToggle] = useState<LibraryManga | null>(null);
  const [updateNotification, setUpdateNotification] = useState<UpdateCheckResult | null>(null);
  const [dismissedOfflineSignature, setDismissedOfflineSignature] = useState("");
  const [dropToastMessage, setDropToastMessage] = useState<string | null>(null);
  const [onlineSearchOpen, setOnlineSearchOpen] = useState(false);
  const [onlineSearchSource, setOnlineSearchSource] = useState<"copymanga" | "klz9">("copymanga");
  const [onlineSearchQuery, setOnlineSearchQuery] = useState("");
  const [batchLinkOpen, setBatchLinkOpen] = useState(false);
  const hasCheckedStartupRef = useRef(false);
  const libraryScrollSnapshotsRef = useRef<Map<string, LibraryScrollSnapshot>>(new Map());

  const libraryViewKey = selectedCollectionPath
    ? getCollectionViewKey(selectedCollectionPath, selectedCollectionSourceID)
    : "main";

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => appAdapter.getSettings(),
  });

  const versionQuery = useQuery({
    queryKey: ["appVersion"],
    queryFn: () => appAdapter.getAppVersion(),
  });

  const libraryQuery = useQuery({
    queryKey: ["library"],
    queryFn: () => appAdapter.listLibraryManga(),
  });

  const readerQuery = useQuery({
    queryKey: ["reader", selectedLibraryID],
    enabled: Boolean(selectedLibraryID),
    queryFn: () => appAdapter.getReaderManifest(selectedLibraryID!),
  });

  const onlineLinksQuery = useQuery({
    queryKey: ["mangaOnlineLinks"],
    queryFn: () => appAdapter.getAllMangaOnlineLinks(),
  });

  const handleDroppedPaths = useCallback(
    async (payload: unknown) => {
      const paths = Array.isArray(payload) ? (payload as string[]) : [];
      if (paths.length === 0) return;
      try {
        const res = await appAdapter.addDroppedSources(paths);
        if (res.ignoredFiles > 0 && res.addedCount === 0) {
          setDropToastMessage(t("library.dropFileNotSupported"));
        } else if (res.ignoredFiles > 0 && res.addedCount > 0) {
          setDropToastMessage(
            t("library.dropMixedNotice", {
              added: res.addedCount,
              ignored: res.ignoredFiles,
            })
          );
        } else if (res.addedCount > 0) {
          setDropToastMessage(
            t("library.dropSourceAdded", {
              count: res.addedCount,
            })
          );
        }
        if (res.addedCount > 0) {
          await queryClient.invalidateQueries({ queryKey: ["settings"] });
          await queryClient.invalidateQueries({ queryKey: ["library"] });
        }
      } catch (err) {
        console.error("Failed to add dropped sources:", err);
      }
    },
    [queryClient, t]
  );

  useEffect(() => {
    const offSettings = appAdapter.subscribe(EVENTS.SETTINGS_UPDATED, () => {
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
    });
    const offLibrary = appAdapter.subscribe(EVENTS.LIBRARY_UPDATED, () => {
      void queryClient.invalidateQueries({ queryKey: ["library"] });
      void queryClient.invalidateQueries({ queryKey: ["mangaOnlineLinks"] });
    });

    const offFilesDropped = appAdapter.subscribe(EVENTS.FILES_DROPPED, handleDroppedPaths);

    return () => {
      offSettings();
      offLibrary();
      offFilesDropped();
    };
  }, [handleDroppedPaths, queryClient]);

  const autoCheckUpdates = settingsQuery.data?.autoCheckUpdates;
  useEffect(() => {
    if (autoCheckUpdates === undefined || autoCheckUpdates === false || hasCheckedStartupRef.current) {
      return;
    }

    const timer = window.setTimeout(async () => {
      if (hasCheckedStartupRef.current) return;
      hasCheckedStartupRef.current = true;
      try {
        const result = await appAdapter.checkForUpdates();
        if (result && result.hasUpdate) {
          setUpdateNotification(result);
        }
      } catch (err) {
        console.warn("Startup update check failed:", err);
      }
    }, 1500);

    return () => window.clearTimeout(timer);
  }, [autoCheckUpdates]);

  const themeMode = settingsQuery.data?.themeMode;
  const localeMode = settingsQuery.data?.localeMode;
  const locale = settingsQuery.data?.locale;

  useEffect(() => {
    if (!themeMode || !localeMode || !locale) {
      return;
    }

    const mediaQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;

    const applyTheme = () => {
      const resolvedTheme = resolveTheme(themeMode, mediaQuery?.matches ?? false);
      document.documentElement.setAttribute("data-theme", resolvedTheme);
      emitRuntimeEvent(EVENTS.THEME_RESOLVED, {
        mode: themeMode,
        resolved: resolvedTheme,
      });
    };

    const resolvedLocale = resolveLocale({ localeMode, locale }, navigator.languages);
    void i18n.changeLanguage(resolvedLocale);

    applyTheme();

    let offWailsTheme: (() => void) | undefined;
    if (isWailsEnvironment()) {
      try {
        offWailsTheme = Events.On(Events.Types.Common.ThemeChanged, applyTheme);
      } catch (err) {
        console.warn("Failed to subscribe to Wails theme change events:", err);
      }
    }

    if (mediaQuery && typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", applyTheme);
      return () => {
        mediaQuery.removeEventListener("change", applyTheme);
        if (offWailsTheme) offWailsTheme();
      };
    }

    return () => {
      if (offWailsTheme) offWailsTheme();
    };
  }, [themeMode, localeMode, locale]);

  useEffect(() => {
    if (!selectedLibraryID || !settingsQuery.data || settingsOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(document.activeElement)) {
        return;
      }

      const s = settingsQuery.data.shortcuts || {};
      const key = e.key.toLowerCase();
      if (s.backToLibrary && key === s.backToLibrary.toLowerCase()) {
        e.preventDefault();
        setSelectedLibraryID(null);
      } else if (s.toggleMode && key === s.toggleMode.toLowerCase()) {
        e.preventDefault();
        setReaderMode((m) => (m === "scroll" ? "paged" : "scroll"));
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [selectedLibraryID, settingsQuery.data, settingsOpen]);

  useEffect(() => {
    if (selectedLibraryID || !selectedCollectionPath) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(document.activeElement)) {
        return;
      }

      if (e.key === "Escape" || e.key === "Backspace") {
        e.preventDefault();
        setSelectedCollectionPath(null);
        setSelectedCollectionSourceID(null);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [selectedLibraryID, selectedCollectionPath]);

  const settingsMutation = useMutation({
    mutationFn: (input: AppSettings) => appAdapter.updateSettings(input),
    onMutate: async (input) => {
      const previous = queryClient.getQueryData<AppSettings>(["settings"]);
      queryClient.setQueryData(["settings"], input);
      return { previous };
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(["settings"], updated);
    },
    onError: (err, _input, context) => {
      console.error("Failed to update settings:", err);
      if (context?.previous) {
        queryClient.setQueryData(["settings"], context.previous);
      }
    },
  });

  const togglePinMutation = useMutation({
    mutationFn: (mangaID: string) => appAdapter.togglePin(mangaID),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["library"] });
    },
    onError: (err) => {
      console.error("Failed to toggle pin:", err);
    },
  });

  const toggleCollectionMutation = useMutation({
    mutationFn: (mangaID: string) => appAdapter.toggleCollection(mangaID),
    onSuccess: async (isColl, mangaID) => {
      await queryClient.invalidateQueries({ queryKey: ["library"] });
      setCollectionToToggle(null);
      if (!isColl && currentCollectionRef.current?.id === mangaID) {
        setSelectedCollectionPath(null);
        setSelectedCollectionSourceID(null);
      }
    },
    onError: (err) => {
      console.error("Failed to toggle collection:", err);
    },
  });

  const scanLibraryMutation = useMutation({
    mutationFn: () => appAdapter.scanLibrary(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["library"] });
      await queryClient.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (err) => {
      console.error("Failed to scan library:", err);
    },
  });

  const settings = settingsQuery.data;
  const library = useMemo(() => libraryQuery.data ?? [], [libraryQuery.data]);

  const libraryByIdRef = useRef<Map<string, LibraryManga>>(new Map());
  const libraryById = useMemo(() => {
    const map = new Map<string, LibraryManga>();
    for (const item of library) {
      map.set(item.id, item);
    }
    return map;
  }, [library]);
  libraryByIdRef.current = libraryById;

  const onlineLinksMap = useMemo(() => {
    const map = new Map<string, MangaOnlineLink>();
    for (const link of onlineLinksQuery.data ?? []) {
      map.set(link.mangaId, link);
    }
    return map;
  }, [onlineLinksQuery.data]);
  const onlineLinksMapRef = useRef(onlineLinksMap);
  onlineLinksMapRef.current = onlineLinksMap;

  const handleToggleAutoFollow = useCallback(
    async (mangaID: string) => {
      const link = onlineLinksMapRef.current.get(mangaID);
      if (!link) {
        setBatchLinkOpen(true);
        return;
      }
      try {
        await appAdapter.toggleMangaAutoFollow(mangaID);
        await queryClient.invalidateQueries({ queryKey: ["mangaOnlineLinks"] });
      } catch (err) {
        console.error("Failed to toggle manga auto-follow:", err);
      }
    },
    [queryClient]
  );

  const offlineSources = useMemo(
    () => (settings?.librarySources ?? []).filter((s) => s.enabled && s.status === "offline"),
    [settings?.librarySources]
  );
  const offlineSourcesCount = offlineSources.length;
  const offlineSourcesSignature = useMemo(
    () =>
      offlineSources
        .map((s) => s.id)
        .sort()
        .join(","),
    [offlineSources]
  );
  const showOfflineToast =
    offlineSourcesCount > 0 && dismissedOfflineSignature !== offlineSourcesSignature;

  const selectedLibrary = useMemo(() => {
    return selectedLibraryID ? libraryById.get(selectedLibraryID) ?? null : null;
  }, [libraryById, selectedLibraryID]);

  const parentCollection = useMemo(() => {
    if (!selectedLibrary?.parentPath) return null;
    return (
      library.find(
        (item) =>
          item.isCollection &&
          item.relativePath === selectedLibrary.parentPath &&
          (item.sourceID || "default") === (selectedLibrary.sourceID || "default")
      ) ?? null
    );
  }, [library, selectedLibrary]);

  const currentCollection = useMemo(() => {
    if (!selectedCollectionPath) return null;
    return (
      library.find((item) => {
        if (!item.isCollection || item.relativePath !== selectedCollectionPath) return false;
        const targetSource = selectedCollectionSourceID || "default";
        return (item.sourceID || "default") === targetSource;
      }) ?? null
    );
  }, [library, selectedCollectionPath, selectedCollectionSourceID]);
  const currentCollectionRef = useRef(currentCollection);
  currentCollectionRef.current = currentCollection;

  const displayedItems = useMemo(() => {
    const availableChildrenCountMap = new Map<string, number>();
    if (!showOffline) {
      for (const c of library) {
        if (c.parentPath && c.isAvailable !== false) {
          const key = `${c.sourceID || "default"}::${c.parentPath}`;
          availableChildrenCountMap.set(key, (availableChildrenCountMap.get(key) || 0) + 1);
        }
      }
    }

    return library
      .filter((item) => {
        if (selectedSourceID !== "all") {
          if ((item.sourceID || "default") !== selectedSourceID) {
            return false;
          }
        }
        if (selectedCollectionPath) {
          if (item.parentPath !== selectedCollectionPath) {
            return false;
          }
          const targetSource = selectedCollectionSourceID || "default";
          if ((item.sourceID || "default") !== targetSource) {
            return false;
          }
          if (!showOffline && item.isAvailable === false) {
            return false;
          }
          return true;
        }
        if (item.parentPath) {
          return false;
        }

        if (!showOffline) {
          if (item.isCollection) {
            const key = `${item.sourceID || "default"}::${item.relativePath}`;
            const count = availableChildrenCountMap.get(key) || 0;
            if (count === 0) {
              return false;
            }
          } else if (item.isAvailable === false) {
            return false;
          }
        }

        return true;
      })
      .map((item) => {
        if (!item.isCollection || showOffline) return item;
        const key = `${item.sourceID || "default"}::${item.relativePath}`;
        const count = availableChildrenCountMap.get(key) || 0;
        return { ...item, mangaCount: count };
      })
      .sort((a, b) => {
        if (Boolean(a.isPinned) !== Boolean(b.isPinned)) {
          return a.isPinned ? -1 : 1;
        }
        if (a.isPinned && b.isPinned && a.pinnedAt !== b.pinnedAt) {
          return (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "");
        }
        return 0;
      });
  }, [library, selectedSourceID, selectedCollectionPath, selectedCollectionSourceID, showOffline]);

  const filteredItems = useMemo(() => {
    if (!searchQuery.trim()) return displayedItems;
    const q = searchQuery.toLowerCase().trim();
    return displayedItems.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.relativePath.toLowerCase().includes(q)
    );
  }, [displayedItems, searchQuery]);

  const onlineSearchEnabled = Boolean(
    settings?.downloader?.enableCopyManga || settings?.downloader?.enableRawManga
  );

  const handleOpenOnlineSearchForQuery = useCallback(
    (query: string) => {
      const defaultSource = settings?.downloader?.enableCopyManga
        ? "copymanga"
        : settings?.downloader?.enableRawManga
        ? "klz9"
        : "copymanga";
      setOnlineSearchSource(defaultSource);
      setOnlineSearchQuery(query);
      setOnlineSearchOpen(true);
    },
    [settings?.downloader?.enableCopyManga, settings?.downloader?.enableRawManga]
  );

  const settingsBeforeOpenRef = useRef<{
    thumbnailQuality?: string;
    enableThumbnailCache?: boolean | null;
    sourcesSignature?: string;
  } | null>(null);

  const handleOpenSettings = useCallback(
    (tab: SettingsTab = "general") => {
      const current = queryClient.getQueryData<AppSettings>(["settings"]);
      if (current) {
        settingsBeforeOpenRef.current = {
          thumbnailQuality: current.thumbnailQuality,
          enableThumbnailCache: current.enableThumbnailCache,
          sourcesSignature: computeSourcesSignature(current.librarySources ?? undefined),
        };
      }
      setSettingsDefaultTab(tab);
      setSettingsOpen(true);
    },
    [queryClient]
  );

  const handleCloseSettings = useCallback(
    (finalForm?: AppSettings) => {
      setSettingsOpen(false);
      const prev = settingsBeforeOpenRef.current;
      const current = finalForm ?? queryClient.getQueryData<AppSettings>(["settings"]);
      if (prev && current) {
        const qualityChanged =
          prev.thumbnailQuality !== current.thumbnailQuality ||
          prev.enableThumbnailCache !== current.enableThumbnailCache;
        const sourcesChanged =
          prev.sourcesSignature !== computeSourcesSignature(current.librarySources ?? undefined);
        if (qualityChanged || sourcesChanged) {
          void queryClient.invalidateQueries({ queryKey: ["library"] });
        }
      }
      settingsBeforeOpenRef.current = null;
    },
    [queryClient]
  );

  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        if (settingsOpen) {
          handleCloseSettings();
        } else {
          handleOpenSettings("general");
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && (e.key === "o" || e.key === "O")) {
        e.preventDefault();
        void appAdapter
          .selectDirectory({
            title: t("library.openFileOrFolder"),
          })
          .then((selected) => {
            if (selected) {
              void handleDroppedPaths([selected]);
            }
          })
          .catch((err) => {
            console.error("Failed to select directory:", err);
          });
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [handleCloseSettings, handleDroppedPaths, handleOpenSettings, settingsOpen, t]);

  const handleSelectSourceId = useCallback((sourceId: string) => {
    setSelectedSourceID(sourceId);
    setSelectedCollectionSourceID((prevCollectionSource) => {
      if (prevCollectionSource && sourceId !== "all" && prevCollectionSource !== sourceId) {
        setSelectedCollectionPath(null);
        return null;
      }
      return prevCollectionSource;
    });
  }, []);

  const handleOpenCollection = useCallback((collectionPath: string, sourceID?: string) => {
    const normalizedSourceID = sourceID || "default";
    libraryScrollSnapshotsRef.current.delete(
      getCollectionViewKey(collectionPath, normalizedSourceID)
    );
    setSelectedCollectionPath(collectionPath);
    setSelectedCollectionSourceID(normalizedSourceID);
  }, []);

  const handleOpenManga = useCallback((id: string) => {
    const item = libraryByIdRef.current.get(id);
    if (item && item.isAvailable === false) {
      setOfflineMangaAlert(item);
      return;
    }
    setSelectedLibraryID(id);
  }, []);

  const handleSelectLocalManga = useCallback(
    (id: string) => {
      const item = libraryByIdRef.current.get(id);
      if (!item) {
        setSelectedLibraryID(id);
        return;
      }
      if (item.isAvailable === false) {
        setOfflineMangaAlert(item);
        return;
      }
      if (item.isCollection) {
        handleOpenCollection(item.relativePath, item.sourceID);
        return;
      }
      setSelectedLibraryID(id);
    },
    [handleOpenCollection]
  );

  const handleOpenDirectory = useCallback((id: string) => {
    const item = libraryByIdRef.current.get(id);
    if (item && item.isAvailable === false) {
      setOfflineMangaAlert(item);
      return;
    }
    void appAdapter.openDirectory(id).catch((err) => {
      console.error("Failed to open directory:", err);
    });
  }, []);

  const handleTogglePin = useCallback(
    (id: string) => {
      togglePinMutation.mutate(id);
    },
    [togglePinMutation]
  );

  const handleSaveScrollSnapshot = useCallback(
    (snapshot: LibraryScrollSnapshot) => {
      libraryScrollSnapshotsRef.current.set(libraryViewKey, snapshot);
    },
    [libraryViewKey]
  );

  const handleClearSearch = useCallback(() => {
    setSearchQuery("");
  }, []);

  const handleOpenGeneralSettings = useCallback(() => {
    handleOpenSettings("general");
  }, [handleOpenSettings]);

  const handleRetryLibrary = useCallback(() => {
    void libraryQuery.refetch();
  }, [libraryQuery]);

  const handleExitReader = () => {
    if (parentCollection) {
      setSelectedCollectionPath(parentCollection.relativePath);
      setSelectedCollectionSourceID(parentCollection.sourceID || "default");
    }
    setSelectedLibraryID(null);
  };

  const cycleTheme = () => {
    if (!settings) return;
    const nextTheme =
      settings.themeMode === "system"
        ? "light"
        : settings.themeMode === "light"
        ? "dark"
        : "system";
    settingsMutation.mutate({ ...settings, themeMode: nextTheme });
  };

  const cycleLocale = () => {
    if (!settings) return;
    const sequence: Array<{
      localeMode: AppSettings["localeMode"];
      locale: AppSettings["locale"];
    }> = [
      { localeMode: "system", locale: "en" },
      { localeMode: "manual", locale: "zh-CN" },
      { localeMode: "manual", locale: "en" },
      { localeMode: "manual", locale: "ja" },
    ];
    const currentIndex = sequence.findIndex(
      (item) =>
        item.localeMode === settings.localeMode &&
        (settings.localeMode === "system" || item.locale === settings.locale)
    );
    const next = sequence[(currentIndex + 1 + sequence.length) % sequence.length];
    settingsMutation.mutate({
      ...settings,
      localeMode: next.localeMode,
      locale: next.locale,
    });
  };

  if (settingsQuery.isError) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background px-6 text-foreground">
        <div className="flex max-w-md flex-col items-center gap-4 rounded-2xl border border-border/80 bg-card p-6 text-center shadow-sm">
          <p className="text-sm font-semibold">{t("settings.loadFailed")}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void settingsQuery.refetch()}>
            {t("downloader.retry")}
          </Button>
        </div>
      </main>
    );
  }

  return (
    <main
      className="h-screen overflow-hidden bg-background text-foreground flex flex-col antialiased select-none"
      data-file-drop-target="true"
    >
      {!selectedLibraryID && (
        <AppHeader
          selectedCollectionPath={selectedCollectionPath}
          currentCollection={currentCollection}
          totalCount={displayedItems.length}
          onBackToMain={() => {
            setSelectedCollectionPath(null);
            setSelectedCollectionSourceID(null);
          }}
          onToggleCollection={setCollectionToToggle}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          settings={settings}
          settingsPending={settingsMutation.isPending}
          onCycleTheme={cycleTheme}
          onCycleLocale={cycleLocale}
          settingsOpen={settingsOpen}
          onToggleSettings={() => handleOpenSettings("general")}
          selectedSourceId={selectedSourceID}
          onSelectSourceId={handleSelectSourceId}
          onOpenManageSources={() => handleOpenSettings("sources")}
          offlineSourcesCount={offlineSourcesCount}
          showOffline={showOffline}
          onToggleShowOffline={() => setShowOffline((prev) => !prev)}
          onRescan={() => scanLibraryMutation.mutate()}
          isRescanning={scanLibraryMutation.isPending}
          localMangaItems={library}
          onSelectLocalManga={handleSelectLocalManga}
          onOpenOnlineSearch={(source, query) => {
            setOnlineSearchSource(source);
            setOnlineSearchQuery(query);
            setOnlineSearchOpen(true);
          }}
          onOpenSettingsTab={(tab) => handleOpenSettings(tab)}
        />
      )}

      <div className="relative flex-1 min-h-0 overflow-hidden">
        {selectedLibraryID && readerQuery.isLoading ? (
          <div className="flex h-full flex-col items-center justify-center bg-background text-muted-foreground gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-card border border-border/80 shadow-xs">
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
            </div>
            <span className="text-xs text-muted-foreground">{t("reader.loading")}</span>
          </div>
        ) : selectedLibraryID && readerQuery.isError ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 bg-background text-xs text-danger font-medium">
            <span>{t("reader.loadFailed")}</span>
            <Button type="button" size="xs" variant="outline" onClick={() => void readerQuery.refetch()}>
              {t("downloader.retry")}
            </Button>
          </div>
        ) : selectedLibraryID && readerQuery.data && settings ? (
          <ReaderController
            manifest={readerQuery.data}
            mode={readerMode}
            onModeChange={setReaderMode}
            settings={settings}
            onUpdateSettings={(patch) => {
              if (settings) {
                settingsMutation.mutate({ ...settings, ...patch });
              }
            }}
            onExitReader={handleExitReader}
            onOpenFullSettings={() => handleOpenSettings("reader")}
          />
        ) : selectedLibraryID && readerQuery.data ? (
          <div className="flex h-full items-center justify-center bg-card/20 text-sm text-muted-foreground">
            {t("settings.loading")}
          </div>
        ) : (
          <div className="flex flex-col h-full w-full overflow-hidden">
            <div className="flex-1 min-h-0 overflow-hidden">
              <LibraryGrid
                key={libraryViewKey}
                items={filteredItems}
                totalItemsCount={displayedItems.length}
                searchQuery={searchQuery}
                onClearSearch={handleClearSearch}
                loading={libraryQuery.isLoading}
                emptyLabel={t("library.empty")}
                error={libraryQuery.isError ? t("library.loadFailed") : undefined}
                onRetry={handleRetryLibrary}
                onOpenManga={handleOpenManga}
                onOpenCollection={handleOpenCollection}
                onOpenSettings={handleOpenGeneralSettings}
                onTogglePin={handleTogglePin}
                onToggleCollection={setCollectionToToggle}
                onOpenDirectory={handleOpenDirectory}
                sources={settings?.librarySources ?? undefined}
                onlineLinksMap={onlineLinksMap}
                onToggleAutoFollow={handleToggleAutoFollow}
                onOpenOnlineSearch={handleOpenOnlineSearchForQuery}
                onlineSearchEnabled={onlineSearchEnabled}
                initialScrollSnapshot={libraryScrollSnapshotsRef.current.get(libraryViewKey)}
                onSaveScrollSnapshot={handleSaveScrollSnapshot}
              />
            </div>
          </div>
        )}
      </div>

      {/* Centered Master-Detail Settings Dialog */}
      {settings && (
        <SettingsDialog
          open={settingsOpen}
          onClose={handleCloseSettings}
          settings={settings}
          onSave={async (nextSettings) => {
            await settingsMutation.mutateAsync(nextSettings);
          }}
          version={versionQuery.data?.version}
          commit={versionQuery.data?.commit}
          defaultTab={settingsDefaultTab}
          onOpenBatchLink={() => setBatchLinkOpen(true)}
        />
      )}

      {/* Offline Manga Guidance Dialog */}
      <ConfirmDialog
        open={Boolean(offlineMangaAlert)}
        title={t("library.offlineAlertTitle")}
        description={t("library.offlineAlertDesc")}
        confirmLabel={t("settings.sourcesTab")}
        cancelLabel={t("library.confirm")}
        onConfirm={() => {
          setOfflineMangaAlert(null);
          handleOpenSettings("sources");
        }}
        onCancel={() => setOfflineMangaAlert(null)}
      />

      {/* Collection Toggle Confirmation Dialog */}
      <ConfirmDialog
        open={Boolean(collectionToToggle)}
        title={
          collectionToToggle?.isCollection
            ? t("library.unsetCollectionConfirmTitle", { title: collectionToToggle?.title })
            : t("library.setCollectionConfirmTitle", { title: collectionToToggle?.title })
        }
        description={
          collectionToToggle?.isCollection
            ? t("library.unsetCollectionConfirmDesc")
            : t("library.setCollectionConfirmDesc")
        }
        confirmLabel={
          collectionToToggle?.isCollection
            ? t("library.unsetCollection")
            : t("library.setCollection")
        }
        confirmVariant={collectionToToggle?.isCollection ? "outline" : "primary"}
        loading={toggleCollectionMutation.isPending}
        onCancel={() => setCollectionToToggle(null)}
        onConfirm={() => {
          if (collectionToToggle) {
            toggleCollectionMutation.mutate(collectionToToggle.id);
          }
        }}
      />

      {/* Online Manga Search & Download Dialog */}
      <OnlineSearchDialog
        open={onlineSearchOpen}
        onClose={() => setOnlineSearchOpen(false)}
        initialSource={onlineSearchSource}
        initialQuery={onlineSearchQuery}
        settings={settings}
        onDownloadStarted={() => {
          setSearchQuery("");
          void queryClient.invalidateQueries({ queryKey: ["mangaOnlineLinks"] });
        }}
      />

      {/* Local Manga Batch Linking Dialog */}
      <MangaBatchLinkDialog
        open={batchLinkOpen}
        onClose={() => setBatchLinkOpen(false)}
        mangas={library}
        sources={settings?.librarySources ?? undefined}
        onLinksChanged={() => {
          void queryClient.invalidateQueries({ queryKey: ["mangaOnlineLinks"] });
          void queryClient.invalidateQueries({ queryKey: ["library"] });
        }}
      />

      {/* Unified Bottom-Right Notification Dock */}
      {(updateNotification ||
        dropToastMessage ||
        (showOfflineToast && !selectedCollectionPath && !selectedLibraryID)) && (
        <div className="fixed bottom-5 right-5 z-50 flex flex-col-reverse gap-2.5 pointer-events-none items-end max-w-[calc(100vw-2.5rem)]">
          {/* Update Toast */}
          {updateNotification && (
            <UpdateToast
              update={updateNotification}
              onClose={() => setUpdateNotification(null)}
              onViewUpdate={(url) => {
                void appAdapter.openURL(url).catch((err) => {
                  console.error("Failed to open update URL:", err);
                });
                setUpdateNotification(null);
              }}
            />
          )}

          {/* Drop Source / File Notification Toast */}
          {dropToastMessage && (
            <FloatingCard
              icon={
                <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-primary/10 text-primary shrink-0">
                  <Folder className="h-3.5 w-3.5" />
                </div>
              }
              title={t("library.dropToastTitle")}
              onClose={() => setDropToastMessage(null)}
              durationMs={5000}
              className="w-88 max-w-[calc(100vw-2.5rem)] pointer-events-auto"
            >
              <p className="text-xs text-muted-foreground leading-relaxed">
                {dropToastMessage}
              </p>
            </FloatingCard>
          )}

          {/* Offline Sources Warning Toast */}
          {showOfflineToast && !selectedCollectionPath && !selectedLibraryID && (
            <OfflineToast
              offlineSourcesCount={offlineSourcesCount}
              showOffline={showOffline}
              isRescanning={scanLibraryMutation.isPending}
              onRescan={() => scanLibraryMutation.mutate()}
              onToggleShowOffline={() => setShowOffline((prev) => !prev)}
              onClose={() => setDismissedOfflineSignature(offlineSourcesSignature)}
            />
          )}
        </div>
      )}
    </main>
  );
}
