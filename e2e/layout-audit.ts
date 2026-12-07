import { expect, type Page } from "@playwright/test";

export interface LayoutAuditOptions {
  /** Optional root selector to scope checks (e.g. '[role="dialog"]'). Defaults to document.body. */
  scope?: string;
  /** CSS selectors to skip (e.g. map canvas overlays, intentionally overlapping SVG charts). */
  ignoreSelectors?: string[];
  /** Check open dialogs for viewport fit and non-occluded buttons. Default: true. */
  checkDialogs?: boolean;
  /** Minimum height (px) for visible interactive buttons inside main/dialogs. Default: 30. */
  minButtonHeightPx?: number;
}

export interface LayoutViolation {
  rule:
    | "horizontal-overflow"
    | "content-spill"
    | "child-overflows-parent"
    | "sibling-overlap"
    | "dialog-clipped"
    | "control-occluded"
    | "ios-input-zoom"
    | "squished-control";
  selector: string;
  text: string;
  details: string;
}

interface RawAuditParams {
  scope?: string;
  ignoreSelectors: string[];
  checkDialogs: boolean;
  minButtonHeightPx: number;
  expectedWidth: number | null;
  expectedHeight: number | null;
}

function runAuditInPage(params: RawAuditParams): {
  violations: Array<LayoutViolation & { phase: string }>;
  hasAnimatedViolation: boolean;
} {
  const IGNORED_ANCESTOR_SELECTOR =
    '[aria-hidden="true"], .sr-only, [data-layout-audit-ignore], .maplibregl-map';
  const INTERACTIVE_CARD_SELECTOR = 'button, a, [role="option"], [role="listitem"], article';
  const vw =
    params.expectedWidth && params.expectedWidth > 0
      ? Math.min(window.innerWidth, params.expectedWidth)
      : window.innerWidth;
  const vh =
    params.expectedHeight && params.expectedHeight > 0
      ? Math.min(window.innerHeight, params.expectedHeight)
      : window.innerHeight;
  const tol = 2;

  const isIgnored = (el: Element): boolean => {
    const tag = el.tagName.toLowerCase();
    if (tag === "canvas") return true;
    // Skip interior SVG nodes (paths, labels) while still auditing top-level <svg> boxes (e.g. MergeDiagram).
    if (tag !== "svg" && el.closest("svg") !== null) return true;
    if (el.closest(IGNORED_ANCESTOR_SELECTOR) !== null) return true;
    for (const sel of params.ignoreSelectors) {
      try {
        if (el.matches(sel) || el.closest(sel) !== null) return true;
      } catch {
        // Ignore invalid caller selector.
      }
    }
    return false;
  };

  const isVisible = (el: Element): { rect: DOMRect; style: CSSStyleDeclaration } | null => {
    if (isIgnored(el)) return null;
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      parseFloat(style.opacity || "1") <= 0
    ) {
      return null;
    }
    if (el.getClientRects().length === 0) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0.5 || rect.height <= 0.5) return null;
    return { rect, style };
  };

  const resolveScopeRoot = (): Element | null => {
    if (!params.scope) return document.body;
    const matches = Array.from(document.querySelectorAll(params.scope)).filter(
      (el) => isVisible(el) !== null,
    );
    return matches[matches.length - 1] ?? document.querySelector(params.scope);
  };

  const describeEl = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : "";
    const firstCls =
      typeof el.className === "string" && el.className.trim().length > 0
        ? `.${el.className.trim().split(/\s+/)[0]}`
        : "";
    const aria = el.getAttribute("aria-label");
    return `${tag}${id}${firstCls}${aria ? `[aria-label="${aria.slice(0, 30)}"]` : ""}`;
  };

  const snippet = (el: Element): string =>
    (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 50);

  const fmtRect = (r: DOMRect) =>
    `(${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)})`;

  const isClippedOverflow = (val: string): boolean =>
    val === "hidden" || val === "clip" || val === "auto" || val === "scroll";

  const getClipBox = (ctrl: Element, stopAt: Element | null) => {
    let clipL = 0;
    let clipT = 0;
    let clipR = vw;
    let clipB = vh;
    let anc = ctrl.parentElement;
    while (anc && anc !== stopAt) {
      const st = window.getComputedStyle(anc);
      if (isClippedOverflow(st.overflowX) || isClippedOverflow(st.overflowY)) {
        const ar = anc.getBoundingClientRect();
        clipL = Math.max(clipL, ar.left);
        clipT = Math.max(clipT, ar.top);
        clipR = Math.min(clipR, ar.right);
        clipB = Math.min(clipB, ar.bottom);
      }
      anc = anc.parentElement;
    }
    return { clipL, clipT, clipR, clipB };
  };

  const zOrder = (el: Element): number => {
    let maxZ = -Infinity;
    let hasZ = false;
    let cur: Element | null = el;
    while (cur && cur !== document.body) {
      const st = window.getComputedStyle(cur);
      if (st.zIndex !== "auto") {
        const z = parseInt(st.zIndex, 10);
        if (Number.isFinite(z)) {
          maxZ = hasZ ? Math.max(maxZ, z) : z;
          hasZ = true;
        }
      }
      cur = cur.parentElement;
    }
    return hasZ ? maxZ : 0;
  };

  const hitTestPoints = (ctrl: Element, kr: DOMRect, boundTop: number, boundLeft: number, boundBottom: number, boundRight: number): Element | null => {
    const cx = kr.left + kr.width / 2;
    if (cx < boundLeft + 2 || cx > boundRight - 2) return null;
    const sampleYs = [kr.top + Math.min(4, kr.height / 4), kr.top + kr.height / 2, kr.bottom - Math.min(4, kr.height / 4)];
    for (const cy of sampleYs) {
      if (cy < boundTop + 2 || cy > boundBottom - 2) continue;
      const hit = document.elementFromPoint(cx, cy);
      if (hit && hit !== ctrl && !ctrl.contains(hit)) {
        return hit;
      }
    }
    return null;
  };

  const collectOnce = (root: Element): LayoutViolation[] => {
    const violations: LayoutViolation[] = [];

    // 1. horizontal-overflow
    if (!params.scope && document.documentElement.scrollWidth > vw + 1) {
      let culprit: { el: Element; rect: DOMRect } | null = null;
      for (const el of Array.from(document.body.querySelectorAll("*"))) {
        const vis = isVisible(el);
        if (!vis || vis.rect.right <= vw + 1) continue;
        let clippedByAncestor = false;
        let cur = el.parentElement;
        while (cur && cur !== document.documentElement) {
          if (isClippedOverflow(window.getComputedStyle(cur).overflowX)) {
            clippedByAncestor = true;
            break;
          }
          cur = cur.parentElement;
        }
        if (clippedByAncestor) continue;
        if (!culprit || vis.rect.right > culprit.rect.right) {
          culprit = { el, rect: vis.rect };
        }
      }
      violations.push({
        rule: "horizontal-overflow",
        selector: culprit ? describeEl(culprit.el) : "document.documentElement",
        text: culprit ? snippet(culprit.el) : "",
        details: `scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${vw}${
          culprit ? `, culprit=${fmtRect(culprit.rect)}` : ""
        }`,
      });
    } else if (params.scope) {
      const checkScrollTarget = (el: Element) => {
        if (el.hasAttribute("data-allow-horizontal-scroll") || el.tagName === "TABLE") return;
        const st = window.getComputedStyle(el);
        if (st.overflowX === "scroll") return;
        if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + tol) {
          violations.push({
            rule: "horizontal-overflow",
            selector: describeEl(el),
            text: snippet(el),
            details: `scrollWidth=${el.scrollWidth} > clientWidth=${el.clientWidth}`,
          });
        }
      };
      checkScrollTarget(root);
      for (const desc of Array.from(root.querySelectorAll("*"))) {
        const dVis = isVisible(desc);
        if (!dVis) continue;
        if (dVis.style.overflowY === "auto" || dVis.style.overflowY === "scroll") {
          checkScrollTarget(desc);
        }
      }
    }

    // 2. content-spill & 3. child-overflows-parent
    const interactiveCards = Array.from(root.querySelectorAll(INTERACTIVE_CARD_SELECTOR));
    if (root.matches(INTERACTIVE_CARD_SELECTOR)) interactiveCards.unshift(root);

    for (const el of interactiveCards) {
      const vis = isVisible(el);
      if (!vis) continue;
      const { rect: pRect, style: pStyle } = vis;
      const yScrollable = pStyle.overflowY === "auto" || pStyle.overflowY === "scroll";
      const singleLineEllipsis =
        isClippedOverflow(pStyle.overflowX) &&
        pStyle.whiteSpace === "nowrap" &&
        pStyle.textOverflow === "ellipsis";
      const lineClamp = pStyle.getPropertyValue("-webkit-line-clamp");
      const hasLineClamp = lineClamp !== "" && lineClamp !== "none";

      const hasTransformInSubtree = () =>
        pStyle.transform !== "none" ||
        Array.from(el.children).some((ch) => window.getComputedStyle(ch).transform !== "none");

      if (
        !yScrollable &&
        !singleLineEllipsis &&
        !hasLineClamp &&
        el.scrollHeight > el.clientHeight + tol &&
        el.clientHeight > 0
      ) {
        if (hasTransformInSubtree()) hasAnimatedViolation = true;
        violations.push({
          rule: "content-spill",
          selector: describeEl(el),
          text: snippet(el),
          details: `scrollHeight=${el.scrollHeight} > clientHeight=${el.clientHeight}`,
        });
      }

      if (
        !singleLineEllipsis &&
        el.scrollWidth > el.clientWidth + tol &&
        el.clientWidth > 0 &&
        pStyle.overflowX !== "auto" &&
        pStyle.overflowX !== "scroll"
      ) {
        if (hasTransformInSubtree()) hasAnimatedViolation = true;
        violations.push({
          rule: "content-spill",
          selector: describeEl(el),
          text: snippet(el),
          details: `scrollWidth=${el.scrollWidth} > clientWidth=${el.clientWidth}`,
        });
      }

      const parentClipsY = isClippedOverflow(pStyle.overflowY);
      const parentClipsX = isClippedOverflow(pStyle.overflowX);

      for (const child of Array.from(el.children)) {
        const cVis = isVisible(child);
        if (!cVis) continue;
        const { rect: cRect, style: cStyle } = cVis;
        if (cStyle.position === "absolute" || cStyle.position === "fixed") continue;
        const childHorizEllipsis =
          isClippedOverflow(cStyle.overflowX) &&
          cStyle.textOverflow === "ellipsis" &&
          cStyle.whiteSpace === "nowrap";
        const outV =
          !parentClipsY && (cRect.top < pRect.top - tol || cRect.bottom > pRect.bottom + tol);
        const outH =
          !parentClipsX &&
          !childHorizEllipsis &&
          (cRect.left < pRect.left - tol || cRect.right > pRect.right + tol);
        if (outV || outH) {
          violations.push({
            rule: "child-overflows-parent",
            selector: `${describeEl(el)} > ${describeEl(child)}`,
            text: snippet(child) || snippet(el),
            details: `child=${fmtRect(cRect)} vs parent=${fmtRect(pRect)}`,
          });
        }
      }

      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const tRect = range.getBoundingClientRect();
        if (tRect.width <= 0.5 || tRect.height <= 0.5) continue;
        const outV =
          !parentClipsY && (tRect.top < pRect.top - tol || tRect.bottom > pRect.bottom + tol);
        const outH =
          !parentClipsX && (tRect.left < pRect.left - tol || tRect.right > pRect.right + tol);
        if (outV || outH) {
          violations.push({
            rule: "child-overflows-parent",
            selector: `${describeEl(el)}::text`,
            text: node.textContent.trim().slice(0, 50),
            details: `text=${fmtRect(tRect)} vs parent=${fmtRect(pRect)}`,
          });
        }
      }
    }

    // 4. sibling-overlap across visible flex/grid containers
    const allEls = Array.from(root.querySelectorAll("*"));
    allEls.unshift(root);
    for (const container of allEls) {
      const display = window.getComputedStyle(container).display;
      if (!display.includes("flex") && !display.includes("grid")) continue;
      if (!isVisible(container)) continue;

      const childRects: Array<{ el: Element; rect: DOMRect; transformed: boolean }> = [];
      for (const ch of Array.from(container.children)) {
        if (ch.hasAttribute("data-layout-overlap-ok")) continue;
        const chVis = isVisible(ch);
        if (!chVis) continue;
        if (
          chVis.style.position === "absolute" ||
          chVis.style.position === "fixed" ||
          chVis.style.position === "sticky"
        ) {
          continue;
        }
        childRects.push({
          el: ch,
          rect: chVis.rect,
          transformed: chVis.style.transform !== "none",
        });
      }
      for (let i = 0; i < childRects.length; i++) {
        for (let j = i + 1; j < childRects.length; j++) {
          const a = childRects[i]!;
          const b = childRects[j]!;
          const ix = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
          const iy = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
          if (ix > tol && iy > tol) {
            if (a.transformed || b.transformed) {
              hasAnimatedViolation = true;
            }
            violations.push({
              rule: "sibling-overlap",
              selector: `${describeEl(container)} (${describeEl(a.el)} vs ${describeEl(b.el)})`,
              text: `${snippet(a.el)} | ${snippet(b.el)}`.slice(0, 50),
              details: `overlap=${Math.round(ix)}x${Math.round(iy)}px a=${fmtRect(a.rect)} b=${fmtRect(b.rect)}`,
            });
          }
        }
      }
    }

    // 5. dialog-clipped & control-occluded
    const visibleDialogs: Array<{ el: Element; rect: DOMRect }> = [];
    if (params.checkDialogs) {
      const candidates = Array.from(root.querySelectorAll('[role="dialog"]'));
      if (root.matches('[role="dialog"]')) candidates.unshift(root);
      for (const d of candidates) {
        const dVis = isVisible(d);
        if (dVis) visibleDialogs.push({ el: d, rect: dVis.rect });
      }
      for (const { el: dialog, rect: dr } of visibleDialogs) {
        if (dr.left < -1 || dr.right > vw + 1 || dr.top < -1 || dr.bottom > vh + 1) {
          violations.push({
            rule: "dialog-clipped",
            selector: describeEl(dialog),
            text: snippet(dialog),
            details: `dialog=${fmtRect(dr)} vs viewport=${vw}x${vh}`,
          });
        }
      }

      // Hit-test only the topmost active dialog so stacked background sheets are not falsely flagged.
      let topDialog: Element | null = null;
      let topZ = -Infinity;
      for (const { el } of visibleDialogs) {
        const z = zOrder(el);
        if (z >= topZ) {
          topZ = z;
          topDialog = el;
        }
      }
      if (topDialog) {
        for (const ctrl of Array.from(topDialog.querySelectorAll('button, a, [role="tab"]'))) {
          const kVis = isVisible(ctrl);
          if (!kVis || kVis.style.pointerEvents === "none") continue;
          const { clipL, clipT, clipR, clipB } = getClipBox(ctrl, topDialog.parentElement);
          const hit = hitTestPoints(ctrl, kVis.rect, clipT, clipL, clipB, clipR);
          if (hit) {
            violations.push({
              rule: "control-occluded",
              selector: describeEl(ctrl),
              text: snippet(ctrl),
              details: `rect=${fmtRect(kVis.rect)} hit=${describeEl(hit)}`,
            });
          }
        }
      }
    }

    // Catch fixed shell chrome (e.g. BottomNav, Header) occluding floating/fixed <aside> sheets (such as /map sheet).
    if (visibleDialogs.length === 0 && !params.scope) {
      for (const aside of Array.from(root.querySelectorAll("aside"))) {
        const aVis = isVisible(aside);
        if (!aVis) continue;
        if (aVis.style.position !== "fixed" && aVis.style.position !== "absolute") continue;
        for (const ctrl of Array.from(aside.querySelectorAll("button, a"))) {
          const kVis = isVisible(ctrl);
          if (!kVis || kVis.style.pointerEvents === "none") continue;
          const kr = kVis.rect;
          if (kr.bottom <= 0 || kr.top >= vh) continue;
          const { clipL, clipT, clipR, clipB } = getClipBox(ctrl, aside.parentElement);
          const hit = hitTestPoints(ctrl, kr, clipT, clipL, clipB, clipR);
          if (hit) {
            let hitChrome: Element | null = hit;
            let isFixedChrome = false;
            while (hitChrome && hitChrome !== document.body) {
              if (window.getComputedStyle(hitChrome).position === "fixed" && !hitChrome.closest("aside")) {
                isFixedChrome = true;
                break;
              }
              hitChrome = hitChrome.parentElement;
            }
            if (isFixedChrome) {
              violations.push({
                rule: "control-occluded",
                selector: describeEl(ctrl),
                text: snippet(ctrl),
                details: `rect=${fmtRect(kr)} occludedBy=${describeEl(hit)}`,
              });
            }
          }
        }
      }
    }

    // 6. ios-input-zoom & squished-control
    for (const field of Array.from(
      root.querySelectorAll(
        'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, textarea',
      ),
    )) {
      const fVis = isVisible(field);
      if (!fVis) continue;
      const fontSize = parseFloat(fVis.style.fontSize || "0");
      if (fontSize > 0 && fontSize < 15.9) {
        violations.push({
          rule: "ios-input-zoom",
          selector: describeEl(field),
          text: field.getAttribute("placeholder") ?? field.getAttribute("aria-label") ?? "",
          details: `fontSize=${fontSize}px < 16px`,
        });
      }
    }

    const buttonScopeEls = Array.from(root.querySelectorAll('main button, [role="dialog"] button'));
    if (root.closest("main, [role='dialog']")) {
      for (const b of Array.from(root.querySelectorAll("button"))) {
        if (!buttonScopeEls.includes(b)) buttonScopeEls.push(b);
      }
    }
    for (const btn of buttonScopeEls) {
      if (btn.hasAttribute("data-compact-control") || btn.getAttribute("role") === "switch") {
        continue;
      }
      const bVis = isVisible(btn);
      if (!bVis) continue;
      if (bVis.rect.height < params.minButtonHeightPx) {
        violations.push({
          rule: "squished-control",
          selector: describeEl(btn),
          text: snippet(btn),
          details: `height=${Math.round(bVis.rect.height)}px < ${params.minButtonHeightPx}px`,
        });
      }
    }

    return violations;
  };

  let hasAnimatedViolation = false;
  const root = resolveScopeRoot();
  if (!root) return { violations: [], hasAnimatedViolation: false };

  const seen = new Set<string>();
  const all: Array<LayoutViolation & { phase: string }> = [];
  const pushUnique = (list: LayoutViolation[], phase: string) => {
    for (const v of list) {
      const key = `${v.rule}|${v.selector}|${v.details}`;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push({ ...v, phase });
    }
  };

  pushUnique(collectOnce(root), "initial");

  // At maximum page scroll, ensure BottomNav / fixed chrome never permanently traps bottom <main> controls.
  if (
    !params.scope &&
    root === document.body &&
    Array.from(document.querySelectorAll('[role="dialog"]')).every((d) => !isVisible(d))
  ) {
    const prevY = window.scrollY;
    const maxY = Math.max(0, document.documentElement.scrollHeight - vh);
    if (maxY > 0) {
      try {
        window.scrollTo(0, maxY);
        const trapped: LayoutViolation[] = [];
        const mainEl = document.querySelector("main");
        for (const ctrl of Array.from(document.querySelectorAll("main button, main a"))) {
          const kVis = isVisible(ctrl);
          if (!kVis || kVis.style.pointerEvents === "none") continue;
          const kr = kVis.rect;
          if (kr.bottom <= 0 || kr.top >= vh) continue;
          const { clipL, clipT, clipR, clipB } = getClipBox(ctrl, mainEl);
          const hit = hitTestPoints(ctrl, kr, clipT, clipL, clipB, clipR);
          if (hit) {
            let cur: Element | null = hit;
            while (cur && cur !== document.body) {
              if (window.getComputedStyle(cur).position === "fixed" && !cur.closest("main")) {
                trapped.push({
                  rule: "control-occluded",
                  selector: describeEl(ctrl),
                  text: snippet(ctrl),
                  details: `rect=${fmtRect(kr)} occludedBy=${describeEl(hit)}`,
                });
                break;
              }
              cur = cur.parentElement;
            }
          }
        }
        pushUnique(trapped, "page-bottom");
      } finally {
        window.scrollTo(0, prevY);
      }
    }
  }

  if (params.checkDialogs) {
    const dialogs = Array.from(root.querySelectorAll('[role="dialog"]'));
    if (root.matches('[role="dialog"]')) dialogs.unshift(root);
    const savedScrolls: Array<{ el: Element; top: number }> = [];

    for (const dialog of dialogs) {
      if (!isVisible(dialog)) continue;
      const candidates = Array.from(dialog.querySelectorAll("*"));
      candidates.unshift(dialog);
      for (const el of candidates) {
        const st = window.getComputedStyle(el);
        if (
          (st.overflowY === "auto" || st.overflowY === "scroll") &&
          el.scrollHeight > el.clientHeight + tol
        ) {
          savedScrolls.push({ el, top: el.scrollTop });
          el.scrollTop = el.scrollHeight - el.clientHeight;
        }
      }
    }

    if (savedScrolls.length > 0) {
      try {
        pushUnique(collectOnce(root), "scrolled-bottom");
      } finally {
        for (const { el, top } of savedScrolls) {
          el.scrollTop = top;
        }
      }
    }
  }

  return { violations: all, hasAnimatedViolation };
}

