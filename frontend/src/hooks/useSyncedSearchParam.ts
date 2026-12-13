import { useCallback, useLayoutEffect, useState } from "react";
import { NavigationType, useLocation, useNavigationType, useSearchParams } from "react-router-dom";

const FILTER_DELAY_MS = 300;

type FilterEdit = Readonly<{
  deadline: number;
  value: string;
  param: string | undefined;
  previous: string | null;
  pathname: string;
  key: string;
}>;

/**
 * Show edits immediately and publish the settled value to the URL.
 * With no parameter name the filter stays local to the view.
 */
export function useSyncedSearchParam(
  paramName: string | undefined,
  initialValue: string,
): [string, (next: string) => void] {
  const [params, setParams] = useSearchParams();
  const { key, pathname } = useLocation();
  const navigation = useNavigationType();
  const current = paramName === undefined ? null : params.get(paramName);
  const [edit, setEdit] = useState<FilterEdit | null>(null);
  const setFilter = useCallback(
    (value: string): void => {
      if (paramName !== undefined && current === (value === "" ? null : value)) setEdit(null);
      else
        setEdit({
          value,
          param: paramName,
          previous: current,
          pathname,
          key,
          deadline: performance.now() + FILTER_DELAY_MS,
        });
    },
    [current, key, paramName, pathname],
  );

  // A history traversal owns its whole query, even if this parameter happens
  // to match. An unrelated same-page replacement can keep an in-flight edit.
  const active =
    edit !== null &&
    edit.param === paramName &&
    (paramName === undefined ||
      (edit.previous === current &&
        edit.pathname === pathname &&
        (edit.key === key || navigation === NavigationType.Replace)));

  if (edit !== null && !active) setEdit(null);

  useLayoutEffect((): (() => void) | undefined => {
    if (!active || paramName === undefined) return undefined;
    // Rebuild against the latest query without restarting the debounce period.
    const timer = window.setTimeout(
      (): void => {
        const next = new URLSearchParams(params);
        if (edit.value === "") next.delete(paramName);
        else next.set(paramName, edit.value);
        setParams(next, { replace: true });
      },
      Math.max(0, edit.deadline - performance.now()),
    );
    return (): void => {
      window.clearTimeout(timer);
    };
  }, [active, edit, paramName, params, setParams]);

  return [active ? edit.value : (current ?? initialValue), setFilter];
}
