// A component that draws again only when one of its props changed (by identity), like React's memo.
// Preact keeps memo in preact/compat, which would bring the rest of compat along; this is the few lines needed.
// The year grid is the big one: without it, every tick of a clock in the header redrew a whole year.
import { createElement, type ComponentType, type FunctionComponent } from "preact";

function differs(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  for (const k in a) if (!(k in b)) return true;
  for (const k in b) if (a[k] !== b[k]) return true;
  return false;
}

export function memo<P extends object>(c: FunctionComponent<P>): ComponentType<P> {
  function Memoed(this: { props: P; shouldComponentUpdate?: (next: P) => boolean }, props: P) {
    this.shouldComponentUpdate = (next: P) => differs(this.props as Record<string, unknown>, next as Record<string, unknown>);
    return createElement(c as FunctionComponent<P>, props);
  }
  (Memoed as unknown as { prototype: { isReactComponent: boolean } }).prototype.isReactComponent = true;
  return Memoed as unknown as ComponentType<P>;
}
