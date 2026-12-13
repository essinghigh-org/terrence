import { createElement, type ComponentProps, type ElementType, type ReactElement, lazy, useState } from "react";
import { isFunction } from "./type-guards";

const reloadMarker = "terrence:chunk-reload";

/**
 * A failed chunk fetch is often a deployment mid-swap. Reload once per
 * session to obtain the fresh manifest. If storage is blocked, surface the
 * error in the normal boundary instead of risking a reload loop.
 */
function requestFreshManifest(): void {
  try {
    if (sessionStorage.getItem(reloadMarker) !== null) return;
    sessionStorage.setItem(reloadMarker, "1");
    window.location.reload();
  } catch {
    // sessionStorage or navigation unavailable.
  }
}

type View = Exclude<ElementType, string>;
const importers = new WeakMap<object, () => Promise<unknown>>();

export async function preloadView(view: unknown): Promise<void> {
  // Speculative imports alone must never trigger navigation on failure.
  if (isFunction(view))
    await importers
      .get(view)?.()
      .catch((): void => undefined);
}

/** Keep the actual props of each named export across the lazy boundary. */
export function lazyView<Name extends string, Module extends Record<Name, View>>(
  importer: () => Promise<Module>,
  name: Name,
): (props: ComponentProps<Module[Name]>) => ReactElement {
  type Component = Module[Name];
  let resolved: Component | undefined;
  let preload: Promise<Component> | undefined;

  const load = async (): Promise<Component> => {
    const component = (await importer())[name];
    if (!isFunction(component)) throw new Error(`View ${name} is missing from its chunk`);
    resolved = component;
    return component;
  };
  const mount = async (): Promise<Component> => {
    try {
      return await (preload ??= load());
    } catch (error: unknown) {
      await new Promise((resolve): void => {
        setTimeout(resolve, 500);
      });
      try {
        return await load();
      } catch {
        requestFreshManifest();
        throw error;
      }
    }
  };

  const ColdView = lazy(async (): Promise<{ default: Component }> => ({ default: await mount() }));

  // A warm view must render synchronously. Suspending again on an already
  // fulfilled import makes React wait to replace the fallback for each
  // nested route. Keep the component identity stable across rerenders.
  function LazyView(props: ComponentProps<Component>): ReactElement {
    const [component] = useState((): Component | typeof ColdView => resolved ?? ColdView);
    return createElement(component, props);
  }
  importers.set(LazyView, async (): Promise<Component> => await (preload ??= load()));
  return LazyView;
}
