import { Button } from "./ui/button";

export function PageControls({
  page,
  pages,
  onPage,
  disabled = false,
}: Readonly<{
  page: number;
  pages: number;
  onPage: (page: number) => void;
  disabled?: boolean;
}>): React.JSX.Element | null {
  if (pages <= 1) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3">
      <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
        Page {page} of {pages}
      </span>
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || page <= 1}
          onClick={(): void => {
            onPage(page - 1);
          }}
        >
          Previous
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || page >= pages}
          onClick={(): void => {
            onPage(page + 1);
          }}
        >
          Next
        </Button>
      </div>
    </div>
  );
}
