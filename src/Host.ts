import { Context, Effect, Layer, PubSub, type Scope } from 'effect';
import { Renderer } from 'effect/ui';
import { Html } from 'effect/ui/html';

// Mutable nodes of the in-memory tree; never cross a boundary, so no Schema.
interface Element {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly children: Array<Node>;
  parent: Element | undefined;
  events:
    | { readonly handlers: Record<string, unknown>; readonly dispatch: Renderer.Dispatch }
    | undefined;
}
interface Text {
  text: string;
  parent: Element | undefined;
}
type Node = Element | Text;

const isElement = (node: Node): node is Element => 'tag' in node;

/** A size in pixels. */
export interface Size {
  readonly width: number;
  readonly height: number;
}

/** A surface to draw: its HTML and the size of its image. */
export interface Markup {
  readonly surface: string;
  readonly html: string;
  readonly size: Size;
}

/** What a flush changed: the surfaces to draw again and the ones that are gone. */
export interface Batch {
  readonly drawn: ReadonlyArray<Markup>;
  readonly removed: ReadonlyArray<string>;
}

/** How the host finds surfaces in the tree and sizes them. */
export interface HostOptions {
  /** The attribute naming a surface. Default `data-surface`. */
  readonly attribute?: string | undefined;
  /** The size of a surface without `data-width`/`data-height`, and of the root surface. */
  readonly width: number;
  readonly height: number;
  /** A size by surface name, for surfaces without `data-width`/`data-height`. */
  readonly size?: ((surface: string) => Size | undefined) | undefined;
  /** The name of the root surface, drawn when no element is marked. Default `root`. */
  readonly root?: string | undefined;
}

const escape = (text: string) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const empty = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);

/** A node as HTML markup, as a browser would read it. */
const html = (node: Node): string => {
  if (!isElement(node)) return escape(node.text);
  let out = `<${node.tag}`;
  for (const name in node.attrs) out += ` ${name}="${escape(node.attrs[name] as string)}"`;
  if (empty.has(node.tag)) return `${out}>`;
  out += '>';
  for (const child of node.children) out += html(child);
  return `${out}</${node.tag}>`;
};

const detach = (node: Node) => {
  const parent = node.parent;
  if (!parent) return;
  parent.children.splice(parent.children.indexOf(node), 1);
  node.parent = undefined;
};

/**
 * An effect/ui host without a screen of its own: it keeps the tree in
 * memory. The renderer calls it only for real changes, so each change marks
 * the surface it lands on, and after every flush the host publishes just the
 * surfaces that changed, as one batch, for the painter to rasterise. Input is
 * fired at a surface like a click in a browser: the innermost handler wins.
 */
export class SurfaceHost extends Context.Service<
  SurfaceHost,
  {
    /** Where to mount the root component: `Renderer.mount(App, {}, host.root)`. */
    readonly root: unknown;
    /** Subscribes to the surfaces each flush changes, together, from now on. */
    readonly subscribe: Effect.Effect<PubSub.Subscription<Batch>, never, Scope.Scope>;
    /** Every surface as drawn now. */
    readonly current: () => ReadonlyArray<Markup>;
    /** Fires `event` at a surface, as a browser would at a click; false when nothing handles it. */
    readonly fire: (surface: string, event: string, payload?: unknown) => boolean;
  }
