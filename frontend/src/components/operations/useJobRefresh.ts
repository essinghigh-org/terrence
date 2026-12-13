import { useEffect } from "react";

/** Schedule one read after a settled response, never a background polling loop. */
export function useJobRefresh(active: boolean, checkedAt: number | null, reload: () => void, delay: number): void {
  useEffect((): (() => void) | undefined => {
    if (!active || checkedAt === null) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (): void => {
      clearTimeout(timer);
      if (!document.hidden) timer = setTimeout(reload, Math.max(0, checkedAt + delay - Date.now()));
    };
    document.addEventListener("visibilitychange", schedule);
    schedule();
    return (): void => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [active, checkedAt, delay, reload]);
}
