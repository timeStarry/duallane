import { Switch as RadixSwitch } from "radix-ui";
import { cn } from "@/shared/lib/cn";

export function Switch({
  checked,
  onCheckedChange,
  disabled,
  label,
  className
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
  className?: string;
}) {
  return (
    <RadixSwitch.Root
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={label}
      className={cn(
        "inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent p-0",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
        "disabled:pointer-events-none disabled:opacity-45",
        className
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "dl-switch-track relative block h-[26px] w-11 shrink-0 rounded-full",
          checked ? "bg-accent" : "bg-control/75"
        )}
      >
        <RadixSwitch.Thumb
          className={cn(
            "dl-switch-thumb absolute start-[3px] top-[3px] block size-5 rounded-full shadow-sm",
            checked ? "translate-x-[18px] bg-on-accent rtl:-translate-x-[18px]" : "translate-x-0 bg-white"
          )}
        />
      </span>
    </RadixSwitch.Root>
  );
}
