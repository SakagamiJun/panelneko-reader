import { useEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  Check,
  Download,
  Inbox,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Settings2,
  Trash2,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { DownloadProgress, DownloadTask, FollowedUpdateCheckProgress } from "@/lib/contracts";
import { cn } from "@/lib/utils";

export interface DownloadPopoverProps {
  tasks: DownloadTask[];
  progress: DownloadProgress;
  checkProgress?: FollowedUpdateCheckProgress | null;
  onPauseTask?: (id: string) => void;
  onResumeTask?: (id: string) => void;
  onCancelTask?: (id: string) => void;
  onClearCompleted?: () => void;
  onCheckAllUpdates?: () => Promise<number | void>;
  onOpenSettings?: () => void;
  onClose?: () => void;
  className?: string;
}

type TaskStatusFilter = "all" | "active" | "failed" | "paused" | "completed" | "waiting_source";

export function DownloadPopover({
  tasks,
  progress,
  checkProgress,
  onPauseTask,
  onResumeTask,
  onCancelTask,
  onClearCompleted,
  onCheckAllUpdates,
  onOpenSettings,
  onClose,
  className,
}: DownloadPopoverProps) {
  const { t } = useTranslation();
  const [selectedFilter, setSelectedFilter] = useState<TaskStatusFilter>("all");
  const [isLocalChecking, setIsLocalChecking] = useState(false);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [updateFeedback, setUpdateFeedback] = useState<{
    type: "success" | "none" | "error";
    count?: number;
  } | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = null;
      }
    };
  }, []);

  const isCheckingUpdates = Boolean(checkProgress?.checking || isLocalChecking);

  const activeTasks = tasks.filter(
    (it) => it.status === "downloading" || it.status === "pending"
  );
  const failedTasks = tasks.filter((it) => it.status === "failed");
  const pausedTasks = tasks.filter((it) => it.status === "paused");
  const completedTasks = tasks.filter((it) => it.status === "completed");
  const waitingSourceTasks = tasks.filter((it) => it.status === "waiting_source");

  const activeCount = progress.activeTasks ?? activeTasks.length;
  const statusCounts: Record<TaskStatusFilter, number> = {
    all: tasks.length,
    active: activeTasks.length,
    failed: failedTasks.length,
    paused: pausedTasks.length,
    completed: completedTasks.length,
    waiting_source: waitingSourceTasks.length,
  };

  // Derived active filter: automatically reset to "all" when the filtered bucket becomes empty
  const activeFilter: TaskStatusFilter =
    selectedFilter !== "all" && statusCounts[selectedFilter] === 0 ? "all" : selectedFilter;

  const filteredTasks =
    activeFilter === "all"
      ? tasks
      : activeFilter === "active"
      ? activeTasks
      : activeFilter === "failed"
      ? failedTasks
      : activeFilter === "paused"
      ? pausedTasks
      : activeFilter === "completed"
      ? completedTasks
      : waitingSourceTasks;

  const hasFinished = completedTasks.length > 0 || failedTasks.length > 0;
  const showRetryAllFailed =
    Boolean(onResumeTask) &&
    failedTasks.length > 0 &&
    (activeFilter === "all" || activeFilter === "failed");
  const showResumeAllPaused =
    Boolean(onResumeTask) &&
    pausedTasks.length > 0 &&
    (activeFilter === "all" || activeFilter === "paused");

  const virtualizer = useVirtualizer({
    count: filteredTasks.length,
    getScrollElement: () => scrollEl,
    estimateSize: () => 74,
    overscan: 6,
  });

  const handleToggleFilter = (filter: TaskStatusFilter) => {
    if (filter !== "all" && statusCounts[filter] === 0) return;
    setSelectedFilter((prev) => (prev === filter ? "all" : filter));
  };

  const handleRetryAllFailed = () => {
    if (!onResumeTask) return;
    for (const task of failedTasks) {
      onResumeTask(task.id);
    }
  };

  const handleResumeAllPaused = () => {
    if (!onResumeTask) return;
    for (const task of pausedTasks) {
      onResumeTask(task.id);
    }
  };

  const handleCheckUpdates = async () => {
    if (isCheckingUpdates || !onCheckAllUpdates) return;
    setIsLocalChecking(true);
    setUpdateFeedback(null);
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    try {
      const res = await onCheckAllUpdates();
      const count = typeof res === "number" ? res : 0;
      if (count > 0) {
        setUpdateFeedback({ type: "success", count });
      } else {
        setUpdateFeedback({ type: "none" });
      }
    } catch (err) {
      console.warn("Failed to check followed manga updates:", err);
      setUpdateFeedback({ type: "error" });
    } finally {
      setIsLocalChecking(false);
      feedbackTimerRef.current = window.setTimeout(() => {
        feedbackTimerRef.current = null;
        setUpdateFeedback(null);
      }, 4000);
    }
  };

  const checkingProgressText =
    checkProgress && checkProgress.total > 0
      ? t("downloader.checkingFollowedUpdatesProgress", {
          current: checkProgress.current,
          total: checkProgress.total,
        })
      : t("downloader.checkingFollowedUpdates");

  return (
    <div
      role="region"
      aria-label={t("downloader.managerTitle")}
      className={cn(
        "flex flex-col w-[460px] sm:w-[480px] max-w-[calc(100vw-2rem)] rounded-xl border border-border/80 bg-card/95 backdrop-blur-2xl shadow-2xl overflow-hidden select-none animate-in fade-in-0 zoom-in-95",
        className
      )}
    >
      {/* Header */}
      <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-border/40 bg-muted/20 gap-2">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <Download className="h-3.5 w-3.5 text-primary shrink-0" />
          <span className="text-xs font-bold text-foreground truncate">
            {t("downloader.managerTitle")}
          </span>
          {tasks.length === 0 && (
            <Badge
              tone="neutral"
              className="font-mono text-[10px] shrink-0 whitespace-nowrap"
            >
              {t("downloader.idleBadge")}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {onCheckAllUpdates && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={isCheckingUpdates}
              onClick={() => void handleCheckUpdates()}
              className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground gap-1.5 cursor-pointer shrink-0 whitespace-nowrap"
              title={isCheckingUpdates ? checkingProgressText : t("downloader.checkFollowedUpdates")}
            >
              <RefreshCw className={cn("h-3 w-3", isCheckingUpdates && "animate-spin")} />
              <span>
                {isCheckingUpdates ? checkingProgressText : t("downloader.checkFollowedUpdates")}
              </span>
            </Button>
          )}

          {showRetryAllFailed && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={handleRetryAllFailed}
              className="h-6 px-1.5 text-[11px] text-danger hover:text-danger hover:bg-danger/10 gap-1 cursor-pointer shrink-0 whitespace-nowrap"
              title={t("downloader.retryAllFailed")}
            >
              <RotateCcw className="h-3 w-3" />
              <span>{t("downloader.retryAllFailed")}</span>
            </Button>
          )}

          {showResumeAllPaused && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={handleResumeAllPaused}
              className="h-6 px-1.5 text-[11px] text-amber-500 hover:text-amber-500 hover:bg-amber-500/10 gap-1 cursor-pointer shrink-0 whitespace-nowrap"
              title={t("downloader.resumeAllPaused")}
            >
              <Play className="h-3 w-3" />
              <span>{t("downloader.resumeAllPaused")}</span>
            </Button>
          )}

          {hasFinished && onClearCompleted && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={onClearCompleted}
              className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground gap-1 cursor-pointer shrink-0 whitespace-nowrap"
              title={t("downloader.clearCompleted")}
            >
              <Trash2 className="h-3 w-3" />
              <span>{t("downloader.clear")}</span>
            </Button>
          )}

          {onClose && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={onClose}
              className="h-6 w-6 p-0 text-muted-foreground hover:text-foreground cursor-pointer shrink-0"
              title={t("downloader.collapse")}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>

      {/* Status Summary & Filter Pills */}
      {tasks.length > 0 && (
        <div className="flex items-center gap-1 px-3 py-1.5 border-b border-border/30 bg-muted/10 flex-wrap">
          {(
            [
              {
                key: "all" as const,
                label: t("downloader.filterAll"),
                count: statusCounts.all,
                activeCls: "bg-foreground/10 text-foreground border-foreground/25",
                idleCls: "text-muted-foreground hover:text-foreground hover:bg-muted/60",
              },
              {
                key: "active" as const,
                label: t("downloader.filterActive"),
                count: statusCounts.active,
                activeCls: "bg-primary/15 text-primary border-primary/40",
                idleCls: "text-primary/80 hover:bg-primary/10",
              },
              {
                key: "failed" as const,
                label: t("downloader.filterFailed"),
                count: statusCounts.failed,
                activeCls: "bg-danger/15 text-danger border-danger/40",
                idleCls: "text-danger/80 hover:bg-danger/10",
              },
              {
                key: "paused" as const,
                label: t("downloader.filterPaused"),
                count: statusCounts.paused,
                activeCls: "bg-amber-500/15 text-amber-500 border-amber-500/40",
                idleCls: "text-amber-500/80 hover:bg-amber-500/10",
              },
              {
                key: "completed" as const,
                label: t("downloader.filterCompleted"),
                count: statusCounts.completed,
                activeCls: "bg-emerald-500/15 text-emerald-500 border-emerald-500/40",
                idleCls: "text-emerald-500/80 hover:bg-emerald-500/10",
              },
              ...(statusCounts.waiting_source > 0
                ? [
                    {
                      key: "waiting_source" as const,
                      label: t("downloader.filterWaitingSource"),
                      count: statusCounts.waiting_source,
                      activeCls: "bg-sky-500/15 text-sky-500 border-sky-500/40",
                      idleCls: "text-sky-500/80 hover:bg-sky-500/10",
                    },
                  ]
                : []),
            ] as const
          ).map((item) => {
            const isSelected = activeFilter === item.key;
            const isEmpty = item.key !== "all" && item.count === 0;
            return (
              <button
                key={item.key}
                type="button"
                disabled={isEmpty}
                aria-pressed={isSelected}
                onClick={() => handleToggleFilter(item.key)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition-colors whitespace-nowrap",
                  isSelected
                    ? item.activeCls
                    : isEmpty
                    ? "border-transparent text-muted-foreground/45 cursor-default"
                    : cn("border-border/40 bg-background/40 cursor-pointer", item.idleCls)
                )}
              >
                <span>{item.label}</span>
                <span className="font-mono tabular-nums">{item.count}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Inline Feedback Banner */}
      {updateFeedback && (
        <div
          className={cn(
            "flex items-center gap-2 px-3 py-1.5 text-[11px] border-b animate-in fade-in-50",
            updateFeedback.type === "success" &&
              "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20",
            updateFeedback.type === "none" &&
              "bg-muted/40 text-muted-foreground border-border/40",
            updateFeedback.type === "error" &&
              "bg-danger/10 text-danger border-danger/20"
          )}
        >
          {updateFeedback.type === "success" && <Check className="h-3.5 w-3.5 shrink-0" />}
          {updateFeedback.type === "none" && <Inbox className="h-3.5 w-3.5 shrink-0" />}
          {updateFeedback.type === "error" && <AlertCircle className="h-3.5 w-3.5 shrink-0" />}
          <span className="truncate">
            {updateFeedback.type === "success"
              ? t("downloader.foundFollowedUpdates", { count: updateFeedback.count })
              : updateFeedback.type === "none"
              ? t("downloader.noFollowedUpdates")
              : t("downloader.checkFollowedUpdatesFailed")}
          </span>
        </div>
      )}

      {/* Global Speed & Progress Summary (when downloading) */}
      {activeCount > 0 && (
        <div className="px-3.5 py-2 border-b border-border/30 bg-muted/10 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] font-mono text-muted-foreground">
            <span>
              {progress.downloadedPages}/{progress.totalPages} {t("downloader.pages")}
            </span>
            {progress.speedFormatted && (
              <span className="text-primary font-semibold">{progress.speedFormatted}</span>
            )}
          </div>
          <div className="h-1 w-full bg-muted/60 rounded-full overflow-hidden">
            <div
              className="h-full bg-primary transition-all duration-200 ease-out"
              style={{
                width: `${
                  progress.totalPages > 0
                    ? Math.round((progress.downloadedPages / progress.totalPages) * 100)
                    : 0
                }%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Tasks List */}
      {tasks.length > 0 ? (
        <div ref={setScrollEl} className="max-h-[440px] overflow-y-auto p-2.5">
          <div className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const task = filteredTasks[virtualRow.index];
              if (!task) return null;
              const pct =
                task.totalPages > 0
                  ? Math.round((task.downloadedPages / task.totalPages) * 100)
                  : 0;
              const isDownloading = task.status === "downloading";
              const isPaused = task.status === "paused";
              const isWaitingSource = task.status === "waiting_source";
              const isCompleted = task.status === "completed";
              const isFailed = task.status === "failed";

              return (
                <div
                  key={task.id}
                  data-index={virtualRow.index}
                  ref={virtualizer.measureElement}
                  className={cn(
                    "absolute left-0 top-0 w-full space-y-1.5 pb-2",
                    virtualRow.index > 0 && "border-t border-border/20 pt-2"
                  )}
                  style={{ transform: `translateY(${virtualRow.start}px)` }}
                >
                  {/* Title & Status */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[10px] font-mono text-muted-foreground uppercase px-1 rounded bg-muted/60 border border-border/40 shrink-0">
                          {task.source}
                        </span>
                        <span
                          className="text-xs font-semibold text-foreground truncate"
                          title={task.mangaTitle}
                        >
                          {task.mangaTitle}
                        </span>
                      </div>
                      <p
                        className="text-[11px] text-muted-foreground truncate"
                        title={task.chapterTitle}
                      >
                        {task.chapterTitle}
                      </p>
                    </div>

                    <span
                      className={cn(
                        "text-[10px] font-mono px-1.5 py-0.5 rounded shrink-0",
                        isDownloading && "text-primary bg-primary/10 font-semibold",
                        isPaused && "text-amber-500 bg-amber-500/10",
                        isWaitingSource && "text-sky-500 bg-sky-500/10",
                        isCompleted && "text-emerald-500 bg-emerald-500/10",
                        isFailed && "text-danger bg-danger/10"
                      )}
                    >
                      {isDownloading
                        ? t("downloader.statusDownloading")
                        : isPaused
                        ? t("downloader.statusPaused")
                        : isWaitingSource
                        ? t("downloader.statusWaitingSource")
                        : isCompleted
                        ? t("downloader.statusCompleted")
                        : isFailed
                        ? t("downloader.statusFailed")
                        : t("downloader.statusPending")}
                    </span>
                  </div>

                  {/* Task Progress Bar */}
                  <div className="h-1 w-full bg-muted/60 rounded-full overflow-hidden">
                    <div
                      className={cn(
                        "h-full transition-all duration-150 ease-out",
                        isDownloading
                          ? "bg-primary"
                          : isCompleted
                          ? "bg-emerald-500"
                          : isFailed
                          ? "bg-danger"
                          : "bg-muted-foreground/40"
                      )}
                      style={{ width: `${pct}%` }}
                    />
                  </div>

                  {/* Stats & Actions */}
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <div className="flex items-center gap-1.5 font-mono">
                      <span>
                        {task.downloadedPages}/{task.totalPages} {t("downloader.pages")}
                      </span>
                      {task.speed && isDownloading && (
                        <>
                          <span>·</span>
                          <span className="text-foreground/80">{task.speed}</span>
                        </>
                      )}
                      {task.errorMessage && (
                        <span
                          className="text-danger truncate max-w-[140px]"
                          title={task.errorMessage}
                        >
                          {task.errorMessage}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {isDownloading && onPauseTask && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => onPauseTask(task.id)}
                          className="h-5 w-5 p-0 text-muted-foreground hover:text-foreground cursor-pointer"
                          title={t("downloader.pause")}
                        >
                          <Pause className="h-2.5 w-2.5" />
                        </Button>
                      )}

                      {isPaused && onResumeTask && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => onResumeTask(task.id)}
                          className="h-5 w-5 p-0 text-muted-foreground hover:text-foreground cursor-pointer"
                          title={t("downloader.resume")}
                        >
                          <Play className="h-2.5 w-2.5" />
                        </Button>
                      )}

                      {(isFailed || isWaitingSource) && onResumeTask && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => onResumeTask(task.id)}
                          className="h-5 w-5 p-0 text-muted-foreground hover:text-foreground cursor-pointer"
                          title={t("downloader.retry")}
                        >
                          <RotateCcw className="h-2.5 w-2.5" />
                        </Button>
                      )}

                      {onCancelTask && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => onCancelTask(task.id)}
                          className="h-5 w-5 p-0 text-muted-foreground hover:text-danger cursor-pointer"
                          title={t("downloader.cancel")}
                        >
                          <X className="h-2.5 w-2.5" />
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center p-6 text-center space-y-2 text-muted-foreground">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-muted/40 border border-border/40">
            <Inbox className="h-4 w-4 opacity-60" />
          </div>
          <div className="space-y-0.5">
            <p className="text-xs font-medium text-foreground">{t("downloader.noTasks")}</p>
            <p className="text-[11px] text-muted-foreground/80">{t("downloader.noTasksHint")}</p>
          </div>
        </div>
      )}

      {/* Footer */}
      {onOpenSettings && (
        <div className="flex items-center justify-between px-3 py-2 border-t border-border/40 bg-muted/10 text-[11px]">
          <span className="text-muted-foreground/70 font-mono text-[10px]">{t("app.title")}</span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={onOpenSettings}
            className="h-5 px-1.5 text-[11px] text-muted-foreground hover:text-foreground gap-1 cursor-pointer"
          >
            <Settings2 className="h-3 w-3" />
            <span>{t("downloader.openDownloadSettings")}</span>
          </Button>
        </div>
      )}
    </div>
  );
}
