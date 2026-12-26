import { sameSubject, toRoute, type Action, type AtlasState } from "./atlas-state";
import { formatHash, parseHash } from "./router";
import type { Store } from "./store";
/**
 * Whether Back should undo a change: leaving one place or journey for another
 * or for none, and returning to the world. Everything else replaces the entry.
 */
const navigates = (state: AtlasState, previous: AtlasState, action: Action) =>
  action.type !== "route" && (action.type === "reset" || !sameSubject(state.subject, previous.subject));
/**
 * Keeps the hash equal to the state's route. The page reads it once at start
 * (the caller dispatches the first route) and again whenever the hash changes
 * under it; a link to an alias becomes its canonical form in place.
 */
export function bindUrl(store: Store): () => void {
  const write = (method: "push" | "replace") => {
    const hash = formatHash(toRoute(store.getState()));
    if (hash === location.hash) return;
    const url = location.pathname + location.search + hash;
    if (method === "push") history.pushState(null, "", url);
    else history.replaceState(null, "", url);
  };
  const unsubscribe = store.subscribe((state, previous, action) =>
    write(navigates(state, previous, action) ? "push" : "replace"),
  );
  const route = () => store.dispatch({ type: "route", route: parseHash(location.hash) });
  window.addEventListener("hashchange", route);
  return () => {
    unsubscribe();
    window.removeEventListener("hashchange", route);
  };
}