export async function assertMobileLayoutHealthy(
  page: Page,
  label: string,
  opts: LayoutAuditOptions = {},
): Promise<void> {
  // Wait two rAFs for newly triggered CSS transitions to register, then wait briefly for animations to finish.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => {
            const anims =
              typeof document.getAnimations === "function" ? document.getAnimations() : [];
            const pending = anims.filter((a) => a.playState === "running");
            if (pending.length === 0) {
              resolve();
              return;
            }
            const timer = window.setTimeout(resolve, 350);
            Promise.allSettled(pending.map((a) => a.finished)).then(() => {
              window.clearTimeout(timer);
              resolve();
            });
          });
        });
      }),
  );

  const vp = page.viewportSize();
  const evalParams: RawAuditParams = {
    scope: opts.scope,
    ignoreSelectors: opts.ignoreSelectors ?? [],
    checkDialogs: opts.checkDialogs ?? true,
    minButtonHeightPx: opts.minButtonHeightPx ?? 30,
    expectedWidth: vp?.width ?? null,
    expectedHeight: vp?.height ?? null,
  };

  let result = await page.evaluate(runAuditInPage, evalParams);
  // Framer Motion layout FLIP uses rAF transforms rather than Web Animations, so allow one settle retry if a transformed element caused a violation.
  if (result.violations.length > 0 && result.hasAnimatedViolation) {
    await page.waitForTimeout(300);
    result = await page.evaluate(runAuditInPage, evalParams);
  }
  const allViolations = result.violations;

  if (allViolations.length > 0) {
    const formatted = allViolations
      .slice(0, 15)
      .map(
        (v, idx) =>
          `${idx + 1}. [${v.rule}] (${v.phase}) ${v.selector} — "${v.text}" — ${v.details}`,
      )
      .join("\n");
    const extra =
      allViolations.length > 15 ? `\n...and ${allViolations.length - 15} more violation(s).` : "";
    expect(allViolations, `Mobile layout violations on "${label}":\n${formatted}${extra}`).toEqual(
      [],
    );
  }
}
