import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useCallback,
} from "react";
import { useTranslation } from "react-i18next";
import {
  type FlatReaderPage,
  type PageMetric,
  type ReaderNavigationRequest,
  PAGE_PADDING,
  buildReaderSpreads,
  getFilterCSS,
  isNextSpreadOnLeft,
} from "@/components/reader-shared";
import { Button } from "@/components/ui/button";
import type {
  ReaderDirection,
  ReaderFitMode,
  ReaderFilter,
  ReaderSpreadMode,
  ReaderSideClickMode,
} from "@/lib/contracts";
import { cn, isEditableTarget } from "@/lib/utils";

interface PagedReaderProps {
  currentIndex: number;
  metrics: Record<string, PageMetric>;
  navigationRequest: ReaderNavigationRequest | null;
  onCurrentIndexChange: (index: number) => void;
  onMetricMeasured: (pageID: string, width: number, height: number) => void;
  pages: FlatReaderPage[];
  requestMetric: (page: FlatReaderPage | undefined) => void;
  shortcuts?: Record<string, string | undefined>;
  direction?: ReaderDirection;
  spreadMode?: ReaderSpreadMode;
  coverSolo?: boolean;
  fitMode?: ReaderFitMode;
  filter?: ReaderFilter;
  sideClickMode?: ReaderSideClickMode;
  rotation?: number;
  onToggleHUD?: () => void;
  clickCenterZoom?: boolean;
  doubleClickZoom?: boolean;
  cacheRadius?: number;
}

