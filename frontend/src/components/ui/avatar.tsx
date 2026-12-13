import type { JSX } from "react";
import { Avatar } from "@base-ui/react/avatar";
import { UserRound } from "lucide-react";
import { useGravatarEnabled } from "../SitePresentation";
import { cn } from "../../lib/utils";

type UserAvatarProps = Readonly<{
  name: string;
  src: string | null | undefined;
  className?: string;
  compact?: boolean;
  vcs?: boolean;
}>;

// Use two Latin letters where they fit. A single wider glyph fits the smallest
// run rows. Fall back to the icon for punctuation or a name without letters.
function initials(name: string, compact: boolean): string {
  const text = name.trim().normalize().toUpperCase();
  const pattern = compact ? /^[\p{L}\p{N}]/u : /^(?:[A-Z0-9]{2}|[\p{L}\p{N}])/u;
  return pattern.exec(text)?.[0] ?? "";
}

/** Decorative. Each caller already names the person in text or a control label. */
export function UserAvatar({ name, src, className, compact = false, vcs = false }: UserAvatarProps): JSX.Element {
  const enabled = useGravatarEnabled();
  const label = initials(name, compact);
  return (
    <Avatar.Root
      aria-hidden="true"
      data-slot="avatar"
      className={cn(
        "relative flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted text-xs leading-none font-semibold text-muted-foreground select-none after:absolute after:inset-0 after:rounded-full after:border after:border-border after:mix-blend-darken dark:after:mix-blend-lighten",
        className,
      )}
    >
      {(enabled || vcs) && src !== null && src !== undefined && src !== "" && (
        <Avatar.Image key={src} data-slot="avatar-image" src={src} alt="" className="size-full object-cover" />
      )}
      <Avatar.Fallback data-slot="avatar-fallback" className="flex size-full items-center justify-center">
        {label !== "" ? label : <UserRound className="size-1/2" />}
      </Avatar.Fallback>
    </Avatar.Root>
  );
}
