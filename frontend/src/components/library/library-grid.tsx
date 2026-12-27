import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import { useTranslation } from "react-i18next";
import { BookImage, Globe, Loader2, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MangaCard } from "@/components/library/manga-card";
import type { LibraryManga, LibrarySource, MangaOnlineLink } from "@/lib/contracts";

export interface LibraryScrollSnapshot {
  scrollOffset: number;
  columns: number;
  measurementsCache: VirtualItem[];
  anchorMangaId?: string;
}

function computeLibraryColumns(width: number): number {
  if (width >= 3840) return 12;
  if (width >= 2560) return 8;
  if (width >= 1920) return 6;
  if (width >= 1280) return 4;
  if (width >= 768) return 3;
  return 2;
}

export interface LibraryGridProps {
  items: LibraryManga[];
  totalItemsCount: number;
  searchQuery: string;
  onClearSearch: () => void;
  loading: boolean;
  emptyLabel: string;
  error?: string;
  onRetry?: () => void;
  onOpenManga: (mangaID: string) => void;
  onOpenCollection: (collectionPath: string, sourceID?: string) => void;
  onOpenSettings: () => void;
  onTogglePin: (mangaID: string) => void;
  onToggleCollection?: (item: LibraryManga) => void;
  onOpenDirectory: (mangaID: string) => void;
  sources?: LibrarySource[];
  onlineLinksMap?: Map<string, MangaOnlineLink>;
  onToggleAutoFollow?: (mangaID: string) => void;
  onOpenOnlineSearch?: (query: string) => void;
  onlineSearchEnabled?: boolean;
  initialScrollSnapshot?: LibraryScrollSnapshot;
  onSaveScrollSnapshot?: (snapshot: LibraryScrollSnapshot) => void;
}

