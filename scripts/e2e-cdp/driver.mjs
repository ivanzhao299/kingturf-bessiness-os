import { setTimeout as delay } from 'node:timers/promises';

// Keep the function source independent of its data. Acquire a fresh handle
// for each call, since navigation replaces the page's execution context.
async function callPage(send, fn, values) {
  const target = await send('Runtime.evaluate', { expression: 'globalThis', returnByValue: false });
  const objectId = target.result?.objectId;
  if (target.exceptionDetails || !objectId) throw new Error('CDP page context unavailable');
  try {
    return await send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: Function.prototype.toString.call(fn),
      arguments: values.map((value) => ({ value })),
      awaitPromise: true,
      returnByValue: true,
    });
  } finally {
    // A navigation can already have disposed the handle.
    await send('Runtime.releaseObject', { objectId }).catch(() => undefined);
  }
}

export function createDriver(send) {
  const traceNavClicks = process.argv.includes('--trace-nav-clicks');
  const traceClickLayout = process.argv.includes('--trace-click-layout');
  const counts = { dom: 0, viewport: 0, route: 0, text: 0, overflow: 0 };
  const evaluate = async (expression, ...values) => {
    if (typeof expression !== 'function' && values.length)
      throw new TypeError('CDP arguments require a page function');
    const result =
      typeof expression === 'function'
        ? await callPage(send, expression, values)
        : await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error('CDP DOM evaluation failed');
    return result.result.value;
  };
  const waitFor = async (expression, label, ...values) => {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await evaluate(expression, ...values)) return;
      await delay(50);
    }
    throw new Error(`DOM condition timed out: ${label}`);
  };
  const click = async (selector) => {
    const layoutTrace = traceClickLayout && /data-app-route|nav-parent/u.test(selector);
    const trace = traceNavClicks && /data-app-route|nav-parent/u.test(selector);
    if (trace)
      await evaluate(
        `(() => {if(globalThis.__cdpNavTrace)return;globalThis.__cdpNavTrace=[];document.addEventListener('click',event=>{const n=event.target.closest?.('[data-app-route],.nav-parent');if(n)globalThis.__cdpNavTrace.push({route:n.dataset.appRoute??null,parent:n.dataset.navRoutes??null,hash:location.hash,at:performance.now()});},true);})()`,
      );
    await evaluate(
      (selector, layoutTrace) => {
        const node = globalThis.document.querySelector(selector);
        globalThis.__cdpClickTarget = node;
        if (layoutTrace) {
          globalThis.__cdpClickLayout = [];
          globalThis.__cdpObserveClickLayout = (phase) => {
            const target = globalThis.__cdpClickTarget,
              ancestors = [];
            for (let parent = target?.parentElement; parent; parent = parent.parentElement) {
              const css = globalThis.getComputedStyle(parent);
              if (
                parent.scrollHeight > parent.clientHeight ||
                parent.scrollWidth > parent.clientWidth ||
                parent.classList.contains('sidebar')
              )
                ancestors.push({
                  tag: parent.tagName,
                  className: parent.className,
                  scrollTop: parent.scrollTop,
                  scrollLeft: parent.scrollLeft,
                  clientHeight: parent.clientHeight,
                  scrollHeight: parent.scrollHeight,
                  clientWidth: parent.clientWidth,
                  scrollWidth: parent.scrollWidth,
                  overflowX: css.overflowX,
                  overflowY: css.overflowY,
                  position: css.position,
                  rect: parent.getBoundingClientRect().toJSON(),
                });
            }
            globalThis.__cdpClickLayout.push({
              phase,
              at: performance.now(),
              innerWidth: globalThis.innerWidth,
              innerHeight: globalThis.innerHeight,
              scrollX: globalThis.scrollX,
              scrollY: globalThis.scrollY,
              rect: target?.getBoundingClientRect().toJSON(),
              ancestors,
              animations: globalThis.document.getAnimations().map((a) => ({
                state: a.playState,
                pending: a.pending,
                transition: a.transitionProperty,
                target: a.effect?.target?.className,
              })),
            });
          };
          globalThis.__cdpObserveClickLayout('before-scroll');
        }
        node?.scrollIntoView({ block: 'center', inline: 'center' });
        if (layoutTrace) globalThis.__cdpObserveClickLayout('after-scroll');
      },
      selector,
      layoutTrace,
    );
    // One shared original ~3s budget; never extend it with another animation wait.
    // Retain the actual node, sample its final hit/geometry, and do not scroll again.
    const deadline = Date.now() + 3000;
    let previous = null;
    let rect;
    for (let attempt = 0; attempt < 60 && Date.now() < deadline; attempt++) {
      const candidate = await evaluate(
        (selector, trace) => {
          const node = globalThis.document.querySelector(selector);
          if (!node || node !== globalThis.__cdpClickTarget || !node.isConnected)
            throw Error('click target disappeared or changed');
          if (!node.getClientRects().length) return null;
          const r = node.getBoundingClientRect();
          const point = {
            x: r.x + r.width / 2,
            y: r.y + r.height / 2,
            width: r.width,
            height: r.height,
            scrollX: globalThis.scrollX,
            scrollY: globalThis.scrollY,
          };
          if (
            r.width <= 0 ||
            r.height <= 0 ||
            point.x < 0 ||
            point.y < 0 ||
            point.x >= globalThis.innerWidth ||
            point.y >= globalThis.innerHeight
          )
            return null;
          const hit = globalThis.document.elementFromPoint(point.x, point.y);
          if (!hit || !(node === hit || node.contains(hit))) return null;
          const sidebar = node.closest('.sidebar');
          const groups = [...(sidebar?.querySelectorAll('.nav-children') ?? [])].filter(
            (group) =>
              group.contains(node) ||
              (group.compareDocumentPosition(node) &
                globalThis.Node.DOCUMENT_POSITION_FOLLOWING) !==
                0,
          );
          if (
            groups.some((group) =>
              (group.getAnimations?.() ?? []).some(
                (animation) =>
                  animation.transitionProperty === 'max-height' &&
                  (animation.playState === 'running' || animation.pending),
              ),
            )
          )
            return null;
          if (trace) {
            const routeHit = hit.closest('[data-app-route],.nav-parent');
            const parent = globalThis.document.querySelector(
              '.nav-parent[data-nav-routes~="' + (node.dataset.appRoute ?? '') + '"]',
            );
            point.trace = {
              at: performance.now(),
              hash: globalThis.location.hash,
              selector: selector,
              target: node.dataset.appRoute ?? null,
              expanded: parent?.getAttribute('aria-expanded') ?? null,
              hit: routeHit?.dataset.appRoute ?? routeHit?.dataset.navRoutes ?? null,
              rect: { x: r.x, y: r.y, width: r.width, height: r.height },
              scrollY: globalThis.scrollY,
              layoutAnimationApi: groups.every(
                (group) => typeof group.getAnimations === 'function',
              ),
              animations: globalThis.document.getAnimations().map((a) => ({
                state: a.playState,
                time: a.currentTime,
                target: a.effect?.target?.className ?? null,
              })),
            };
          }
          return point;
        },
        selector,
        trace,
      );
      if (
        candidate &&
        previous &&
        ['x', 'y', 'width', 'height'].every(
          (key) => Math.abs(candidate[key] - previous[key]) <= 0.5,
        ) &&
        candidate.scrollX === previous.scrollX &&
        candidate.scrollY === previous.scrollY &&
        Date.now() < deadline
      ) {
        rect = candidate;
        break;
      }
      previous = candidate;
      await delay(50);
    }
    if (!rect) {
      if (layoutTrace)
        console.log(
          JSON.stringify({
            kind: 'click-layout-failure',
            selector,
            observations: await evaluate(
              "(() => {globalThis.__cdpObserveClickLayout('failed');return globalThis.__cdpClickLayout;})()",
            ),
          }),
        );
      throw new Error('DOM condition timed out: stable unobscured click target');
    }
    if (trace) console.log(JSON.stringify({ kind: 'nav-click-before', ...rect.trace }));
    for (const type of ['mousePressed', 'mouseReleased'])
      await send('Input.dispatchMouseEvent', {
        type,
        x: rect.x,
        y: rect.y,
        button: 'left',
        clickCount: 1,
      });
    if (trace)
      console.log(
        JSON.stringify({
          kind: 'nav-click-after',
          selector,
          point: { x: rect.x, y: rect.y },
          state: await evaluate(
            (selector, x, y) => {
              const n = globalThis.document.querySelector(selector);
              const r = n?.getBoundingClientRect();
              const hit = globalThis.document
                .elementFromPoint(x, y)
                ?.closest('[data-app-route],.nav-parent');
              return {
                at: performance.now(),
                hash: globalThis.location.hash,
                targetRect: r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null,
                hit: hit?.dataset.appRoute ?? hit?.dataset.navRoutes ?? null,
                events: globalThis.__cdpNavTrace.splice(0),
              };
            },
            selector,
            rect.x,
            rect.y,
          ),
        }),
      );
    counts.dom++;
  };
  const fill = async (selector, text) => {
    await click(selector);
    for (const type of ['rawKeyDown', 'keyUp'])
      await send('Input.dispatchKeyEvent', {
        type,
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        modifiers: 2,
      });
    await send('Input.insertText', { text });
    counts.dom++;
  };
  const onlyRoute = async (route) => {
    try {
      await waitFor(
        (route) => {
          const active = globalThis.document.querySelectorAll(
            '[data-app-route][aria-current="page"]',
          );
          return (
            active.length === 1 &&
            active[0].dataset.appRoute === route &&
            [...globalThis.document.querySelectorAll('[data-route-view]')].some(
              (n) =>
                (n.dataset.routeView ?? '').split(/\s+/).includes(route) &&
                n.getClientRects().length > 0,
            ) &&
            [...globalThis.document.querySelectorAll('[data-route-view]')].every(
              (n) =>
                (n.dataset.routeView ?? '').split(/\s+/).includes(route) ||
                n.getClientRects().length === 0,
            )
          );
        },
        `exclusive route ${route}`,
        route,
      );
      counts.route++;
    } catch (error) {
      const state = await evaluate(
        `JSON.stringify({active:[...document.querySelectorAll('[data-app-route][aria-current="page"]')].map(n=>n.dataset.appRoute),visible:[...document.querySelectorAll('[data-route-view]')].filter(n=>n.getClientRects().length).map(n=>n.dataset.routeView)})`,
      );
      throw new Error(`${error.message}; route diagnostic ${state}`, { cause: error });
    }
  };
  return {
    counts,
    evaluate,
    waitFor,
    click,
    fill,
    onlyRoute,
    async route(route) {
      const selector = `[data-app-route="${route}"]`;
      const parentClosed = await evaluate((parentSelector) => {
        const p = globalThis.document.querySelector(parentSelector);
        return !!p?.getClientRects().length && p.getAttribute('aria-expanded') === 'false';
      }, `.nav-parent[data-nav-routes~="${route}"]`);
      if (parentClosed) await click(`.nav-parent[data-nav-routes~="${route}"]`);
      await click(selector);
      await onlyRoute(route);
    },
    async viewport(width, height, mobile) {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile,
      });
      const viewportClass = width < 640 ? 'mobile' : width < 1024 ? 'tablet' : 'desktop';
      await waitFor(
        (width, height, viewportClass) => {
          const shell = globalThis.document.querySelector('.app-shell');
          const commercial = shell?.querySelector('.commercial-workspace');
          return (
            globalThis.innerWidth === width &&
            globalThis.innerHeight === height &&
            (!shell || shell.classList.contains(viewportClass)) &&
            (!commercial || commercial.classList.contains(viewportClass))
          );
        },
        'device metrics and responsive layout',
        width,
        height,
        viewportClass,
      );
      counts.viewport++;
    },
    async text(selector, expected, { visible = true } = {}) {
      await waitFor(
        (selector, expected, allowHidden) => {
          const node = globalThis.document.querySelector(selector);
          return (
            !!node &&
            node.textContent.includes(expected) &&
            (allowHidden || node.getClientRects().length > 0)
          );
        },
        'expected synthetic UI text',
        selector,
        expected,
        !visible,
      );
      counts.text++;
    },
    async noOverflow() {
      await delay(100);
      if (
        !(await evaluate(
          'document.documentElement.scrollWidth<=document.documentElement.clientWidth',
        ))
      )
        throw new Error('document horizontal overflow');
      counts.overflow++;
    },
  };
}
