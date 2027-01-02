/**
 * Bridge protocol between the iframe-isolated
 * user-code context and the parent renderer.
 *
 * Two surfaces live here:
 *
 *   1. `buildBridgeScript(runId)` — a self-contained IIFE injected
 *      as the FIRST `<script>` of the srcdoc. It overrides the
 *      iframe's `console.*` + global error listeners and forwards
 *      every event to `parent.postMessage` with the run id so the
 *      parent can drop stale messages from a previous run.
 *
 *   2. `buildPreviewDocument(...)` — assembles the full HTML
 *      payload (CSP meta + bridge script + optional sibling
 *      stylesheet/scaffold + user code) that goes into the
 *      iframe's `srcdoc`. Keeping it pure makes the runner unit
 *      test trivial: feed inputs, assert the rendered string.
 *
 * Anti-spoof contract: every payload posted by the bridge carries
 *
 *   { __lingua: 'browser-preview', runId, type, payload }
 *
 * The parent rejects any message whose envelope is missing the
 * `__lingua` discriminator, whose `runId` does not match the active
 * execution, or whose per-type payload shape fails `isBridgeMessage`.
 *
 * The runId is NOT a secret from user code: the bridge IIFE is an
 * inline script in the same srcdoc realm, so user code can read it
 * back out of `document.scripts` and post a well-formed envelope.
 * What the gates actually guarantee is narrower and sufficient: a
 * forged message can only target the CURRENT run's own console
 * surface (stale runs are dropped by the runId/currentRunId match),
 * and the closed-shape validation bounds what the renderer will
 * accept to plain string rows. The real isolation boundary is the
 * sandbox attribute without `allow-same-origin` plus the srcdoc CSP
 * — anything outside the iframe stays unreachable regardless of
 * what is posted.
 */

interface BridgeConsoleMessage {
  __lingua: 'browser-preview';
  runId: string;
  type: 'console';
  method: 'log' | 'info' | 'warn' | 'error';
  args: string[];
}

interface BridgeErrorMessage {
  __lingua: 'browser-preview';
  runId: string;
  type: 'error';
  message: string;
  source?: string;
  lineno?: number;
  colno?: number;
  stack?: string;
}

interface BridgeRejectionMessage {
  __lingua: 'browser-preview';
  runId: string;
  type: 'unhandledrejection';
  message: string;
}

interface BridgeReadyMessage {
  __lingua: 'browser-preview';
  runId: string;
  type: 'ready';
}

interface BridgeDoneMessage {
  __lingua: 'browser-preview';
  runId: string;
  type: 'done';
}

export type BridgeMessage =
  | BridgeConsoleMessage
  | BridgeErrorMessage
  | BridgeRejectionMessage
  | BridgeReadyMessage
  | BridgeDoneMessage;

/**
 * Discriminator key used in every posted message. Note that BOTH the
 * discriminator and the runId are readable by user code in the same
 * srcdoc realm (the bridge IIFE is an inline script), so neither is a
 * secret — the module header documents what the message gates actually
 * guarantee.
 */
export const BRIDGE_DISCRIMINATOR = 'browser-preview' as const;

/**
 * Strict CSP for the iframe-srcdoc context. Repeats the
 * sandbox-attribute story at the document level (belt + braces).
 *
 *   - `default-src 'none'` — nothing loads by default.
 *   - `script-src 'unsafe-inline'` — only the inline bridge +
 *     user code scripts. No remote fetches.
 *   - `style-src 'unsafe-inline'` — author CSS via `<style>` tags
 *     (the multi-file seed surfaces sibling .css here).
 *   - `img-src data:` — let user code embed inline images for DOM
 *     experiments. No remote image fetches.
 *
 * No `connect-src` — `fetch` / `XHR` / `WebSocket` are blocked.
 * No `frame-src` — nested iframes are blocked.
 */
export const IFRAME_CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:";

/**
 * Serialize the arguments passed to console.* by user code into
 * the string-array shape `ConsoleOutput.args` expects. Anything
 * that can't be cleanly stringified falls back to `[object Type]`.
 * Kept identical to the JS worker's `serializeArg` so console
 * output matches across runtimes.
 */
const SERIALIZER = `
function __linguaSerializeArg(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'function') return value.toString();
  if (value instanceof Error) {
    return value.stack || (value.name + ': ' + value.message);
  }
  try {
    return JSON.stringify(value);
  } catch (cycleOrTooDeep) {
    try { return String(value); } catch (stringifyError) { return '[unserializable]'; }
  }
}
`.trim();

/**
 * The injected bridge IIFE. The runId travels in as a string
 * literal so the iframe context knows which run it belongs to.
 * Escape `</script>` defensively in case a future caller embeds
 * the script template inside an HTML doc dynamically without
 * proper escaping.
 */
