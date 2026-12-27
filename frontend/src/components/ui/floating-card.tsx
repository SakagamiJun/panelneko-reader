import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface FloatingCardProps {
  icon?: ReactNode;
  title: ReactNode;
  badge?: ReactNode;
  onClose?: () => void;
  closeAriaLabel?: string;
  durationMs?: number;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
}

export function FloatingCard({
  icon,
  title,
  badge,
  onClose,
  closeAriaLabel,
  durationMs,
  children,
  footer,
  className,
}: FloatingCardProps) {
  const { t } = useTranslation();
  const resolvedCloseLabel = closeAriaLabel ?? t("app.close");
  const [isHovered, setIsHovered] = useState(false);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const timerRef = useRef<number | null>(null);
  const startTimeRef = useRef<number>(0);
  const remainingTimeRef = useRef<number>(durationMs ?? 0);

  // Reset remaining time whenever durationMs changes
  useEffect(() => {
    remainingTimeRef.current = durationMs ?? 0;
  }, [durationMs]);

  useEffect(() => {
    if (!durationMs || durationMs <= 0 || !onCloseRef.current) return;

    if (isHovered) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
        const elapsed = Date.now() - startTimeRef.current;
        remainingTimeRef.current = Math.max(0, remainingTimeRef.current - elapsed);
      }
      return;
    }

    const currentRemaining = remainingTimeRef.current;
    if (currentRemaining <= 0) {
      onCloseRef.current?.();
      return;
    }

    startTimeRef.current = Date.now();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      remainingTimeRef.current = 0;
      onCloseRef.current?.();
    }, currentRemaining);

    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [isHovered, durationMs]);

  return (
    <div
      role="alert"
      aria-live="polite"
      className={cn(
        "pointer-events-auto flex flex-col overflow-hidden rounded-xl border border-border/80 bg-card/95 backdrop-blur-2xl shadow-2xl transition-all duration-200 select-none",
        className
      )}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      <div className="p-4 space-y-3">
        {/* Header */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {icon && <div className="shrink-0">{icon}</div>}
            <span className="text-xs font-bold text-foreground truncate">{title}</span>
            {badge && <div className="shrink-0">{badge}</div>}
          </div>

          {onClose && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={onClose}
              className="h-6 w-6 p-0 rounded-md text-muted-foreground hover:text-foreground shrink-0 cursor-pointer"
              title={resolvedCloseLabel}
              aria-label={resolvedCloseLabel}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>

        {/* Content Body */}
        {children && <div className="text-xs text-muted-foreground">{children}</div>}

        {/* Footer */}
        {footer && (
          <div className="flex items-center justify-end gap-2 pt-1 border-t border-border/40">
            {footer}
          </div>
        )}
      </div>

      {/* GPU-composited CSS countdown line without React interval re-renders */}
      {durationMs !== undefined && durationMs > 0 && (
        <div className="h-0.5 w-full bg-muted/40 overflow-hidden">
          <div
            key={durationMs}
            className="h-full w-full origin-left bg-primary/40"
            style={{
              animationName: "floating-card-countdown",
              animationDuration: `${durationMs}ms`,
              animationTimingFunction: "linear",
              animationFillMode: "forwards",
              animationPlayState: isHovered ? "paused" : "running",
            }}
          />
        </div>
      )}
    </div>
  );
}
