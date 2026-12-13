import type { ReactNode } from "react";
import { cn } from "@/shared/lib/cn";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  ariaLabel?: string;
  icon?: ReactNode;
}

export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  label,
  className
}: {
  value: T;
  onValueChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  label: string;
  className?: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cn(
        "inline-flex max-w-full flex-wrap items-center gap-1 rounded-control border border-line bg-soft/75 p-1 backdrop-blur-sm",
        className
      )}
    >
      {options.map((option, index) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={option.ariaLabel}
            tabIndex={active ? 0 : -1}
            onKeyDown={(event) => {
              const last = options.length - 1;
              let target: number;
              switch (event.key) {
                case "ArrowRight":
                case "ArrowDown": target = index === last ? 0 : index + 1; break;
                case "ArrowLeft":
                case "ArrowUp": target = index === 0 ? last : index - 1; break;
                case "Home": target = 0; break;
                case "End": target = last; break;
                default: return;
              }
              event.preventDefault();
              event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[target]?.focus();
              onValueChange(options[target].value);
            }}
            onClick={() => onValueChange(option.value)}
            className={cn(
              "relative inline-flex h-8 max-compact:h-11 [@media(pointer:coarse)]:min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-[7px] px-3 whitespace-nowrap text-[13px] font-medium select-none",
              "transition-colors duration-120 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
              active ? "text-text" : "text-muted hover:text-text"
            )}
          >
            <span aria-hidden="true" className={cn(
              "dl-segment-face absolute inset-0 rounded-[7px] border border-line bg-surface shadow-xs",
              !active && "opacity-0"
            )} />
            <span className="relative z-10 inline-flex items-center gap-1.5">
              {option.icon}
              <span>{option.label}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