export function buildBridgeScript(runId: string): string {
  const safeRunId = JSON.stringify(runId);
  return `
${SERIALIZER}
(function () {
  var RUN_ID = ${safeRunId};
  function post(msg) {
    try {
      parent.postMessage(Object.assign({}, msg, {
        __lingua: '${BRIDGE_DISCRIMINATOR}',
        runId: RUN_ID,
      }), '*');
    } catch (postError) {
      /* parent unreachable; nothing to do */
    }
  }
  var methods = ['log', 'info', 'warn', 'error'];
  methods.forEach(function (method) {
    console[method] = function () {
      var args = [];
      for (var i = 0; i < arguments.length; i++) {
        args.push(__linguaSerializeArg(arguments[i]));
      }
      post({ type: 'console', method: method, args: args });
    };
  });
  window.addEventListener('error', function (event) {
    post({
      type: 'error',
      message: event.message || 'Uncaught error',
      source: event.filename,
      lineno: event.lineno,
      colno: event.colno,
      stack: event.error && event.error.stack ? String(event.error.stack) : undefined,
    });
    event.preventDefault();
  });
  window.addEventListener('unhandledrejection', function (event) {
    var reason = event.reason;
    var message;
    if (reason instanceof Error) {
      message = (reason.stack || (reason.name + ': ' + reason.message));
    } else {
      try { message = __linguaSerializeArg(reason); } catch (serializeError) {
        message = 'Unhandled rejection';
      }
    }
    post({ type: 'unhandledrejection', message: message });
    event.preventDefault();
  });
  post({ type: 'ready' });
})();
`.trim();
}

/**
 * The trailing IIFE signals that synchronous evaluation ended. The runner
 * treats this as provisional: the browser can deliver unhandledrejection
 * after this message, so it keeps the listener for a short bounded window.
 */
export function buildDoneScript(runId: string): string {
  const safeRunId = JSON.stringify(runId);
  return `
(function () {
  var RUN_ID = ${safeRunId};
  Promise.resolve().then(function () {
    try {
      parent.postMessage({
        __lingua: '${BRIDGE_DISCRIMINATOR}',
        runId: RUN_ID,
        type: 'done',
      }, '*');
    } catch (postError) { /* ignore */ }
  });
})();
`.trim();
}

/**
 * Minimal zero-dependency DOM/SVG JSX runtime injected only when transpiled
 * user code references `__linguaJsx` or `__linguaFragment`. Wrapped in an IIFE
 * assigning globals on `window` so user code declaring `const render` or
 * `function render()` never collides with top-level bindings.
 */
