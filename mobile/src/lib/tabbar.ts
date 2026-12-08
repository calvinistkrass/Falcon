// Untere Leiste (Start, Browser, Lesezeichen …): im Browser mit offener Website eingeklappt, damit die Seite mehr Platz
// hat. Ein Griff über den Browser-Knöpfen klappt sie wieder auf (seit 2.8.1, Wunsch aus den Fehlermeldungen).
import { useSyncExternalStore } from 'react';

let collapsed = false;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const get = () => collapsed;

export const useTabBarCollapsed = () => useSyncExternalStore(subscribe, get, get);
export function collapseTabBar(on: boolean) {
  if (on === collapsed) return;
  collapsed = on;
  listeners.forEach((fn) => fn());
}
