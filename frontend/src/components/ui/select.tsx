import type * as React from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

function Select({
  children,
  value,
  onValueChange,
  onChange,
  defaultValue,
  className,
  wrapperClassName,
  id,
  ...props
}: Readonly<
  Omit<React.ComponentProps<"select">, "value" | "defaultValue"> & {
    wrapperClassName?: string;
    value?: string;
    defaultValue?: string;
    onValueChange?: (value: string) => void;
    children?: React.ReactNode;
  }
>): React.JSX.Element {
  const singleLine = props.multiple !== true && (props.size ?? 1) <= 1;
  const control = (
    <select
      id={id}
      data-slot="select"
      value={value}
      defaultValue={defaultValue}
      onChange={(event: React.ChangeEvent<HTMLSelectElement>): void => {
        onChange?.(event);
        onValueChange?.(event.target.value);
      }}
      className={cn(
        "peer block h-10 w-full min-w-0 rounded-md border border-input bg-card px-3 py-1.5 text-base text-foreground shadow-[0_1px_2px_hsl(var(--foreground)/.04)] sm:text-sm transition-colors outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/15 disabled:pointer-events-none aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive/30 disabled:cursor-not-allowed disabled:opacity-50",
        singleLine && "appearance-none text-ellipsis pe-9 forced-colors:appearance-auto forced-colors:pe-3",
        className,
      )}
      {...props}
    >
      {children}
    </select>
  );
  if (!singleLine) return control;
  return (
    <span className={cn("relative block w-full min-w-0", wrapperClassName)}>
      {control}
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute end-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground peer-disabled:opacity-50 forced-colors:hidden"
      />
    </span>
  );
}

function SelectItem({ value, children }: Readonly<{ value: string; children?: React.ReactNode }>): React.JSX.Element {
  return <option value={value}>{children}</option>;
}

export { Select, SelectItem };