export function buildJsxRuntimeScript(): string {
  return `
(function () {
  var SVG_NS = 'http://www.w3.org/2000/svg';
  function nullMap(obj) {
    return Object.assign(Object.create(null), obj);
  }
  var SVG_TAGS = nullMap({
    svg: 1, g: 1, path: 1, circle: 1, rect: 1, line: 1, polygon: 1, polyline: 1,
    ellipse: 1, text: 1, tspan: 1, textPath: 1, defs: 1, linearGradient: 1,
    radialGradient: 1, stop: 1, use: 1, symbol: 1, clipPath: 1, mask: 1,
    pattern: 1, marker: 1, filter: 1, image: 1, animate: 1, animateTransform: 1,
    animateMotion: 1, set: 1, foreignObject: 1
  });
  var UNITLESS_CSS_PROPS = nullMap({
    opacity: 1, zIndex: 1, fontWeight: 1, lineHeight: 1, flex: 1, flexGrow: 1,
    flexShrink: 1, order: 1, scale: 1, zoom: 1, aspectRatio: 1, gridRow: 1,
    gridColumn: 1, animationIterationCount: 1, fillOpacity: 1, strokeOpacity: 1,
    strokeWidth: 1, columnCount: 1, orphans: 1, widows: 1
  });
  var SVG_KEBAB_ATTRS = nullMap({
    strokeWidth: 1, strokeLinecap: 1, strokeLinejoin: 1, strokeDasharray: 1,
    strokeDashoffset: 1, strokeMiterlimit: 1, strokeOpacity: 1, fillOpacity: 1,
    fillRule: 1, clipRule: 1, clipPath: 1, fontFamily: 1, fontSize: 1,
    fontWeight: 1, fontStyle: 1, textAnchor: 1, dominantBaseline: 1,
    alignmentBaseline: 1, letterSpacing: 1, wordSpacing: 1, stopColor: 1,
    stopOpacity: 1, floodColor: 1, floodOpacity: 1, lightingColor: 1,
    colorInterpolation: 1, colorInterpolationFilters: 1, shapeRendering: 1,
    imageRendering: 1, textRendering: 1, vectorEffect: 1, pointerEvents: 1,
    paintOrder: 1, markerStart: 1, markerMid: 1, markerEnd: 1, baselineShift: 1,
    writingMode: 1
  });
  var SKIPPED_PROPS = nullMap({
    key: 1, children: 1, innerhtml: 1, outerhtml: 1, dangerouslysetinnerhtml: 1, srcdoc: 1
  });
  var FRAGMENT = Symbol.for('lingua.jsx.fragment');

  function isSvgTag(tag) {
    return Boolean(SVG_TAGS[tag]) || /^fe[A-Z]/.test(tag);
  }

  function appendChildValue(parent, child) {
    if (child == null || typeof child === 'boolean') return;
    if (Array.isArray(child)) {
      for (var i = 0; i < child.length; i++) {
        appendChildValue(parent, child[i]);
      }
      return;
    }
    if (child instanceof Node) {
      parent.appendChild(child);
    } else {
      parent.appendChild(document.createTextNode(String(child)));
    }
  }

  function toKebabCase(name) {
    return name.replace(/[A-Z]/g, function (match) {
      return '-' + match.toLowerCase();
    });
  }

  window.__linguaFragment = FRAGMENT;
  window.__linguaJsx = function (type, props) {
    var children = [];
    for (var i = 2; i < arguments.length; i++) {
      children.push(arguments[i]);
    }
    var resolvedChildren =
      children.length > 0
        ? children
        : props && typeof props === 'object' && 'children' in props
          ? props.children
          : children;
    if (type === FRAGMENT) {
      var frag = document.createDocumentFragment();
      appendChildValue(frag, resolvedChildren);
      return frag;
    }
    if (typeof type === 'function') {
      var componentProps = Object.assign({}, props);
      if (children.length === 1) componentProps.children = children[0];
      else if (children.length > 1) componentProps.children = children;
      return type(componentProps);
    }
    if (typeof type !== 'string' || type.length === 0) {
      throw new TypeError('Invalid JSX element type: ' + String(type));
    }
    var svg = isSvgTag(type);
    var el = svg
      ? document.createElementNS(SVG_NS, type)
      : document.createElement(type);
    var ref = null;
    if (props && typeof props === 'object') {
      var keys = Object.keys(props);
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        if (SKIPPED_PROPS[key.toLowerCase()]) continue;
        var val = props[key];
        if (key === 'ref') {
          ref = val;
          continue;
        }
        if (val == null || val === false) continue;
        if (key === 'className') {
          el.setAttribute('class', String(val));
          continue;
        }
        if (key === 'htmlFor') {
          el.setAttribute('for', String(val));
          continue;
        }
        if (key === 'style') {
          if (typeof val === 'string') {
            el.setAttribute('style', val);
          } else if (typeof val === 'object') {
            var styleKeys = Object.keys(val);
            for (var s = 0; s < styleKeys.length; s++) {
              var sk = styleKeys[s];
              var sv = val[sk];
              if (sv == null) continue;
              if (sk.slice(0, 2) === '--') {
                el.style.setProperty(sk, String(sv));
              } else if (
                sk !== '__proto__' &&
                sk !== 'constructor' &&
                sk !== 'prototype' &&
                typeof el.style[sk] !== 'function'
              ) {
                el.style[sk] =
                  typeof sv === 'number' && !UNITLESS_CSS_PROPS[sk] ? sv + 'px' : String(sv);
              }
            }
          }
          continue;
        }
        if (/^on/i.test(key)) {
          if (/^on[A-Z]/.test(key) && typeof val === 'function') {
            var eventName = key === 'onDoubleClick' ? 'dblclick' : key.slice(2).toLowerCase();
            el.addEventListener(eventName, val);
          }
          continue;
        }
        var attrName = svg && SVG_KEBAB_ATTRS[key] ? toKebabCase(key) : key;
        if (val === true) {
          el.setAttribute(attrName, '');
        } else {
          el.setAttribute(attrName, String(val));
        }
      }
    }
    appendChildValue(el, resolvedChildren);
    if (typeof ref === 'function') ref(el);
    else if (ref && typeof ref === 'object' && 'current' in ref) ref.current = el;
    return el;
  };
  window.render = function (node, target) {
    if (node == null || typeof node === 'boolean') return;
    var host = target || document.body;
    if (!host) return;
    if (node instanceof Node) {
      host.replaceChildren(node);
      return;
    }
    var frag = document.createDocumentFragment();
    appendChildValue(frag, node);
    host.replaceChildren(frag);
  };
})();
`.trim();
}

