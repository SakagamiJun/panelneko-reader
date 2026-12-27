import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  BookOpen,
  Check,
  Download,
  Globe,
  Link2,
  Loader2,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { appAdapter } from "@/lib/api";
import type {
  AppSettings,
  CreateDownloadTaskInput,
  OnlineMangaChapter,
  OnlineMangaItem,
} from "@/lib/contracts";
import { cn } from "@/lib/utils";

export interface OnlineSearchDialogProps {
  open: boolean;
  onClose: () => void;
  initialSource?: "copymanga" | "klz9";
  initialQuery?: string;
  settings?: AppSettings;
  onDownloadStarted?: () => void;
}

export function OnlineSearchDialog({
  open,
  onClose,
  initialSource = "copymanga",
  initialQuery = "",
  settings,
  onDownloadStarted,
}: OnlineSearchDialogProps) {
  const { t } = useTranslation();

  const [activeSource, setActiveSource] = useState<"copymanga" | "klz9">(initialSource);
  const [queryInput, setQueryInput] = useState(initialQuery);
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<OnlineMangaItem[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [selectedManga, setSelectedManga] = useState<OnlineMangaItem | null>(null);
  const [loadingChapters, setLoadingChapters] = useState(false);
  const [chapters, setChapters] = useState<OnlineMangaChapter[]>([]);
  const [activeGroup, setActiveGroup] = useState<string>("all");
  const [chaptersError, setChaptersError] = useState<string | null>(null);
  const [selectedChapterIds, setSelectedChapterIds] = useState<Set<string>>(new Set());
  const [allowOverwrite, setAllowOverwrite] = useState(false);
  const [isSubmittingDownload, setIsSubmittingDownload] = useState(false);
  const [visibleChapterCount, setVisibleChapterCount] = useState(200);
  const [failedCoverIds, setFailedCoverIds] = useState<Set<string>>(new Set());
  const searchRequestRef = useRef(0);
  const chapterRequestRef = useRef(0);

  const copyMangaEnabled = settings?.downloader ? Boolean(settings.downloader.enableCopyManga) : true;
  const rawMangaEnabled = settings?.downloader ? Boolean(settings.downloader.enableRawManga) : true;

  const matchedLocalTitle = useMemo(
    () => chapters.find((c) => c.matchedLocalTitle)?.matchedLocalTitle,
    [chapters]
  );
  const hasDownloadedChapters = useMemo(() => chapters.some((c) => c.isDownloaded), [chapters]);
  const selectedDownloadedCount = useMemo(
    () => chapters.filter((c) => selectedChapterIds.has(c.id) && c.isDownloaded).length,
    [chapters, selectedChapterIds]
  );

  const availableGroups = useMemo(() => {
    const set = new Set<string>();
    for (const ch of chapters) {
      if (ch.group) {
        set.add(ch.group);
      }
    }
    return Array.from(set);
  }, [chapters]);

  const displayedChapters = useMemo(() => {
    if (activeGroup === "all") return chapters;
    return chapters.filter((ch) => ch.group === activeGroup);
  }, [chapters, activeGroup]);

  const visibleChapters = displayedChapters.slice(0, visibleChapterCount);

  const executeSearch = useCallback(
    async (source: "copymanga" | "klz9", query: string) => {
      if (!query.trim()) return;
      const requestID = ++searchRequestRef.current;
      chapterRequestRef.current += 1;
      setSearching(true);
      setLoadingChapters(false);
      setSearchError(null);
      setSelectedManga(null);
      setChapters([]);
      setActiveGroup("all");
      setVisibleChapterCount(200);
      setSelectedChapterIds(new Set());
      setFailedCoverIds(new Set());

      try {
        const res = await appAdapter.searchOnlineManga(source, query.trim(), 1);
        if (searchRequestRef.current !== requestID) return;
        setSearchResults(res.items || []);
      } catch (err: unknown) {
        if (searchRequestRef.current !== requestID) return;
        setSearchError(err instanceof Error ? err.message : String(err));
        setSearchResults([]);
      } finally {
        if (searchRequestRef.current === requestID) {
          setSearching(false);
        }
      }
    },
    []
  );

  // Sync initial query and source when opened
  useEffect(() => {
    if (open) {
      searchRequestRef.current += 1;
      chapterRequestRef.current += 1;
      const source =
        initialSource === "klz9" && settings?.downloader?.enableRawManga
          ? "klz9"
          : settings?.downloader?.enableCopyManga
          ? "copymanga"
          : settings?.downloader?.enableRawManga
          ? "klz9"
          : initialSource;
      setActiveSource(source);
      setQueryInput(initialQuery);
      setSearching(false);
      setLoadingChapters(false);
      setSelectedManga(null);
      setChapters([]);
      setActiveGroup("all");
      setVisibleChapterCount(200);
      setSelectedChapterIds(new Set());
      setAllowOverwrite(false);
      setSearchError(null);
      setChaptersError(null);
      setFailedCoverIds(new Set());

      if (initialQuery.trim()) {
        void executeSearch(source, initialQuery.trim());
      } else {
        setSearchResults([]);
      }
    } else {
      searchRequestRef.current += 1;
      chapterRequestRef.current += 1;
      setSearching(false);
      setLoadingChapters(false);
    }
  }, [
    open,
    initialSource,
    initialQuery,
    settings?.downloader?.enableCopyManga,
    settings?.downloader?.enableRawManga,
    executeSearch,
  ]);

  // Handle Escape key to close
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  const handleSelectManga = async (manga: OnlineMangaItem) => {
    const requestID = ++chapterRequestRef.current;
    setSelectedManga(manga);
    setLoadingChapters(true);
    setChaptersError(null);
    setActiveGroup("all");
    setVisibleChapterCount(200);
    setSelectedChapterIds(new Set());
    setAllowOverwrite(false);

    try {
      const fetchedChapters = await appAdapter.getOnlineMangaChapters(manga.source, manga.id, manga.title);
      if (chapterRequestRef.current !== requestID) return;
      setChapters(fetchedChapters);
      // Default to selecting only un-downloaded chapters
      const unDownloaded = fetchedChapters.filter((c) => !c.isDownloaded);
      setSelectedChapterIds(new Set(unDownloaded.map((c) => c.id)));
    } catch (err: unknown) {
      if (chapterRequestRef.current !== requestID) return;
      setChaptersError(err instanceof Error ? err.message : String(err));
      setChapters([]);
    } finally {
      if (chapterRequestRef.current === requestID) {
        setLoadingChapters(false);
      }
    }
  };

  const handleToggleChapter = (chapterId: string) => {
    setSelectedChapterIds((prev) => {
      const next = new Set(prev);
      if (next.has(chapterId)) {
        next.delete(chapterId);
      } else {
        next.add(chapterId);
      }
      return next;
    });
  };

  const handleSelectAll = () => {
    setSelectedChapterIds((prev) => {
      const next = new Set(prev);
      for (const ch of displayedChapters) {
        next.add(ch.id);
      }
      return next;
    });
  };

  const handleSelectUndownloaded = () => {
    setSelectedChapterIds((prev) => {
      const next = new Set(prev);
      for (const ch of displayedChapters) {
        if (!ch.isDownloaded) {
          next.add(ch.id);
        }
      }
      return next;
    });
  };

  const handleDeselectAll = () => {
    setSelectedChapterIds((prev) => {
      const next = new Set(prev);
      for (const ch of displayedChapters) {
        next.delete(ch.id);
      }
      return next;
    });
  };

  const handleInvertSelection = () => {
    setSelectedChapterIds((prev) => {
      const next = new Set(prev);
      for (const ch of displayedChapters) {
        if (next.has(ch.id)) {
          next.delete(ch.id);
        } else {
          next.add(ch.id);
        }
      }
      return next;
    });
  };

  const handleStartDownload = async () => {
    if (!selectedManga || selectedChapterIds.size === 0 || isSubmittingDownload) {
      return;
    }

    const selectedList = chapters.filter((c) => selectedChapterIds.has(c.id));
    const tasks: CreateDownloadTaskInput[] = selectedList.map((ch) => ({
      source: selectedManga.source,
      mangaID: selectedManga.id,
      mangaTitle: selectedManga.title,
      mangaCoverURL: selectedManga.coverURL,
      chapterID: ch.id,
      chapterTitle: ch.title,
      chapterNumber: ch.number,
      chapterGroup: ch.group,
      targetSourceID: settings?.downloader?.targetSourceId,
      forceOverwrite: allowOverwrite,
    }));

    setIsSubmittingDownload(true);
    try {
      await appAdapter.createDownloadTasks(tasks);
      onDownloadStarted?.();
      onClose();
    } catch (err: unknown) {
      setChaptersError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSubmittingDownload(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-md p-4"
      onClick={onClose}
    >
      <div
        className="relative flex flex-col w-[960px] max-w-[96vw] h-[640px] max-h-[90vh] rounded-2xl border border-border/80 bg-card/95 backdrop-blur-2xl shadow-2xl overflow-hidden select-none text-foreground"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={t("downloader.dialogTitle")}
      >
        {/* Top Header Bar */}
        <div className="flex items-center justify-between border-b border-border/60 px-5 h-14 shrink-0 bg-muted/20">
          <div className="flex items-center gap-3">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Download className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-foreground leading-none">
                {t("downloader.dialogTitle")}
              </h2>
            </div>
          </div>

          {/* Source Tabs */}
          <div className="flex items-center gap-1.5 bg-muted/50 p-1 rounded-lg border border-border/40">
            <button
              type="button"
              disabled={!copyMangaEnabled}
              onClick={() => {
                setActiveSource("copymanga");
                if (queryInput.trim()) {
                  void executeSearch("copymanga", queryInput.trim());
                }
              }}
              className={cn(
                "flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium transition-colors",
                !copyMangaEnabled
                  ? "text-muted-foreground/40 cursor-not-allowed"
                  : activeSource === "copymanga"
                  ? "bg-card text-foreground shadow-xs border border-border/60 cursor-pointer"
                  : "text-muted-foreground hover:text-foreground cursor-pointer"
              )}
            >
              <Globe className="h-3.5 w-3.5 text-primary" />
              <span>{t("downloader.sourceCopyManga")}</span>
            </button>
            <button
              type="button"
              disabled={!rawMangaEnabled}
              onClick={() => {
                setActiveSource("klz9");
                if (queryInput.trim()) {
                  void executeSearch("klz9", queryInput.trim());
                }
              }}
              className={cn(
                "flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium transition-colors",
                !rawMangaEnabled
                  ? "text-muted-foreground/40 cursor-not-allowed"
                  : activeSource === "klz9"
                  ? "bg-card text-foreground shadow-xs border border-border/60 cursor-pointer"
                  : "text-muted-foreground hover:text-foreground cursor-pointer"
              )}
            >
              <Download className="h-3.5 w-3.5 text-amber-500" />
              <span>{t("downloader.sourceRawManga")}</span>
            </button>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onClose}
            className="h-7 w-7 p-0 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/70"
            aria-label={t("settings.close")}
            title={t("settings.close")}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {/* Search Query Toolbar */}
        <div className="flex items-center gap-2 px-5 py-3 border-b border-border/50 bg-background/50">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground/70" />
            <Input
              type="text"
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  void executeSearch(activeSource, queryInput);
                }
              }}
              placeholder={t("downloader.searchPlaceholder")}
              className="pl-8.5 pr-8 h-8 text-xs bg-muted/30"
              autoFocus
            />
            {queryInput && (
              <button
                type="button"
                onClick={() => setQueryInput("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                aria-label={t("library.clearSearch")}
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <Button
            type="button"
            size="xs"
            variant="primary"
            disabled={searching || !queryInput.trim()}
            onClick={() => void executeSearch(activeSource, queryInput)}
            className="h-8 px-3.5 text-xs gap-1.5 cursor-pointer font-medium"
          >
            {searching ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Search className="h-3.5 w-3.5" />
            )}
            <span>{searching ? t("downloader.searching") : t("downloader.search")}</span>
          </Button>
        </div>

        {/* Main Content Area (Split Pane) */}
        <div className="flex flex-1 min-h-0 overflow-hidden divide-x divide-border/60">
          {/* Left Panel: Search Results List */}
          <div className="w-[350px] shrink-0 flex flex-col bg-muted/10 overflow-hidden">
            <div className="px-3.5 py-2 border-b border-border/40 text-[11px] font-medium text-muted-foreground flex items-center justify-between">
              <span>{t("downloader.onlineGroup")}</span>
              <span className="font-mono text-[10px]">{searchResults.length}</span>
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
              {searching ? (
                <div className="flex flex-col items-center justify-center h-48 gap-2 text-muted-foreground text-xs">
                  <Loader2 className="h-5 w-5 animate-spin text-primary" />
                  <span>{t("downloader.searching")}</span>
                </div>
              ) : searchError ? (
                <div className="flex flex-col items-center justify-center p-6 text-center gap-2">
                  <AlertCircle className="h-5 w-5 text-danger" />
                  <span className="text-xs text-danger">{searchError}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => void executeSearch(activeSource, queryInput)}
                    className="mt-2 text-xs"
                  >
                    <RefreshCw className="h-3 w-3 mr-1" />
                    <span>{t("downloader.retry")}</span>
                  </Button>
                </div>
              ) : searchResults.length === 0 ? (
                <div className="flex flex-col items-center justify-center h-48 text-muted-foreground/60 text-xs text-center px-4">
                  <span>{t("downloader.searchEmpty")}</span>
                </div>
              ) : (
                searchResults.map((manga) => {
                  const isSelected = selectedManga?.id === manga.id;
                  return (
                    <button
                      key={manga.id}
                      type="button"
                      onClick={() => void handleSelectManga(manga)}
                      className={cn(
                        "w-full flex items-start gap-3 p-2.5 rounded-xl text-left transition-colors border cursor-pointer group select-none",
                        isSelected
                          ? "bg-primary/10 border-primary/30 shadow-xs"
                          : "bg-card/60 hover:bg-muted/60 border-border/40"
                      )}
                    >
                      {/* Cover Thumbnail */}
                      <div className="h-16 w-11 shrink-0 rounded-md bg-muted/80 overflow-hidden border border-border/40 flex items-center justify-center">
                        {manga.coverURL && !failedCoverIds.has(manga.id) ? (
                          <img
                            src={manga.coverURL}
                            alt={manga.title}
                            className="h-full w-full object-cover"
                            loading="lazy"
                            onError={() => {
                              setFailedCoverIds((prev) => new Set(prev).add(manga.id));
                            }}
                          />
                        ) : (
                          <BookOpen className="h-4 w-4 text-muted-foreground/40" />
                        )}
                      </div>

                      {/* Info */}
                      <div className="flex flex-col min-w-0 flex-1 gap-1">
                        <span
                          className={cn(
                            "text-xs font-semibold leading-tight line-clamp-2",
                            isSelected ? "text-primary" : "text-foreground group-hover:text-primary transition-colors"
                          )}
                        >
                          {manga.title}
                        </span>
                        {manga.author && (
                          <span className="text-[10px] text-muted-foreground/80 truncate font-medium">
                            {manga.author}
                          </span>
                        )}
                        <div className="flex items-center gap-1.5 mt-0.5">
                          <span className="text-[9px] font-mono px-1 py-0.5 rounded bg-muted text-muted-foreground/80 border border-border/40">
                            {manga.status === "completed"
                              ? t("downloader.statusFinished")
                              : t("downloader.statusOngoing")}
                          </span>
                          {typeof manga.totalChapters === "number" && manga.totalChapters > 0 && (
                            <span className="text-[10px] font-mono text-muted-foreground/60">
                              {manga.totalChapters} {t("reader.chapters")}
                            </span>
                          )}
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Right Panel: Chapter Selection & Download */}
          <div className="flex-1 flex flex-col bg-background overflow-hidden">
            {!selectedManga ? (
              <div className="flex flex-col items-center justify-center h-full text-muted-foreground/50 text-xs gap-2">
                <BookOpen className="h-8 w-8 stroke-1 text-muted-foreground/40" />
                <span>{t("downloader.selectMangaHint")}</span>
              </div>
            ) : (
              <>
                {/* Selected Manga Header */}
                <div className="px-5 py-3 border-b border-border/50 bg-muted/20 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <div className="flex flex-col min-w-0 flex-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <h3 className="text-xs font-bold text-foreground truncate min-w-0" title={selectedManga.title}>
                          {selectedManga.title}
                        </h3>
                        {matchedLocalTitle && (
                          <span
                            className="inline-flex items-center gap-1 text-[9px] font-mono px-1.5 py-0.5 rounded bg-primary/10 text-primary border border-primary/20 shrink-0 cursor-help"
                            title={t("downloader.matchedLocalManga", { title: matchedLocalTitle })}
                          >
                            <Link2 className="h-2.5 w-2.5" />
                            <span>{t("downloader.matchedLocalBadge")}</span>
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 min-w-0 mt-0.5">
                        <span className="text-[10px] text-muted-foreground truncate">
                          {selectedManga.author || selectedManga.id}
                        </span>
                        <Badge tone="default" className="text-[9px] font-mono shrink-0">
                          {selectedManga.source}
                        </Badge>
                      </div>
                    </div>
                  </div>

                  {/* Chapter Select Toolbar */}
                  <div className="inline-flex items-center rounded-md border border-border/60 bg-muted/30 p-0.5 gap-0.5 shrink-0">
                    {hasDownloadedChapters && (
                      <>
                        <button
                          type="button"
                          onClick={handleSelectUndownloaded}
                          disabled={loadingChapters || chapters.length === 0}
                          className="h-6 px-2 text-[11px] font-medium rounded text-muted-foreground hover:text-foreground hover:bg-background/80 transition-colors disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
                        >
                          {t("downloader.selectUndownloaded")}
                        </button>
                        <div className="h-3 w-px bg-border/50 mx-0.5" />
                      </>
                    )}
                    <button
                      type="button"
                      onClick={handleSelectAll}
                      disabled={loadingChapters || chapters.length === 0}
                      className="h-6 px-2 text-[11px] font-medium rounded text-muted-foreground hover:text-foreground hover:bg-background/80 transition-colors disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
                    >
                      {t("downloader.selectAll")}
                    </button>
                    <button
                      type="button"
                      onClick={handleInvertSelection}
                      disabled={loadingChapters || chapters.length === 0}
                      className="h-6 px-2 text-[11px] font-medium rounded text-muted-foreground hover:text-foreground hover:bg-background/80 transition-colors disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
                    >
                      {t("downloader.invertSelection")}
                    </button>
                    <button
                      type="button"
                      onClick={handleDeselectAll}
                      disabled={loadingChapters || chapters.length === 0}
                      className="h-6 px-2 text-[11px] font-medium rounded text-muted-foreground hover:text-foreground hover:bg-background/80 transition-colors disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
                    >
                      {t("downloader.deselectAll")}
                    </button>
                  </div>
                </div>

                {/* Chapter List Area */}
                <div className="flex-1 overflow-y-auto p-4">
                  {loadingChapters ? (
                    <div className="flex flex-col items-center justify-center h-48 gap-2 text-muted-foreground text-xs">
                      <Loader2 className="h-5 w-5 animate-spin text-primary" />
                      <span>{t("downloader.loadingChapters")}</span>
                    </div>
                  ) : chaptersError ? (
                    <div className="flex flex-col items-center justify-center p-6 text-center gap-2">
                      <AlertCircle className="h-5 w-5 text-danger" />
                      <span className="text-xs text-danger">{chaptersError}</span>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => void handleSelectManga(selectedManga)}
                        className="mt-2 text-xs"
                      >
                        <RefreshCw className="h-3 w-3 mr-1" />
                        <span>{t("downloader.retry")}</span>
                      </Button>
                    </div>
                  ) : chapters.length === 0 ? (
                    <div className="flex items-center justify-center h-48 text-muted-foreground/60 text-xs">
                      <span>{t("downloader.noChapters")}</span>
                    </div>
                  ) : (
                    <>
                      {availableGroups.length > 1 && (
                        <div className="flex items-center gap-1.5 mb-3 overflow-x-auto pb-1">
                          <button
                            type="button"
                            onClick={() => {
                              setActiveGroup("all");
                              setVisibleChapterCount(200);
                            }}
                            className={cn(
                              "px-2.5 py-1 text-xs rounded-md font-medium transition-colors cursor-pointer border",
                              activeGroup === "all"
                                ? "bg-primary text-primary-foreground border-primary"
                                : "bg-muted/40 hover:bg-muted text-muted-foreground border-border/50"
                            )}
                          >
                            {t("downloader.allGroups")} ({chapters.length})
                          </button>
                          {availableGroups.map((grp) => {
                            const count = chapters.filter((c) => c.group === grp).length;
                            return (
                              <button
                                key={grp}
                                type="button"
                                onClick={() => {
                                  setActiveGroup(grp);
                                  setVisibleChapterCount(200);
                                }}
                                className={cn(
                                  "px-2.5 py-1 text-xs rounded-md font-medium transition-colors cursor-pointer border",
                                  activeGroup === grp
                                    ? "bg-primary text-primary-foreground border-primary"
                                    : "bg-muted/40 hover:bg-muted text-muted-foreground border-border/50"
                                )}
                              >
                                {grp} ({count})
                              </button>
                            );
                          })}
                        </div>
                      )}
                      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2">
                        {visibleChapters.map((ch) => {
                          const isChecked = selectedChapterIds.has(ch.id);
                          return (
                            <button
                              key={ch.id}
                              type="button"
                              onClick={() => handleToggleChapter(ch.id)}
                              className={cn(
                                "flex items-center justify-between p-2 rounded-lg text-left text-xs border transition-colors cursor-pointer select-none group",
                                isChecked
                                  ? "bg-primary/10 border-primary/40 text-foreground"
                                  : ch.isDownloaded
                                  ? "bg-muted/20 hover:bg-muted/40 border-border/40 text-muted-foreground/80"
                                  : "bg-card hover:bg-muted/50 border-border/60 text-muted-foreground"
                              )}
                            >
                              <span
                                className={cn(
                                  "truncate flex-1 font-medium text-[11px]",
                                  ch.isDownloaded && !isChecked && "text-muted-foreground/80"
                                )}
                                title={ch.title}
                              >
                                {ch.title}
                              </span>
                              {ch.isDownloaded && (
                                <span className="text-[9px] font-mono px-1 py-0.5 rounded bg-muted/70 text-muted-foreground/90 border border-border/40 shrink-0 mr-1.5 leading-none">
                                  {t("downloader.chapterDownloaded")}
                                </span>
                              )}
                              <div
                                className={cn(
                                  "h-3.5 w-3.5 rounded border flex items-center justify-center ml-1.5 shrink-0 transition-colors",
                                  isChecked
                                    ? "bg-primary border-primary text-primary-foreground"
                                    : "border-border/80 group-hover:border-primary/50"
                                )}
                              >
                                {isChecked && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                              </div>
                            </button>
                          );
                        })}
                        {visibleChapterCount < displayedChapters.length && (
                          <div className="col-span-full flex justify-center pt-1">
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              onClick={() => setVisibleChapterCount((count) => count + 200)}
                              className="text-xs"
                            >
                              {t("app.loadMore", { count: displayedChapters.length - visibleChapterCount })}
                            </Button>
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>

                {/* Bottom Action Footer */}
                <div className="flex items-center justify-between px-5 py-3 border-t border-border/50 bg-muted/20">
                  <div className="flex items-center gap-3">
                    <div className="text-xs text-muted-foreground font-medium">
                      {selectedDownloadedCount > 0
                        ? t("downloader.selectedCountWithOverwrite", {
                            selected: selectedChapterIds.size,
                            total: chapters.length,
                            overwriteCount: selectedDownloadedCount,
                          })
                        : t("downloader.selectedCount", {
                            selected: selectedChapterIds.size,
                            total: chapters.length,
                          })}
                    </div>

                    {hasDownloadedChapters && (
                      <>
                        <div className="h-3.5 w-px bg-border/60" />
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={allowOverwrite}
                          onClick={() => setAllowOverwrite((prev) => !prev)}
                          className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground cursor-pointer select-none group transition-colors"
                        >
                          <div
                            className={cn(
                              "h-3.5 w-3.5 rounded border flex items-center justify-center transition-colors shrink-0",
                              allowOverwrite
                                ? "bg-primary border-primary text-primary-foreground"
                                : "border-border/80 group-hover:border-primary/60 bg-background/50"
                            )}
                          >
                            {allowOverwrite && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                          </div>
                          <span>{t("downloader.overwriteExisting")}</span>
                        </button>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={onClose}
                      className="text-xs text-muted-foreground hover:text-foreground"
                    >
                      {t("settings.close")}
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      disabled={selectedChapterIds.size === 0 || isSubmittingDownload}
                      onClick={() => void handleStartDownload()}
                      className="text-xs font-semibold gap-1.5 px-4 cursor-pointer shadow-xs"
                    >
                      {isSubmittingDownload ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Download className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {t("downloader.downloadSelected", {
                          count: selectedChapterIds.size,
                        })}
                      </span>
                    </Button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
