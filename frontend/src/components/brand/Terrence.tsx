import { cn } from "@/lib/utils";

/** The surrounding link or dialog supplies its accessible name. */
export function TerrenceLogo({ className }: Readonly<{ className?: string }>): React.JSX.Element {
  return (
    <span className={cn("strata-logo", className)} aria-hidden="true">
      <img src="/brand/mark.svg" alt="" width={30} height={30} />
      <span>Terrence</span>
    </span>
  );
}

export function StrataLandscape({ className }: Readonly<{ className?: string }>): React.JSX.Element {
  return (
    <img
      className={cn("strata-landscape", className)}
      src="/brand/scene.svg"
      alt=""
      width={560}
      height={420}
      aria-hidden="true"
    />
  );
}

/** A small contour detail for first-use guidance, separate from status icons. */
export function StrataContours({ className }: Readonly<{ className?: string }>): React.JSX.Element {
  return <span className={cn("strata-contours", className)} aria-hidden="true" />;
}