export function LibraryGrid({
  items,
  totalItemsCount,
  searchQuery,
  onClearSearch,
  loading,
  emptyLabel,
  error,
  onRetry,
  onOpenManga,
  onOpenCollection,
  onOpenSettings,
  onTogglePin,
  onToggleCollection,
  onOpenDirectory,
  sources,
  onlineLinksMap,
  onToggleAutoFollow,
  onOpenOnlineSearch,
  onlineSearchEnabled,
  initialScrollSnapshot,
  onSaveScrollSnapshot,
}: LibraryGridProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [columns, setColumns] = useState<number>(() => {
    if (initialScrollSnapshot && initialScrollSnapshot.columns > 0) {
      return initialScrollSnapshot.columns;
    }
    return typeof window !== "undefined" ? computeLibraryColumns(window.innerWidth) : 2;
  });

  const handleScrollRef = useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node;
    setScrollEl(node);
  }, []);

  const hasRestoredScrollRef = useRef(false);
  const pendingColumnRestoreRef = useRef<{
    anchorMangaId?: string;
    fallbackOffset: number;
  } | null>(null);

  const sourceMap = useMemo(
    () => new Map((sources ?? []).map((s) => [s.id, s.name])),
    [sources]
  );
  const showSourceBadge = (sources?.length ?? 0) > 1;

  useEffect(() => {
    if (!scrollEl) return;
    const observer = new ResizeObserver(() => {
      const width = scrollEl.clientWidth;
      if (width <= 0) return;
      const nextColumns = computeLibraryColumns(width);
      setColumns((prev) => (prev === nextColumns ? prev : nextColumns));
    });
    observer.observe(scrollEl);
    return () => observer.disconnect();
  }, [scrollEl]);

  const rowCount = Math.ceil(items.length / columns);
  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 320,
    overscan: 2,
    initialOffset: initialScrollSnapshot?.scrollOffset ?? 0,
    initialMeasurementsCache: initialScrollSnapshot?.measurementsCache,
  });

  const previousColumnsRef = useRef(columns);
  useLayoutEffect(() => {
    if (previousColumnsRef.current !== columns) {
      previousColumnsRef.current = columns;
      virtualizer.measure();
    }
  }, [columns, virtualizer]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    if (pendingColumnRestoreRef.current) {
      const { anchorMangaId, fallbackOffset } = pendingColumnRestoreRef.current;
      pendingColumnRestoreRef.current = null;
      hasRestoredScrollRef.current = true;

      if (anchorMangaId) {
        const anchorIndex = items.findIndex((item) => item.id === anchorMangaId);
        if (anchorIndex >= 0) {
          virtualizer.scrollToIndex(Math.floor(anchorIndex / columns), { align: "start" });
          return;
        }
      }
      el.scrollTop = fallbackOffset;
      return;
    }

    if (hasRestoredScrollRef.current) return;

    const measuredWidth = el.clientWidth;
    const measuredColumns = measuredWidth > 0 ? computeLibraryColumns(measuredWidth) : columns;

    if (!initialScrollSnapshot || initialScrollSnapshot.scrollOffset <= 0) {
      hasRestoredScrollRef.current = true;
      if (measuredColumns !== columns) {
        setColumns(measuredColumns);
      }
      return;
    }

    if (measuredColumns !== columns) {
      pendingColumnRestoreRef.current = {
        anchorMangaId: initialScrollSnapshot.anchorMangaId,
        fallbackOffset: initialScrollSnapshot.scrollOffset,
      };
      setColumns(measuredColumns);
      return;
    }

    el.scrollTop = initialScrollSnapshot.scrollOffset;
    hasRestoredScrollRef.current = true;
  }, [scrollEl, columns, items, initialScrollSnapshot, virtualizer]);

  const latestSnapshotContextRef = useRef({
    items,
    columns,
    virtualizer,
    onSaveScrollSnapshot,
  });
  latestSnapshotContextRef.current = {
    items,
    columns,
    virtualizer,
    onSaveScrollSnapshot,
  };

  useLayoutEffect(() => {
    return () => {
      const el = scrollRef.current;
      const {
        items: currentItems,
        columns: currentColumns,
        virtualizer: currentVirtualizer,
        onSaveScrollSnapshot: saveSnapshot,
      } = latestSnapshotContextRef.current;
      if (!el || !saveSnapshot || !hasRestoredScrollRef.current) return;

      const scrollOffset = el.scrollTop;
      const virtualItems = currentVirtualizer.getVirtualItems();
      const firstVisibleRow =
        virtualItems.find((row) => row.end > scrollOffset) ?? virtualItems[0];
      const anchorIndex = firstVisibleRow ? firstVisibleRow.index * currentColumns : 0;
      const anchorMangaId = currentItems[anchorIndex]?.id;

      saveSnapshot({
        scrollOffset,
        columns: currentColumns,
        measurementsCache: currentVirtualizer.takeSnapshot(),
        anchorMangaId,
      });
    };
  }, []);

  const { t } = useTranslation();

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center gap-3">
        <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-card border border-border/80 shadow-xs text-danger">
          <BookImage className="h-5 w-5" />
        </div>
        <p className="text-xs text-muted-foreground">{error}</p>
        {onRetry && (
          <Button type="button" size="xs" variant="outline" onClick={onRetry} className="text-xs">
            {t("downloader.retry")}
          </Button>
        )}
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center p-6 text-center animate-in fade-in-50 duration-200">
        <div className="flex items-center justify-center mb-4">
          <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-card border border-border/80 shadow-xs">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        </div>
        <h3 className="mb-1 text-sm font-semibold tracking-tight text-foreground">
          {t("library.loadingTitle")}
        </h3>
        <p className="max-w-xs text-xs text-muted-foreground leading-relaxed">
          {t("library.loadingDescription")}
        </p>
      </div>
    );
  }

  // Search yielded no results
  if (items.length === 0 && searchQuery) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center text-muted-foreground animate-in fade-in-50 duration-200">
        <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-card border border-border/80 shadow-xs mb-3 text-muted-foreground">
          <Search className="h-5 w-5" />
        </div>
        <h3 className="text-sm font-semibold tracking-tight text-foreground mb-1">
          {t("library.noMatches")}
        </h3>
        <p className="text-xs text-muted-foreground mb-4">
          {t("library.noMatchesForQuery", { query: searchQuery })}
        </p>

        <div className="flex items-center gap-2">
          {onlineSearchEnabled && onOpenOnlineSearch && (
            <Button
              onClick={() => onOpenOnlineSearch(searchQuery)}
              size="xs"
              variant="primary"
              className="gap-1.5 cursor-pointer"
            >
              <Globe className="h-3.5 w-3.5" />
              <span>{t("library.searchOnlineForQuery", { query: searchQuery })}</span>
            </Button>
          )}
          <Button onClick={onClearSearch} size="xs" variant="outline" className="cursor-pointer">
            {t("library.clearSearch")}
          </Button>
        </div>
      </div>
    );
  }

  // Completely empty library
  if (items.length === 0 && totalItemsCount === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center text-muted-foreground animate-in fade-in-50 duration-200">
        <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-card border border-border/80 shadow-xs mb-3 text-muted-foreground">
          <BookImage className="h-5 w-5" />
        </div>
        <p className="max-w-md text-xs sm:text-sm font-medium mb-4 leading-relaxed text-foreground/80">
          {emptyLabel}
        </p>
        <Button onClick={onOpenSettings} size="sm" variant="outline">
          {t("library.configureLibrary")}
        </Button>
      </div>
    );
  }

  return (
    <div ref={handleScrollRef} className="h-full overflow-y-auto p-3 sm:p-4 relative">
      <div
        style={{
          height: `${virtualizer.getTotalSize()}px`,
          width: "100%",
          position: "relative",
        }}
      >
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const startIndex = virtualRow.index * columns;
          const rowItems = items.slice(startIndex, startIndex + columns);

          return (
            <div
              key={virtualRow.index}
              data-index={virtualRow.index}
              ref={virtualizer.measureElement}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${virtualRow.start}px)`,
                display: "grid",
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                gap: "12px",
                paddingBottom: "12px",
              }}
            >
              {rowItems.map((item) => {
                const link = onlineLinksMap?.get(item.id);
                return (
                  <MangaCard
                    key={item.id}
                    item={item}
                    onOpenManga={onOpenManga}
                    onOpenCollection={onOpenCollection}
                    onTogglePin={onTogglePin}
                    onToggleCollection={onToggleCollection}
                    onOpenDirectory={onOpenDirectory}
                    sourceName={showSourceBadge ? sourceMap.get(item.sourceID || "default") : undefined}
                    isLinked={Boolean(link)}
                    isAutoFollowing={Boolean(link?.autoFollow)}
                    onToggleAutoFollow={onToggleAutoFollow}
                  />
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