export function PagedReader({
  currentIndex,
  metrics,
  navigationRequest,
  onCurrentIndexChange,
  onMetricMeasured,
  pages,
  requestMetric,
  shortcuts = {},
  direction = "rtl",
  spreadMode = "auto",
  coverSolo = true,
  fitMode = "contain",
  filter = "none",
  sideClickMode = "right_next",
  rotation = 0,
  onToggleHUD,
  clickCenterZoom = false,
  doubleClickZoom = false,
  cacheRadius = 3,
}: PagedReaderProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const spreadStageRef = useRef<HTMLDivElement | null>(null);
  const handledNavigationIDRef = useRef<number | null>(null);

  const [viewportWidth, setViewportWidth] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(1);
  zoomRef.current = zoom;
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [failedPages, setFailedPages] = useState<Record<string, boolean>>({});
  const [retryVersions, setRetryVersions] = useState<Record<string, number>>({});

  const isDraggingRef = useRef(false);
  const hasDraggedRef = useRef(false);
  const dragStartRef = useRef({ x: 0, y: 0, panX: 0, panY: 0 });
  const clickTimerRef = useRef<number | null>(null);
  const wheelAccumRef = useRef(0);
  const lastWheelEventAtRef = useRef(0);
  const lastWheelFlipAtRef = useRef(0);

  const preloadedURLsRef = useRef<Set<string>>(new Set());
  const activePrefetchRef = useRef<Map<string, HTMLImageElement>>(new Map());

  const pagesSignature = pages.length > 0 ? `${pages[0].id}:${pages.length}` : "empty";

  const clearClickTimer = useCallback(() => {
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearClickTimer, [clearClickTimer]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;

    const syncSize = () => {
      setViewportWidth(element.clientWidth);
      setViewportHeight(element.clientHeight);
    };

    syncSize();
    const observer = new ResizeObserver(syncSize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    handledNavigationIDRef.current = null;
    setFailedPages({});
    setRetryVersions({});
    preloadedURLsRef.current.clear();
    for (const img of activePrefetchRef.current.values()) {
      img.onload = null;
      img.onerror = null;
      img.src = "";
    }
    activePrefetchRef.current.clear();
  }, [pagesSignature]);

  useEffect(() => {
    return () => {
      for (const img of activePrefetchRef.current.values()) {
        img.onload = null;
        img.onerror = null;
        img.src = "";
      }
      activePrefetchRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!navigationRequest || handledNavigationIDRef.current === navigationRequest.id) {
      return;
    }

    handledNavigationIDRef.current = navigationRequest.id;
    containerRef.current?.focus();
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [navigationRequest]);

  const contentWidth = Math.max(320, viewportWidth - PAGE_PADDING * 2);
  const contentHeight = Math.max(320, viewportHeight - PAGE_PADDING * 2);

  const allowDouble = viewportWidth >= 640 && viewportWidth > viewportHeight * 0.95;

  const { spreads, pageToSpreadIndex } = useMemo(() => {
    return buildReaderSpreads(pages, {
      spreadMode,
      coverSolo,
      allowDouble,
      metrics,
    });
  }, [pages, spreadMode, coverSolo, allowDouble, metrics]);

  const currentSpreadIndex = pageToSpreadIndex[currentIndex] ?? 0;
  const currentSpread = spreads[currentSpreadIndex];

  // Request dimensions for active spread pages (deduplicated by ReaderController)
  useEffect(() => {
    if (!currentSpread) return;
    for (const page of currentSpread.pages) {
      requestMetric(page);
    }
  }, [currentSpread, requestMetric]);

  // Bounded offscreen prefetch & predecode decoupled from `spreads`/`metrics` to avoid abort cascades
  useEffect(() => {
    if (pages.length === 0) {
      return;
    }

    const aheadCount = Math.min(Math.max(1, cacheRadius), 3) * 2;
    const behindCount = 2;
    const startIdx = Math.max(0, currentIndex - behindCount);
    const endIdx = Math.min(pages.length - 1, currentIndex + aheadCount);

    const targetPages: FlatReaderPage[] = [];
    const targetURLs = new Set<string>();
    for (let i = startIdx; i <= endIdx; i += 1) {
      if (i === currentIndex) continue;
      const page = pages[i];
      if (!page) continue;
      targetPages.push(page);
      targetURLs.add(page.sourceURL);
    }

    // Abort only in-flight prefetches that moved outside the active window
    for (const [url, img] of activePrefetchRef.current.entries()) {
      if (!targetURLs.has(url)) {
        img.onload = null;
        img.onerror = null;
        img.src = "";
        activePrefetchRef.current.delete(url);
      }
    }

    // Keep preloaded URL set bounded
    if (preloadedURLsRef.current.size > 64) {
      preloadedURLsRef.current.clear();
    }

    for (const page of targetPages) {
      const url = page.sourceURL;
      if (preloadedURLsRef.current.has(url) || activePrefetchRef.current.has(url)) {
        continue;
      }

      const img = new Image();
      activePrefetchRef.current.set(url, img);

      img.onload = () => {
        activePrefetchRef.current.delete(url);
        preloadedURLsRef.current.add(url);
        if (img.naturalWidth && img.naturalHeight) {
          onMetricMeasured(page.id, img.naturalWidth, img.naturalHeight);
        }
      };
      img.onerror = () => {
        activePrefetchRef.current.delete(url);
      };

      img.src = url;
      if (typeof img.decode === "function") {
        void img.decode().catch(() => {
          // Expected when prefetch image is aborted on rapid navigation
        });
      }
    }
  }, [cacheRadius, currentIndex, onMetricMeasured, pages]);

  // Reset zoom and pan on spread change
  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [currentSpreadIndex]);

  useEffect(() => {
    const handleGlobalMouseUp = () => {
      isDraggingRef.current = false;
      setIsDragging(false);
    };
    window.addEventListener("mouseup", handleGlobalMouseUp);
    return () => window.removeEventListener("mouseup", handleGlobalMouseUp);
  }, []);

  const getMaxPan = useCallback(
    (currentZoom: number) => {
      const container = containerRef.current;
      const stage = spreadStageRef.current;
      if (!container || !stage) {
        return { maxPanX: 0, maxPanY: 0, overflows: false };
      }

      const containerW = container.clientWidth;
      const containerH = container.clientHeight;
      const isQuarterTurn = Math.abs(rotation) % 180 === 90;
      const baseStageW = isQuarterTurn ? stage.clientHeight : stage.clientWidth;
      const baseStageH = isQuarterTurn ? stage.clientWidth : stage.clientHeight;
      const stageW = baseStageW * currentZoom;
      const stageH = baseStageH * currentZoom;

      const overflowsX = stageW > containerW + 2;
      const overflowsY = stageH > containerH + 2;

      return {
        maxPanX: overflowsX ? (stageW - containerW) / 2 + 48 : 0,
        maxPanY: overflowsY ? (stageH - containerH) / 2 + 48 : 0,
        overflows: overflowsX || overflowsY,
      };
    },
    [rotation]
  );

  const goToNextSpread = useCallback(() => {
    if (currentSpreadIndex < spreads.length - 1) {
      const nextSpread = spreads[currentSpreadIndex + 1];
      setZoom(1);
      setPan({ x: 0, y: 0 });
      onCurrentIndexChange(nextSpread.startIndex);
    }
  }, [currentSpreadIndex, onCurrentIndexChange, spreads]);

  const goToPrevSpread = useCallback(() => {
    if (currentSpreadIndex > 0) {
      const prevSpread = spreads[currentSpreadIndex - 1];
      setZoom(1);
      setPan({ x: 0, y: 0 });
      onCurrentIndexChange(prevSpread.startIndex);
    }
  }, [currentSpreadIndex, onCurrentIndexChange, spreads]);

  // Attach non-passive wheel listener so preventDefault works reliably and trackpad flicks are debounced
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;

    const handleWheel = (event: globalThis.WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const delta = event.deltaY < 0 ? 0.25 : -0.25;
        setZoom((z) => {
          const nextZoom = Math.min(8, Math.max(1, Number((z + delta).toFixed(2))));
          if (nextZoom === 1) {
            setPan({ x: 0, y: 0 });
          }
          return nextZoom;
        });
        return;
      }

      const { maxPanX, maxPanY, overflows } = getMaxPan(zoomRef.current);
      if (zoomRef.current > 1 || overflows) {
        event.preventDefault();
        setPan((prev) => ({
          x: Math.max(-maxPanX, Math.min(maxPanX, prev.x - event.deltaX)),
          y: Math.max(-maxPanY, Math.min(maxPanY, prev.y - event.deltaY)),
        }));
        return;
      }

      const delta = event.deltaMode === 1 ? event.deltaY * 40 : event.deltaY;
      if (Math.abs(delta) < 1) {
        return;
      }

      event.preventDefault();
      const now = performance.now();

      // Swallow inertial trackpad tail right after a spread flip
      if (now - lastWheelFlipAtRef.current < 260) {
        wheelAccumRef.current = 0;
        return;
      }

      if (
        now - lastWheelEventAtRef.current > 160 ||
        (wheelAccumRef.current !== 0 && Math.sign(delta) !== Math.sign(wheelAccumRef.current))
      ) {
        wheelAccumRef.current = 0;
      }

      lastWheelEventAtRef.current = now;
      wheelAccumRef.current += delta;

      if (Math.abs(wheelAccumRef.current) >= 40) {
        const flipForward = wheelAccumRef.current > 0;
        wheelAccumRef.current = 0;
        lastWheelFlipAtRef.current = now;
        if (flipForward) {
          goToNextSpread();
        } else {
          goToPrevSpread();
        }
      }
    };

    element.addEventListener("wheel", handleWheel, { passive: false });
    return () => element.removeEventListener("wheel", handleWheel);
  }, [getMaxPan, goToNextSpread, goToPrevSpread]);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isEditableTarget(document.activeElement)) {
        return;
      }

      // Arrow keys follow the configured navigation direction (fixed or direction-based)
      // instead of raw key assignments, keeping mouse and keyboard navigation in sync.
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        const nextOnLeft = isNextSpreadOnLeft(direction, sideClickMode);
        if ((event.key === "ArrowLeft") === nextOnLeft) {
          goToNextSpread();
        } else {
          goToPrevSpread();
        }
        return;
      }

      const key = event.key.toLowerCase();
      const nextKey = shortcuts.nextPage?.toLowerCase();
      const prevKey = shortcuts.prevPage?.toLowerCase();

      if (nextKey && key === nextKey) {
        event.preventDefault();
        goToNextSpread();
        return;
      }
      if (prevKey && key === prevKey) {
        event.preventDefault();
        goToPrevSpread();
        return;
      }

      if (event.key === " " || event.key === "PageDown" || event.key === "ArrowDown") {
        event.preventDefault();
        goToNextSpread();
        return;
      }
      if (event.key === "PageUp" || event.key === "ArrowUp") {
        event.preventDefault();
        goToPrevSpread();
        return;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [direction, sideClickMode, goToNextSpread, goToPrevSpread, shortcuts.nextPage, shortcuts.prevPage]);

  const calculateOriginalScale = useCallback(() => {
    if (!spreadStageRef.current) return 2;
    const imgs = spreadStageRef.current.querySelectorAll("img");
    if (imgs.length === 0) return 2;

    let maxScale = 1;
    imgs.forEach((img) => {
      if (img.naturalHeight > 0 && img.clientHeight > 0) {
        const scaleH = img.naturalHeight / img.clientHeight;
        const scaleW = img.naturalWidth / img.clientWidth;
        const scale = Math.max(scaleH, scaleW);
        if (scale > maxScale) {
          maxScale = scale;
        }
      }
    });

    if (maxScale === 1 && currentSpread) {
      for (const page of currentSpread.pages) {
        const metric = metrics[page.id];
        if (metric && metric.height > 0 && contentHeight > 0) {
          const scale = metric.height / contentHeight;
          if (scale > maxScale) {
            maxScale = scale;
          }
        }
      }
    }

    return maxScale > 1.05 ? Number(maxScale.toFixed(2)) : 2;
  }, [currentSpread, metrics, contentHeight]);

  const toggleOriginalScaleZoom = useCallback(() => {
    if (zoom > 1) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
    } else {
      const targetZoom = calculateOriginalScale();
      setZoom(targetZoom);
      setPan({ x: 0, y: 0 });
    }
  }, [zoom, calculateOriginalScale]);

  const executeClickZoneAction = useCallback(
    (ratio: number) => {
      if (ratio >= 0.3 && ratio <= 0.7) {
        if (clickCenterZoom) {
          toggleOriginalScaleZoom();
        } else {
          onToggleHUD?.();
        }
        return;
      }

      if (zoomRef.current > 1) {
        return;
      }

      const isNextOnLeft = isNextSpreadOnLeft(direction, sideClickMode);
      if (ratio < 0.3) {
        if (isNextOnLeft) {
          goToNextSpread();
        } else {
          goToPrevSpread();
        }
      } else if (ratio > 0.7) {
        if (isNextOnLeft) {
          goToPrevSpread();
        } else {
          goToNextSpread();
        }
      }
    },
    [clickCenterZoom, direction, goToNextSpread, goToPrevSpread, onToggleHUD, sideClickMode, toggleOriginalScaleZoom]
  );

  // Click zone handling (left, center, right)
  const handleClickZone = (event: React.MouseEvent<HTMLDivElement>) => {
    if (hasDraggedRef.current) {
      hasDraggedRef.current = false;
      return;
    }

    const rect = event.currentTarget.getBoundingClientRect();
    const clickX = event.clientX - rect.left;
    const ratio = clickX / rect.width;

    if (doubleClickZoom) {
      clearClickTimer();
      if (event.detail >= 2) {
        return;
      }
      clickTimerRef.current = window.setTimeout(() => {
        clickTimerRef.current = null;
        executeClickZoneAction(ratio);
      }, 200);
      return;
    }

    executeClickZoneAction(ratio);
  };

  const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (!doubleClickZoom) {
      return;
    }
    clearClickTimer();
    toggleOriginalScaleZoom();
  };

  const handleMouseDown = (event: React.MouseEvent) => {
    if (event.button !== 0) return;
    const { overflows } = getMaxPan(zoom);
    if (zoom <= 1 && !overflows) return;
    isDraggingRef.current = true;
    setIsDragging(true);
    hasDraggedRef.current = false;
    dragStartRef.current = {
      x: event.clientX,
      y: event.clientY,
      panX: pan.x,
      panY: pan.y,
    };
  };

  const handleMouseMove = (event: React.MouseEvent) => {
    if (!isDraggingRef.current) return;
    const dx = event.clientX - dragStartRef.current.x;
    const dy = event.clientY - dragStartRef.current.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      hasDraggedRef.current = true;
    }

    const { maxPanX, maxPanY } = getMaxPan(zoom);
    const nextPanX = Math.max(-maxPanX, Math.min(maxPanX, dragStartRef.current.panX + dx));
    const nextPanY = Math.max(-maxPanY, Math.min(maxPanY, dragStartRef.current.panY + dy));

    setPan({
      x: nextPanX,
      y: nextPanY,
    });
  };

  const handleMouseUp = () => {
    isDraggingRef.current = false;
    setIsDragging(false);
  };

  const displayPages = useMemo(() => {
    if (!currentSpread || currentSpread.pages.length === 0) return [];
    if (currentSpread.pages.length === 1) return currentSpread.pages;

    // 2-page spread:
    // If RTL, right page is pages[0], left page is pages[1] -> render as [pages[1], pages[0]]
    // If LTR, left page is pages[0], right page is pages[1] -> render as [pages[0], pages[1]]
    if (direction === "rtl") {
      return [currentSpread.pages[1], currentSpread.pages[0]];
    }
    return [currentSpread.pages[0], currentSpread.pages[1]];
  }, [currentSpread, direction]);

  const maxPageWidth = currentSpread?.pages.length === 2 ? contentWidth / 2 : contentWidth;

  const stageStyle: React.CSSProperties = {
    transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) rotate(${rotation}deg)`,
    transformOrigin: "center center",
    transition: isDragging ? "none" : zoom === 1 ? "transform 0.15s ease-out" : "none",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  };

  const getImageStyle = (): React.CSSProperties => {
    const filterCSS = getFilterCSS(filter);
    const baseStyle: React.CSSProperties = {
      filter: filterCSS,
      display: "block",
      flexShrink: 0,
    };

    switch (fitMode) {
      case "width":
        return {
          ...baseStyle,
          width: maxPageWidth,
          height: "auto",
          maxWidth: "none",
          maxHeight: "none",
        };
      case "height":
        return {
          ...baseStyle,
          height: contentHeight,
          width: "auto",
          maxWidth: "none",
          maxHeight: "none",
        };
      case "original":
        return {
          ...baseStyle,
          width: "auto",
          height: "auto",
          maxWidth: "none",
          maxHeight: "none",
        };
      case "contain":
      default:
        return {
          ...baseStyle,
          height: contentHeight,
          maxWidth: maxPageWidth,
        };
    }
  };

  const canGrabCursor = zoom > 1 || fitMode === "width" || fitMode === "original";

  return (
    <div
      ref={containerRef}
      className={cn(
        "relative flex h-full min-h-0 w-full overflow-hidden bg-background outline-none select-none",
        canGrabCursor ? (isDragging ? "cursor-grabbing" : "cursor-grab") : "cursor-pointer"
      )}
      onClick={handleClickZone}
      onDoubleClick={handleDoubleClick}
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
      tabIndex={0}
    >
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden pointer-events-none">
        <div
          ref={spreadStageRef}
          className="flex items-center justify-center pointer-events-auto"
          style={stageStyle}
        >
          {displayPages.map((page) => {
            const isFailed = Boolean(failedPages[page.id]);
            const retryVersion = retryVersions[page.id] ?? 0;

            if (isFailed) {
              return (
                <div
                  key={page.id}
                  onClick={(e) => e.stopPropagation()}
                  className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border/70 bg-card/80 px-6 py-8 text-center"
                  style={{ width: Math.min(maxPageWidth, 360), height: Math.min(contentHeight, 480) }}
                >
                  <span className="text-xs font-medium text-muted-foreground">
                    {t("reader.loadFailed")}
                  </span>
                  <span className="text-[11px] font-mono text-muted-foreground/70 truncate max-w-full">
                    {page.fileName}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setFailedPages((prev) => ({ ...prev, [page.id]: false }));
                      setRetryVersions((prev) => ({
                        ...prev,
                        [page.id]: (prev[page.id] ?? 0) + 1,
                      }));
                    }}
                  >
                    {t("downloader.retry")}
                  </Button>
                </div>
              );
            }

            return (
              <img
                key={`${page.id}:${retryVersion}`}
                alt={`${page.chapterTitle} #${page.pageIndex + 1}`}
                className="select-none object-contain"
                decoding="async"
                draggable={false}
                loading="eager"
                onError={() => {
                  setFailedPages((prev) => ({ ...prev, [page.id]: true }));
                }}
                onLoad={(event) => {
                  const image = event.currentTarget;
                  if (!image.naturalWidth || !image.naturalHeight) {
                    return;
                  }
                  onMetricMeasured(page.id, image.naturalWidth, image.naturalHeight);
                }}
                src={page.sourceURL}
                style={getImageStyle()}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
