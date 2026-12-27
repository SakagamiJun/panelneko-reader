import * as React from "react";
import { cn } from "@/lib/utils";

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: string;
  icon?: React.ReactNode;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string = string> {
  value: T;
  onChange: (value: T) => void;
  options: SegmentedOption<T>[];
  size?: "sm" | "md";
  className?: string;
  disabled?: boolean;
}

export function SegmentedControl<T extends string = string>({
  value,
  onChange,
  options,
  size = "md",
  className,
  disabled = false,
}: SegmentedControlProps<T>) {
  const isSm = size === "sm";
  const buttonRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  const enabledIndices = options
    .map((opt, idx) => (disabled || opt.disabled ? -1 : idx))
    .filter((idx) => idx >= 0);

  const selectedIndex = options.findIndex((opt) => opt.value === value);
  const focusableIndex =
    selectedIndex >= 0 && enabledIndices.includes(selectedIndex)
      ? selectedIndex
      : enabledIndices[0] ?? -1;

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, currentIdx: number) => {
    if (enabledIndices.length <= 1) return;

    const currentPos = enabledIndices.indexOf(currentIdx);
    if (currentPos < 0) return;

    let targetPos: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      targetPos = (currentPos + 1) % enabledIndices.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      targetPos = (currentPos - 1 + enabledIndices.length) % enabledIndices.length;
    } else if (event.key === "Home") {
      targetPos = 0;
    } else if (event.key === "End") {
      targetPos = enabledIndices.length - 1;
    }

    if (targetPos === null) return;
    event.preventDefault();
    const targetIdx = enabledIndices[targetPos];
    const targetOpt = options[targetIdx];
    buttonRefs.current[targetIdx]?.focus();
    if (targetOpt && targetOpt.value !== value) {
      onChange(targetOpt.value);
    }
  };

  return (
    <div
      role="radiogroup"
      className={cn(
        "inline-flex items-center rounded-lg border border-border/70 bg-muted/40 p-0.5 select-none backdrop-blur-sm",
        disabled && "opacity-50 pointer-events-none",
        className
      )}
    >
      {options.map((opt, idx) => {
        const isSelected = opt.value === value;
        const isOptionDisabled = disabled || opt.disabled;

        return (
          <button
            key={opt.value}
            ref={(el) => {
              buttonRefs.current[idx] = el;
            }}
            type="button"
            role="radio"
            aria-checked={isSelected}
            tabIndex={idx === focusableIndex ? 0 : -1}
            disabled={isOptionDisabled}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            onClick={() => {
              if (!isOptionDisabled && opt.value !== value) {
                onChange(opt.value);
              }
            }}
            className={cn(
              "relative flex items-center justify-center gap-1.5 rounded-md font-medium transition-all duration-150 outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
              isSm ? "h-6 px-2 text-[11px]" : "h-7 px-2.5 text-xs",
              isSelected
                ? "bg-card text-foreground shadow-[0_1px_3px_rgba(0,0,0,0.1)] font-semibold border border-border/50"
                : "text-muted-foreground hover:text-foreground hover:bg-muted/30",
              isOptionDisabled && "cursor-not-allowed opacity-40"
            )}
          >
            {opt.icon && <span className="shrink-0">{opt.icon}</span>}
            <span className="truncate">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}