export interface PreviewDocumentInput {
  runId: string;
  /** Active tab content; the JS / TS body to execute. */
  userCode: string;
  /**
   * Optional companion text from sibling tabs. The
   * runner forwards whatever was discovered (CSS for `<style>`,
   * an HTML fragment to seed `document.body`). Missing entries
   * surface as no-ops.
   */
  siblingCss?: string;
  siblingHtml?: string;
  /** Inject the zero-dependency DOM/SVG JSX runtime when transpiled code uses JSX. */
  includeJsxRuntime?: boolean;
}

/**
 * Build the full HTML payload for the iframe's `srcdoc`. The
 * order is load-bearing:
 *
 *   1. `<meta charset>` + CSP — guards loaded before any script.
 *   2. Bridge IIFE — installs console + error forwarding before
 *      user code can throw.
 *   3. Optional `<style>` from a sibling CSS tab.
 *   4. `<body>` seed from sibling HTML tab — falls back
 *      to an empty body so DOM-mutating user code has somewhere
 *      to write.
 *   5. User code delivered via a `<`-escaped JSON bootstrap `<script>`
 *      that creates a separate `<script>` element via `textContent` and
 *      appends it synchronously under `script-src 'unsafe-inline'`. This
 *      keeps HTML5 script parsing immune to `</script` and `<!--` while
 *      executing arbitrary JS (including regexes, `String.raw`, and
 *      `a<!--b`) byte-for-byte unmodified, and still ensures a top-level
 *      `return` is a SyntaxError caught by the bridge's `error` listener.
 *   6. Done IIFE — fires after user code completes.
 */
export function buildPreviewDocument(input: PreviewDocumentInput): string {
  const bridgeScript = buildBridgeScript(input.runId);
  const doneScript = buildDoneScript(input.runId);
  // Deliver user code as a `<`-escaped JSON literal mounted via `script.textContent`
  // so HTML5 never sees `</script` or `<!--` while JS executes unmodified.
  const serializedUserCode = JSON.stringify(input.userCode)
    .replace(/</gu, '\\u003c')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029');
  const userScriptBootstrap = `(function () { var s = document.createElement('script'); s.textContent = ${serializedUserCode}; document.body.appendChild(s); })();`;
  // Escape HTML5 close-style sequences so sibling CSS stays inside `<style>`.
  const escapedSiblingCss = input.siblingCss
    ? input.siblingCss.replace(/<\/(style)(?=[\s/>])/giu, '<\\/$1')
    : undefined;
  const cssBlock = escapedSiblingCss ? `<style>\n${escapedSiblingCss}\n</style>` : '';
  const bodySeed = input.siblingHtml ?? '';
  const jsxRuntimeBlock = input.includeJsxRuntime
    ? `\n  <script>${buildJsxRuntimeScript()}</script>`
    : '';
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="${IFRAME_CONTENT_SECURITY_POLICY}" />
  <title>Lingua browser preview</title>
  ${cssBlock}
  <script>${bridgeScript}</script>${jsxRuntimeBlock}
</head>
<body>
${bodySeed}
<script>
${userScriptBootstrap}
</script>
<script>${doneScript}</script>
</body>
</html>`;
}

/** Closed set of console methods the bridge is allowed to relay. */
const BRIDGE_CONSOLE_METHODS: ReadonlySet<string> = new Set([
  'log',
  'info',
  'warn',
  'error',
]);

/**
 * Type guard for messages received on the parent window. Validates the
 * FULL per-type payload shape, not just the envelope: user code in the
 * srcdoc realm can read the runId out of the inline bridge script and
 * post a well-formed envelope, so the runner must never trust `method`
 * or `args` (or the error fields) beyond what this guard proves. A
 * message whose declared `type` does not carry its required shape is
 * dropped, never partially consumed.
 */
export function isBridgeMessage(value: unknown): value is BridgeMessage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.__lingua !== BRIDGE_DISCRIMINATOR) return false;
  if (typeof candidate.runId !== 'string') return false;

  const optional = (field: unknown, type: 'string' | 'number'): boolean =>
    field === undefined || typeof field === type;

  switch (candidate.type) {
    case 'console':
      return (
        typeof candidate.method === 'string' &&
        BRIDGE_CONSOLE_METHODS.has(candidate.method) &&
        Array.isArray(candidate.args) &&
        candidate.args.every((arg) => typeof arg === 'string')
      );
    case 'error':
      return (
        typeof candidate.message === 'string' &&
        optional(candidate.source, 'string') &&
        optional(candidate.lineno, 'number') &&
        optional(candidate.colno, 'number') &&
        optional(candidate.stack, 'string')
      );
    case 'unhandledrejection':
      return typeof candidate.message === 'string';
    case 'ready':
    case 'done':
      return true;
    default:
      return false;
  }
}
