import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  type FlatReaderPage,
  type PageMetric,
  type ReaderNavigationRequest,
  DEFAULT_ASPECT_RATIO,
  PAGE_GAP,
  PAGE_PADDING,
  clampIndex,
  findPageIndexAtPosition,
  getFilterCSS,
} from "@/components/reader-shared";
import { Button } from "@/components/ui/button";
import type { ReaderFilter } from "@/lib/contracts";
import { isEditableTarget } from "@/lib/utils";

interface ScrollReaderProps {
  cacheRadius: number;
  currentIndex: number;
  metrics: Record<string, PageMetric>;
  navigationRequest: ReaderNavigationRequest | null;
  onCurrentIndexChange: (index: number) => void;
  onMetricMeasured: (pageID: string, width: number, height: number) => void;
  pages: FlatReaderPage[];
  requestMetric: (page: FlatReaderPage | undefined) => void;
  shortcuts?: Record<string, string | undefined>;
  filter?: ReaderFilter;
  rotation?: number;
  onToggleHUD?: () => void;
}

export function ScrollReader({
  cacheRadius,
  currentIndex,
  metrics,
  navigationRequest,
  onCurrentIndexChange,
  onMetricMeasured,
  pages,
  requestMetric,
  shortcuts = {},
  filter = "none",
  rotation = 0,
  onToggleHUD,
}: ScrollReaderProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const handledNavigationIDRef = useRef<number | null>(null);
  const navigationAnchorRef = useRef<{ id: number; index: number; offset: number } | null>(null);
  const pendingNavigationIndexRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);

  const [viewportWidth, setViewportWidth] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [failedPages, setFailedPages] = useState<Record<string, boolean>>({});
  const [retryVersions, setRetryVersions] = useState<Record<string, number>>({});

  const pagesSignature = pages.length > 0 ? `${pages[0].id}:${pages.length}` : "empty";

  useEffect(() => {
    const element = containerRef.current;
    if (!element) {
      return;
    }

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
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    handledNavigationIDRef.current = null;
    navigationAnchorRef.current = null;
    pendingNavigationIndexRef.current = null;
    setFailedPages({});
    setRetryVersions({});
    setScrollTop(0);
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [pagesSignature]);

  const contentWidth = Math.max(320, viewportWidth - PAGE_PADDING * 2);
  const contentHeight = Math.max(320, viewportHeight - PAGE_PADDING * 2);

  const pageLayouts = useMemo(() => {
    const heights = pages.map((page) => {
      const metric = metrics[page.id];
      const ratio = metric ? metric.width / metric.height : DEFAULT_ASPECT_RATIO;
      return contentWidth / ratio;
    });

    const offsets: number[] = [];
    let cursor = PAGE_PADDING;
    for (const height of heights) {
      offsets.push(cursor);
      cursor += height + PAGE_GAP;
    }

    return {
      heights,
      offsets,
      totalHeight: Math.max(cursor + PAGE_PADDING, contentHeight),
    };
  }, [contentHeight, contentWidth, metrics, pages]);

  const effectiveIndex = useMemo(() => {
    return findPageIndexAtPosition(pageLayouts.offsets, pageLayouts.heights, scrollTop + contentHeight / 2);
  }, [contentHeight, pageLayouts.heights, pageLayouts.offsets, scrollTop]);

  useEffect(() => {
    if (navigationRequest && handledNavigationIDRef.current !== navigationRequest.id) {
      return;
    }

    const pendingNavigationIndex = pendingNavigationIndexRef.current;
    if (pendingNavigationIndex !== null && effectiveIndex !== pendingNavigationIndex) {
      const el = scrollRef.current;
      const atBottom = el ? el.scrollTop + el.clientHeight >= el.scrollHeight - 2 : false;
      if (!atBottom) {
        return;
      }
      pendingNavigationIndexRef.current = null;
      return;
    }

    if (pendingNavigationIndex === effectiveIndex) {
      pendingNavigationIndexRef.current = null;
    }

    onCurrentIndexChange(effectiveIndex);
  }, [effectiveIndex, navigationRequest, onCurrentIndexChange]);

  useEffect(() => {
    const anchor = navigationAnchorRef.current;
    if (!anchor || pendingNavigationIndexRef.current !== null) {
      return;
    }

    if (effectiveIndex !== anchor.index) {
      navigationAnchorRef.current = null;
    }
  }, [effectiveIndex]);

  const firstVisibleIndex = useMemo(() => {
    return findPageIndexAtPosition(pageLayouts.offsets, pageLayouts.heights, scrollTop);
  }, [pageLayouts.heights, pageLayouts.offsets, scrollTop]);

  const lastVisibleIndex = useMemo(() => {
    return findPageIndexAtPosition(pageLayouts.offsets, pageLayouts.heights, scrollTop + contentHeight);
  }, [contentHeight, pageLayouts.heights, pageLayouts.offsets, scrollTop]);

  const renderRange = useMemo(() => {
    const start = Math.max(0, firstVisibleIndex - cacheRadius);
    const end = Math.min(pages.length - 1, lastVisibleIndex + cacheRadius);
    return { start, end };
  }, [cacheRadius, firstVisibleIndex, lastVisibleIndex, pages.length]);

  useEffect(() => {
    for (let index = renderRange.start; index <= renderRange.end; index += 1) {
      requestMetric(pages[index]);
    }
  }, [pages, renderRange.end, renderRange.start, requestMetric]);

  useLayoutEffect(() => {
    if (!navigationRequest || pages.length === 0) {
      return;
    }

    const targetIndex = clampIndex(navigationRequest.index, pages.length);
    if (handledNavigationIDRef.current === navigationRequest.id) {
      return;
    }

    handledNavigationIDRef.current = navigationRequest.id;
    pendingNavigationIndexRef.current = targetIndex;

    const metricStart = Math.max(0, targetIndex - cacheRadius);
    const metricEnd = Math.min(pages.length - 1, targetIndex + cacheRadius);
    for (let index = metricStart; index <= metricEnd; index += 1) {
      requestMetric(pages[index]);
    }

    const nextScrollTop = pageLayouts.offsets[targetIndex] ?? 0;
    navigationAnchorRef.current = {
      id: navigationRequest.id,
      index: targetIndex,
      offset: nextScrollTop,
    };
    const el = scrollRef.current;
    if (el) {
      el.scrollTo({
        top: nextScrollTop,
        behavior: "auto",
      });
      const appliedScrollTop = el.scrollTop;
      setScrollTop(appliedScrollTop);
      if (appliedScrollTop + el.clientHeight >= el.scrollHeight - 2) {
        pendingNavigationIndexRef.current = null;
      }
      el.focus();
    } else {
      setScrollTop(nextScrollTop);
    }
  }, [cacheRadius, navigationRequest, pageLayouts.offsets, pages, requestMetric]);

  useLayoutEffect(() => {
    const anchor = navigationAnchorRef.current;
    if (!anchor || pages.length === 0) {
      return;
    }

    const nextOffset = pageLayouts.offsets[anchor.index] ?? 0;
    const delta = nextOffset - anchor.offset;
    if (Math.abs(delta) <= 1) {
      return;
    }

    navigationAnchorRef.current = {
      ...anchor,
      offset: nextOffset,
    };
    setScrollTop((current) => current + delta);
    scrollRef.current?.scrollBy({
      top: delta,
      behavior: "auto",
    });
  }, [pageLayouts.offsets, pages.length]);

  const clearPendingNavigation = useCallback(() => {
    pendingNavigationIndexRef.current = null;
  }, []);

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null) {
      return;
    }
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = scrollRef.current;
      if (!el) return;
      setScrollTop(el.scrollTop);
    });
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isEditableTarget(document.activeElement)) {
        return;
      }

      if (!scrollRef.current) {
        return;
      }

      const key = event.key.toLowerCase();
      const nextKey = shortcuts.nextPage?.toLowerCase();
      const prevKey = shortcuts.prevPage?.toLowerCase();

      const isNextShortcut = Boolean(nextKey && key === nextKey);
      const isPrevShortcut = Boolean(prevKey && key === prevKey);

      if (
        isNextShortcut ||
        event.key === "ArrowDown" ||
        event.key === "PageDown" ||
        event.key === " "
      ) {
        event.preventDefault();
        pendingNavigationIndexRef.current = null;
        scrollRef.current.scrollBy({ top: contentHeight * 0.85, behavior: "smooth" });
      } else if (
        isPrevShortcut ||
        event.key === "ArrowUp" ||
        event.key === "PageUp"
      ) {
        event.preventDefault();
        pendingNavigationIndexRef.current = null;
        scrollRef.current.scrollBy({ top: -contentHeight * 0.85, behavior: "smooth" });
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [contentHeight, shortcuts.nextPage, shortcuts.prevPage]);

  return (
    <div
      ref={containerRef}
      className="h-full min-h-0 overflow-hidden border-l border-border/40 bg-background"
    >
      <div
        ref={scrollRef}
        className="h-full overflow-y-auto outline-none"
        onScroll={handleScroll}
        onWheel={clearPendingNavigation}
        onPointerDown={clearPendingNavigation}
        onTouchStart={clearPendingNavigation}
        tabIndex={0}
      >
        <div className="relative" style={{ height: pageLayouts.totalHeight }}>
          {pages.slice(renderRange.start, renderRange.end + 1).map((page, offsetIndex) => {
            const index = renderRange.start + offsetIndex;
            const previousPage = pages[index - 1];
            const chapterChanged = !previousPage || previousPage.chapterID !== page.chapterID;
            const isFailed = Boolean(failedPages[page.id]);
            const retryVersion = retryVersions[page.id] ?? 0;

            return (
              <div
                key={page.id}
                className="absolute left-1/2 overflow-hidden"
                style={{
                  top: pageLayouts.offsets[index],
                  width: contentWidth,
                  transform: "translateX(-50%)",
                }}
              >
                <div className="relative">
                  {chapterChanged ? (
                    <div className="pointer-events-none absolute left-3 top-3 z-10 inline-flex items-center rounded-md border border-white/15 bg-black/75 px-2.5 py-1 text-xs font-medium text-white/90 shadow-sm backdrop-blur-md">
                      {page.chapterTitle}
                    </div>
                  ) : null}
                  {isFailed ? (
                    <div
                      className="flex flex-col items-center justify-center gap-3 border-y border-border/50 bg-card/60 px-6 text-center"
                      style={{ height: pageLayouts.heights[index] }}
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
                        onClick={(e) => {
                          e.stopPropagation();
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
                  ) : (
                    <img
                      key={`${page.id}:${retryVersion}`}
                      alt={`${page.chapterTitle} #${page.pageIndex + 1}`}
                      className="block w-full select-none bg-transparent object-contain cursor-pointer"
                      decoding="async"
                      draggable={false}
                      loading={Math.abs(index - currentIndex) <= 1 ? "eager" : "lazy"}
                      onClick={onToggleHUD}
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
                      style={{
                        filter: getFilterCSS(filter),
                        transform: rotation ? `rotate(${rotation}deg)` : undefined,
                      }}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
