import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { toast } from "./ui/toast";

type NextPage<T> = Readonly<{ url: string; merge: (before: T, page: T) => T }>;

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error("The request failed. Try again.");
}

/** Keep the latest read for this mounted section. A slow retry must never replace a later edit. */
export function useRead<T>(
  endpoint: string,
  read: (url: string, signal: Readonly<AbortSignal>) => Promise<T>,
): {
  value: T | null;
  setValue: Dispatch<SetStateAction<T | null>>;
  error: Error | null;
  loading: boolean;
  refresh: (next?: NextPage<T>) => Promise<void>;
} {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const active = useRef<AbortController | null>(null);
  const refresh = useCallback(
    async (next?: NextPage<T>): Promise<void> => {
      active.current?.abort();
      const controller = new AbortController();
      active.current = controller;
      setLoading(true);
      setError(null);
      try {
        const result = await read(next?.url ?? endpoint, controller.signal);
        if (!controller.signal.aborted)
          setValue((before): T => (before !== null && next !== undefined ? next.merge(before, result) : result));
      } catch (caught: unknown) {
        if (!controller.signal.aborted) setError(asError(caught));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [endpoint, read],
  );
  useEffect(() => {
    void refresh();
    return (): void => {
      active.current?.abort();
    };
  }, [refresh]);
  return { value, setValue, error, loading, refresh };
}

export function useSave(): {
  saving: boolean;
  error: Error | null;
  clearError: () => void;
  save: <T>(request: () => Promise<T>, onSuccess: (value: T) => void, title: string) => Promise<void>;
} {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  async function save<T>(request: () => Promise<T>, onSuccess: (value: T) => void, title: string): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const value = await request();
      if (!mounted.current) return;
      onSuccess(value);
      toast.add({ title, type: "success" });
    } catch (caught: unknown) {
      setError(asError(caught));
    } finally {
      setSaving(false);
    }
  }
  return {
    saving,
    error,
    save,
    clearError: (): void => {
      setError(null);
    },
  };
}