>()('@neolectron/effect-ui-takumi/SurfaceHost') {
  static readonly layer = (options: HostOptions) =>
    Layer.unwrap(
      Effect.gen(function* () {
        const attribute = options.attribute ?? 'data-surface';
        const rootName = options.root ?? 'root';
        const changes = yield* PubSub.unbounded<Batch>();
        const root: Element = {
          tag: 'root',
          attrs: {},
          children: [],
          parent: undefined,
          events: undefined,
        };
        const nameOf = (element: Element) =>
          element === root ? rootName : (element.attrs[attribute] as string);
        /** The surface a node draws on: its nearest ancestor marked as one, else the root. */
        const surfaceOf = (node: Node): Element | undefined => {
          let at = isElement(node) ? node : node.parent;
          for (; at; at = at.parent)
            if (at === root || at.attrs[attribute] !== undefined) return at;
          return undefined;
        };
        const surfaces = (node: Element, found: Array<Element> = []): Array<Element> => {
          for (const child of node.children)
            if (isElement(child)) {
              if (child.attrs[attribute] !== undefined) found.push(child);
              else surfaces(child, found);
            }
          return found;
        };
        // No element marked: the root is the one surface.
        const all = () => {
          const found = surfaces(root);
          return found.length > 0 ? found : [root];
        };
        const sizeOf = (element: Element): Size => {
          const width = Number(element.attrs['data-width']);
          const height = Number(element.attrs['data-height']);
          if (width > 0 && height > 0) return { width, height };
          return (
            options.size?.(nameOf(element)) ?? { width: options.width, height: options.height }
          );
        };
        const markupOf = (element: Element): Markup => ({
          surface: nameOf(element),
          // The root is a container, not an element of the view: its children are the picture.
          html: element === root ? element.children.map(html).join('') : html(element),
          size: sizeOf(element),
        });

        /** Each surface as last published, and the element that drew it. */
        const drawn = new Map<string, { markup: Markup; element: Element }>();
        /** Surfaces a change landed on since the last flush. */
        const dirty = new Set<Element>();
        const touch = (node: Node) => {
          const at = surfaceOf(node);
          if (at) dirty.add(at);
        };
        const commit = () => {
          const present = new Set<string>();
          const batch: Array<Markup> = [];
          for (const element of all()) {
            const name = nameOf(element);
            present.add(name);
            const before = drawn.get(name);
            // Untouched since it was drawn: nothing to build, nothing to compare.
            if (before?.element === element && !dirty.has(element)) continue;
            const next = markupOf(element);
            // Touched, but back as it was (a value that went and came back in one flush).
            if (
              before &&
              before.markup.html === next.html &&
              before.markup.size.width === next.size.width &&
              before.markup.size.height === next.size.height
            ) {
              before.element = element;
              continue;
            }
            drawn.set(name, { markup: next, element });
            batch.push(next);
          }
          dirty.clear();
          const removed: Array<string> = [];
          for (const name of drawn.keys())
            if (!present.has(name)) {
              drawn.delete(name);
              removed.push(name);
            }
          if (batch.length > 0 || removed.length > 0)
            PubSub.publishUnsafe(changes, { drawn: batch, removed });
        };
        const host: Renderer.Host<Node> = {
          createElement: (tag) => ({
            tag,
            attrs: {},
            children: [],
            parent: undefined,
            events: undefined,
          }),
          createText: (text) => ({ text, parent: undefined }),
          setText: (node, text) => {
            (node as Text).text = text;
            touch(node);
          },
          setAttr: (node, name, value) => {
            const element = node as Element;
            // A node leaving or joining the set of surfaces changes its old surface too.
            if (name === attribute && element.parent) touch(element.parent);
            if (value === undefined) delete element.attrs[name];
            else element.attrs[name] = value;
            touch(element);
          },
          // Properties (an input's live `value`, `checked`) have no pixels of their own.
          setProp: () => {},
          insertBefore: (parent, node, ref) => {
            const into = parent as Element;
            if (node.parent) touch(node.parent);
            detach(node);
            const index = ref === undefined ? -1 : into.children.indexOf(ref);
            into.children.splice(index < 0 ? into.children.length : index, 0, node);
            node.parent = into;
            touch(into);
          },
          remove: (node) => {
            if (node.parent) touch(node.parent);
            detach(node);
          },
          parentOf: (node) => node.parent,
          nextOf: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1],
          setEvents: (node, handlers, dispatch) => {
            (node as Element).events = { handlers, dispatch };
          },
          elements: 'any',
          controlled: new Set(),
          runsMounts: false,
          commit,
        };
        const service = SurfaceHost.of({
          root,
          subscribe: PubSub.subscribe(changes),
          current: () => [...drawn.values()].map(({ markup }) => markup),
          fire: (name, event, payload = {}) => {
            for (
              let at: Element | undefined = all().find((element) => nameOf(element) === name);
              at;
              at = at.parent
            ) {
              const handler = at.events?.handlers[event];
              if (at.events && handler !== undefined)
                return at.events.dispatch(event, handler as never, payload);
            }
            return false;
          },
        });
        return Layer.mergeAll(
          Layer.succeed(SurfaceHost, service),
          Renderer.layer(host),
          // Stand-ins for the browser operations `Html` components may request.
          Layer.succeed(Html.Host, {
            focus: () => {},
            blur: () => {},
            scrollIntoView: () => {},
            measure: () => ({
              x: 0,
              y: 0,
              width: 0,
              height: 0,
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
            }),
            select: () => {},
            requestSubmit: () => false,
            showPicker: () => false,
          }),
        );
      }),
    );
}
