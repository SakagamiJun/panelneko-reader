import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { PagedReader } from "@/components/paged-reader";
import { ScrollReader } from "@/components/scroll-reader";
import { ReaderTopBar } from "@/components/reader-top-bar";
import {
  type FlatReaderPage,
  type PageMetric,
  type ReaderNavigationRequest,
  clampIndex,
} from "@/components/reader-shared";
import { appAdapter } from "@/lib/api";
import { useHasTrafficLights } from "@/hooks/use-traffic-lights";
import { cn, isEditableTarget } from "@/lib/utils";
import type {
  AppSettings,
  ReaderDirection,
  ReaderFitMode,
  ReaderFilter,
  ReaderManifest,
  ReaderSpreadMode,
} from "@/lib/contracts";

export type ReaderMode = "scroll" | "paged";

interface ReaderControllerProps {
  manifest: ReaderManifest;
  mode: ReaderMode;
  onModeChange?: (mode: ReaderMode) => void;
  settings: AppSettings;
  onUpdateSettings?: (patch: Partial<AppSettings>) => void;
  onExitReader?: () => void;
  onOpenFullSettings?: () => void;
}

export function ReaderController({
  manifest,
  mode,
  onModeChange,
  settings,
  onUpdateSettings,
  onExitReader,
  onOpenFullSettings,
}: ReaderControllerProps) {
  const { t } = useTranslation();
  const lastSavedRef = useRef<{ mangaID: string; page: number } | null>(null);
  const pendingProgressRef = useRef<{ mangaID: string; chapterID: string; page: number } | null>(
    null
  );
  const metricRequestGenerationRef = useRef(0);
  const activeMetricImagesRef = useRef<Set<HTMLImageElement>>(new Set());
  const navigationRequestIDRef = useRef(0);
  const previousModeRef = useRef(mode);
  const requestedMetricIDsRef = useRef<Set<string>>(new Set());
  const chapterNavRef = useRef<{ next: () => void; prev: () => void }>({
    next: () => {},
    prev: () => {},
  });

  const [metrics, setMetrics] = useState<Record<string, PageMetric>>({});
  const [currentIndex, setCurrentIndex] = useState(0);
  const currentIndexRef = useRef(0);
  currentIndexRef.current = currentIndex;

  const [navigationRequest, setNavigationRequest] = useState<ReaderNavigationRequest | null>(null);
  const [restoreReady, setRestoreReady] = useState(false);
  const [rotation, setRotation] = useState<number>(0);
  const hasTrafficLights = useHasTrafficLights();

  // Derive reader preferences directly from settings so SettingsDialog changes take effect immediately
  const direction: ReaderDirection = settings.readerDirection || "rtl";
  const spreadMode: ReaderSpreadMode = settings.readerSpreadMode || "auto";
  const coverSolo = settings.readerCoverSolo !== false;
  const fitMode: ReaderFitMode = settings.readerFitMode || "contain";
  const filter: ReaderFilter = settings.readerFilter || "none";

  // HUD state
  const [hudVisible, setHudVisible] = useState(true);
  const [menuLocked, setMenuLocked] = useState(false);
  const hudTimerRef = useRef<number | null>(null);
  const popoverOpenRef = useRef(false);

  const clearHudTimer = useCallback(() => {
    if (hudTimerRef.current) {
      window.clearTimeout(hudTimerRef.current);
      hudTimerRef.current = null;
    }
  }, []);

  const resetHudTimer = useCallback(() => {
    clearHudTimer();
    if (popoverOpenRef.current) {
      return;
    }
    hudTimerRef.current = window.setTimeout(() => {
      if (!popoverOpenRef.current) {
        setHudVisible(false);
      }
    }, 3500);
  }, [clearHudTimer]);

  const handlePopoverOpenChange = useCallback(
    (open: boolean) => {
      popoverOpenRef.current = open;
      if (open) {
        clearHudTimer();
        setHudVisible(true);
      } else if (!menuLocked) {
        resetHudTimer();
      }
    },
    [clearHudTimer, menuLocked, resetHudTimer]
  );

  useEffect(() => {
    setHudVisible(true);
    resetHudTimer();
    return clearHudTimer;
  }, [clearHudTimer, resetHudTimer]);

  const handleMouseMove = (e: React.MouseEvent) => {
    if (menuLocked) {
      return;
    }
    if (e.clientY < 48 || hudVisible) {
      setHudVisible(true);
      resetHudTimer();
    }
  };

  const handleToggleLock = useCallback(() => {
    setMenuLocked((prev) => {
      const next = !prev;
      if (next) {
        clearHudTimer();
        setHudVisible(false);
      } else {
        setHudVisible(true);
        resetHudTimer();
      }
      return next;
    });
  }, [clearHudTimer, resetHudTimer]);

  const toggleHUD = useCallback(() => {
    if (menuLocked) {
      setMenuLocked(false);
      setHudVisible(true);
      resetHudTimer();
      return;
    }
    setHudVisible((prev) => {
      const next = !prev;
      if (next) {
        resetHudTimer();
      } else {
        clearHudTimer();
      }
      return next;
    });
  }, [clearHudTimer, menuLocked, resetHudTimer]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(document.activeElement)) {
        return;
      }
      const s = settings.shortcuts || {};
      const key = e.key.toLowerCase();
      if (s.nextChapter && key === s.nextChapter.toLowerCase()) {
        e.preventDefault();
        chapterNavRef.current.next();
        return;
      }
      if (s.prevChapter && key === s.prevChapter.toLowerCase()) {
        e.preventDefault();
        chapterNavRef.current.prev();
        return;
      }
      if (s.toggleMenu && key === s.toggleMenu.toLowerCase()) {
        e.preventDefault();
        toggleHUD();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [settings.shortcuts, toggleHUD]);

  const pages = useMemo<FlatReaderPage[]>(() => {
    let globalIndex = 0;
    return (manifest.chapters ?? []).flatMap((chapter) =>
      (chapter.pages ?? []).map((page) => {
        const item: FlatReaderPage = {
          ...page,
          globalIndex,
          globalPage: globalIndex + 1,
        };
        globalIndex += 1;
        return item;
      })
    );
  }, [manifest]);

  const cacheRadius = Math.max(1, settings.readerScrollCachePages || 3);

  const nextNavigationRequest = useCallback(
    (index: number, reason: ReaderNavigationRequest["reason"]) => {
      navigationRequestIDRef.current += 1;
      return {
        id: navigationRequestIDRef.current,
        index: clampIndex(index, pages.length),
        reason,
      } satisfies ReaderNavigationRequest;
    },
    [pages.length]
  );

  const onMetricMeasured = useCallback((pageID: string, width: number, height: number) => {
    if (!width || !height) {
      return;
    }

    setMetrics((current) => {
      const previousMetric = current[pageID];
      if (previousMetric && previousMetric.width === width && previousMetric.height === height) {
        return current;
      }

      return {
        ...current,
        [pageID]: { width, height },
      };
    });
  }, []);

  const abortMetricImages = useCallback(() => {
    for (const img of activeMetricImagesRef.current) {
      img.onload = null;
      img.onerror = null;
      img.src = "";
    }
    activeMetricImagesRef.current.clear();
  }, []);

  const requestMetric = useCallback(
    (page: FlatReaderPage | undefined) => {
      if (!page || requestedMetricIDsRef.current.has(page.id)) {
        return;
      }

      const requestGeneration = metricRequestGenerationRef.current;
      requestedMetricIDsRef.current.add(page.id);

      const image = new Image();
      activeMetricImagesRef.current.add(image);
      const releaseImage = () => {
        activeMetricImagesRef.current.delete(image);
        image.onload = null;
        image.onerror = null;
        image.src = "";
      };

      image.onload = () => {
        const width = image.naturalWidth || 1;
        const height = image.naturalHeight || 1;
        releaseImage();
        if (metricRequestGenerationRef.current !== requestGeneration) {
          return;
        }

        onMetricMeasured(page.id, width, height);
      };
      image.onerror = () => {
        releaseImage();
        if (metricRequestGenerationRef.current !== requestGeneration) {
          return;
        }

        onMetricMeasured(page.id, 1, 1);
      };
      image.src = page.sourceURL;
    },
    [onMetricMeasured]
  );

  const flushPendingProgress = useCallback(() => {
    const pending = pendingProgressRef.current;
    if (!pending) {
      return;
    }
    pendingProgressRef.current = null;
    if (
      lastSavedRef.current &&
      lastSavedRef.current.mangaID === pending.mangaID &&
      lastSavedRef.current.page === pending.page
    ) {
      return;
    }
    lastSavedRef.current = { mangaID: pending.mangaID, page: pending.page };
    void appAdapter
      .updateReaderProgress({
        mangaID: pending.mangaID,
        chapterID: pending.chapterID,
        page: pending.page,
        updatedAt: "",
      })
      .catch((err) => {
        console.warn("Failed to persist reader progress:", err);
      });
  }, []);

  // Flush any pending debounced progress on manga switch or unmount
  useEffect(() => {
    return () => {
      flushPendingProgress();
    };
  }, [manifest.mangaID, flushPendingProgress]);

  // Reset reader state only when opening a different manga (NOT when toggling paged/scroll mode)
  useEffect(() => {
    metricRequestGenerationRef.current += 1;
    requestedMetricIDsRef.current = new Set();
    abortMetricImages();
    lastSavedRef.current = null;
    pendingProgressRef.current = null;

    setMetrics({});
    setCurrentIndex(0);
    setNavigationRequest(null);
    setRestoreReady(false);
    setRotation(0);

    return () => {
      abortMetricImages();
    };
  }, [abortMetricImages, manifest.mangaID]);

  useEffect(() => {
    if (pages.length === 0) {
      setRestoreReady(true);
      return;
    }

    if (!settings.autoRestoreReaderProgress) {
      setRestoreReady(true);
      return;
    }

    let cancelled = false;
    setRestoreReady(false);

    void appAdapter
      .getReaderProgress(manifest.mangaID)
      .then((progress) => {
        if (cancelled) {
          return;
        }

        if (progress.page > 0) {
          const targetIndex = clampIndex(progress.page - 1, pages.length);
          lastSavedRef.current = { mangaID: manifest.mangaID, page: targetIndex + 1 };
          setCurrentIndex(targetIndex);
          setNavigationRequest(nextNavigationRequest(targetIndex, "restore"));
        }

        setRestoreReady(true);
      })
      .catch((err) => {
        console.warn("Failed to restore reader progress:", err);
        if (!cancelled) {
          setRestoreReady(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [manifest.mangaID, nextNavigationRequest, pages.length, settings.autoRestoreReaderProgress]);

  useEffect(() => {
    if (previousModeRef.current === mode) {
      return;
    }

    previousModeRef.current = mode;
    if (pages.length === 0) {
      return;
    }

    setNavigationRequest(nextNavigationRequest(currentIndexRef.current, "sync"));
  }, [mode, nextNavigationRequest, pages.length]);

  useEffect(() => {
    const start = Math.max(0, currentIndex - cacheRadius);
    const end = Math.min(pages.length - 1, currentIndex + cacheRadius);

    for (let index = start; index <= end; index += 1) {
      requestMetric(pages[index]);
    }
  }, [cacheRadius, currentIndex, pages, requestMetric]);

  const activePage = pages[clampIndex(currentIndex, pages.length)];

  useEffect(() => {
    if (!restoreReady || pages.length === 0 || !activePage) {
      return;
    }

    if (
      lastSavedRef.current &&
      lastSavedRef.current.mangaID === manifest.mangaID &&
      lastSavedRef.current.page === activePage.globalPage
    ) {
      pendingProgressRef.current = null;
      return;
    }

    pendingProgressRef.current = {
      mangaID: manifest.mangaID,
      chapterID: activePage.chapterID,
      page: activePage.globalPage,
    };

    const timer = window.setTimeout(() => {
      flushPendingProgress();
    }, 300);

    return () => window.clearTimeout(timer);
  }, [activePage, flushPendingProgress, manifest.mangaID, pages.length, restoreReady]);

  const handleCurrentIndexChange = useCallback(
    (nextIndex: number) => {
      const clampedIndex = clampIndex(nextIndex, pages.length);
      setCurrentIndex((current) => (current === clampedIndex ? current : clampedIndex));
    },
    [pages.length]
  );

  const handleSeekPage = (targetPageNumber: number) => {
    const targetIdx = clampIndex(targetPageNumber - 1, pages.length);
    setCurrentIndex(targetIdx);
    setNavigationRequest(nextNavigationRequest(targetIdx, "jump"));
  };

  const handlePrevChapter = () => {
    if (!activePage) return;
    const chapters = manifest.chapters ?? [];
    const chapterIdx = chapters.findIndex((c) => c.id === activePage.chapterID);
    if (chapterIdx > 0) {
      const prevChapter = chapters[chapterIdx - 1];
      const targetIndex = pages.findIndex((p) => p.chapterID === prevChapter.id);
      if (targetIndex !== -1) {
        setCurrentIndex(targetIndex);
        setNavigationRequest(nextNavigationRequest(targetIndex, "jump"));
      }
    }
  };

  const handleNextChapter = () => {
    if (!activePage) return;
    const chapters = manifest.chapters ?? [];
    const chapterIdx = chapters.findIndex((c) => c.id === activePage.chapterID);
    if (chapterIdx !== -1 && chapterIdx + 1 < chapters.length) {
      const nextChapter = chapters[chapterIdx + 1];
      const targetIndex = pages.findIndex((p) => p.chapterID === nextChapter.id);
      if (targetIndex !== -1) {
        setCurrentIndex(targetIndex);
        setNavigationRequest(nextNavigationRequest(targetIndex, "jump"));
      }
    }
  };

  chapterNavRef.current = { next: handleNextChapter, prev: handlePrevChapter };

  const handleSelectChapter = (chapterID: string) => {
    const targetIndex = pages.findIndex((p) => p.chapterID === chapterID);
    if (targetIndex !== -1) {
      setCurrentIndex(targetIndex);
      setNavigationRequest(nextNavigationRequest(targetIndex, "jump"));
    }
  };

  const handleDirectionChange = (d: ReaderDirection) => {
    onUpdateSettings?.({ readerDirection: d });
  };

  const handleSpreadModeChange = (s: ReaderSpreadMode) => {
    onUpdateSettings?.({ readerSpreadMode: s });
  };

  const handleCoverSoloChange = (solo: boolean) => {
    onUpdateSettings?.({ readerCoverSolo: solo });
  };

  const handleFitModeChange = (f: ReaderFitMode) => {
    onUpdateSettings?.({ readerFitMode: f });
  };

  const handleFilterChange = (fl: ReaderFilter) => {
    onUpdateSettings?.({ readerFilter: fl });
  };

  const handleRotate = () => {
    setRotation((r) => (r + 90) % 360);
  };

  if (pages.length === 0) {
    return (
      <div className="flex h-full items-center justify-center border-l border-border/40 bg-card/14 text-sm text-muted-foreground">
        {t("reader.noPages")}
      </div>
    );
  }

  return (
    <div
      className="relative h-full w-full overflow-hidden select-none"
      onMouseMove={handleMouseMove}
    >
      {mode === "scroll" ? (
        <ScrollReader
          cacheRadius={cacheRadius}
          currentIndex={currentIndex}
          filter={filter}
          metrics={metrics}
          navigationRequest={navigationRequest}
          onCurrentIndexChange={handleCurrentIndexChange}
          onMetricMeasured={onMetricMeasured}
          onToggleHUD={toggleHUD}
          pages={pages}
          requestMetric={requestMetric}
          rotation={rotation}
          shortcuts={settings.shortcuts ?? undefined}
        />
      ) : (
        <PagedReader
          cacheRadius={cacheRadius}
          coverSolo={coverSolo}
          currentIndex={currentIndex}
          direction={direction}
          filter={filter}
          fitMode={fitMode}
          metrics={metrics}
          navigationRequest={navigationRequest}
          onCurrentIndexChange={handleCurrentIndexChange}
          onMetricMeasured={onMetricMeasured}
          onToggleHUD={toggleHUD}
          pages={pages}
          requestMetric={requestMetric}
          rotation={rotation}
          shortcuts={settings.shortcuts ?? undefined}
          spreadMode={spreadMode}
          sideClickMode={settings.readerSideClickMode || "right_next"}
          clickCenterZoom={settings.readerClickCenterZoom === true}
          doubleClickZoom={settings.readerDoubleClickZoom === true}
        />
      )}

      {/* Invisible top hover zone to easily reveal top bar with mouse */}
      {!menuLocked && (
        <div
          className={cn(
            "absolute top-0 right-0 h-4 z-20 pointer-events-auto",
            hasTrafficLights ? "left-20" : "left-0"
          )}
          onMouseEnter={() => {
            setHudVisible(true);
            resetHudTimer();
          }}
        />
      )}

      {/* Unified Top Navigation and Reader Controls Bar */}
      <ReaderTopBar
        activePage={activePage}
        coverSolo={coverSolo}
        currentIndex={currentIndex}
        direction={direction}
        filter={filter}
        fitMode={fitMode}
        manifest={manifest}
        menuLocked={menuLocked}
        mode={mode}
        onCoverSoloChange={handleCoverSoloChange}
        onDirectionChange={handleDirectionChange}
        onExitReader={onExitReader ?? (() => {})}
        onFilterChange={handleFilterChange}
        onFitModeChange={handleFitModeChange}
        onModeChange={onModeChange ?? (() => {})}
        onNextChapter={handleNextChapter}
        onPopoverOpenChange={handlePopoverOpenChange}
        onPrevChapter={handlePrevChapter}
        onRotate={handleRotate}
        onSeekPage={handleSeekPage}
        onSpreadModeChange={handleSpreadModeChange}
        onSelectChapter={handleSelectChapter}
        onToggleLock={handleToggleLock}
        onOpenFullSettings={onOpenFullSettings}
        rotation={rotation}
        spreadMode={spreadMode}
        totalPages={pages.length}
        visible={hudVisible}
      />
    </div>
  );
}
