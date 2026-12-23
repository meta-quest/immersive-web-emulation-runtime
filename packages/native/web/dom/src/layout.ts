/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Minimal box resolution for getComputedStyle (CSSOM §9 resolved values, DOM-3). There is no layout engine, but pages
// use a hidden helper element to have the browser turn a CSS length into pixels (`width: 25vw`, `left: 50%`,
// `calc(100% - 20px)`), then read `getComputedStyle(el).width`. For a connected element this resolves, from inline
// styles only (no cascade, no content, no padding or borders):
//   - width / height: lengths against the containing block (the viewport for the root, the canvas and what holds
//     it; the nearest positioned ancestor for absolute/fixed; the parent otherwise). `auto` is the containing
//     block's width for an in-flow block, 0 otherwise (no content to size it), as in a browser for an empty div.
//   - top / right / bottom / left of positioned elements: the used offsets, e.g. `top` of an absolute element with
//     only `bottom` set is `containingHeight - bottom - height`, as browsers report it.
// Everything else stays the inline declaration.

import { createStyle } from './css.ts';
import { viewport } from './env.ts';

interface StyledElement {
  localName?: string;
  isConnected?: boolean;
  parentElement?: StyledElement | null;
  _fillsWindow?: () => boolean;
  _style?: { cssText: string } | null;
  getAttribute?: (name: string) => string | null;
}

interface Box {
  width: number;
  height: number;
}

const ROOT_FONT_PX = 16;
const MAX_DEPTH = 64;

/** The element's inline declarations (its style attribute), as getComputedStyle reads them. */
export function inlineText(el: StyledElement): string {
  try {
    return el._style ? el._style.cssText : (el.getAttribute?.('style') ?? '');
  } catch {
    return '';
  }
}

function inline(el: StyledElement, name: string): string {
  return createStyle(inlineText(el), null, true)
    .getPropertyValue(name)
    .trim()
    .toLowerCase();
}

function positionOf(el: StyledElement): string {
  return inline(el, 'position') || 'static';
}

/** Parses and evaluates a CSS length (`12px`, `25vw`, `50%`, `calc(100% - 2 * 10px)`); null when unsupported. */
export function resolveLength(
  value: string,
  percentBase: number,
): number | null {
  const v = value.trim().toLowerCase();
  if (v === '' || v === 'auto') return null;
  const tokens = v.match(
    /-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:[a-z]+|%)?|[-+*/()]|calc|\S/g,
  );
  if (!tokens) return null;
  let i = 0;
  const vp = viewport();
  const unit = (tok: string): number | null => {
    const m = /^(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z]+|%)?$/.exec(tok);
    if (!m) return null;
    const n = Number(m[1]);
    switch (m[2] ?? '') {
      case '':
      case 'px':
        return n;
      case '%':
        return (n * percentBase) / 100;
      case 'vw':
        return (n * vp.width) / 100;
      case 'vh':
        return (n * vp.height) / 100;
      case 'vmin':
        return (n * Math.min(vp.width, vp.height)) / 100;
      case 'vmax':
        return (n * Math.max(vp.width, vp.height)) / 100;
      case 'em':
      case 'rem':
        return n * ROOT_FONT_PX;
      case 'pt':
        return (n * 96) / 72;
      case 'cm':
        return (n * 96) / 2.54;
      case 'mm':
        return (n * 96) / 25.4;
      case 'in':
        return n * 96;
      default:
        return null;
    }
  };
  // expr := term (('+'|'-') term)*; term := factor (('*'|'/') factor)*; factor := length | '(' expr ')' | calc(expr)
  const factor = (): number | null => {
    const tok = tokens[i++];
    if (tok === undefined) return null;
    if (tok === 'calc') {
      if (tokens[i++] !== '(') return null;
      const inner = expr();
      return tokens[i++] === ')' ? inner : null;
    }
    if (tok === '(') {
      const inner = expr();
      return tokens[i++] === ')' ? inner : null;
    }
    if (tok === '-') {
      const f = factor();
      return f === null ? null : -f;
    }
    return unit(tok);
  };
  const term = (): number | null => {
    let left = factor();
    while (left !== null && (tokens[i] === '*' || tokens[i] === '/')) {
      const op = tokens[i++];
      const right = factor();
      if (right === null) return null;
      left = op === '*' ? left * right : right === 0 ? null : left / right;
    }
    return left;
  };
  const expr = (): number | null => {
    let left = term();
    while (left !== null && (tokens[i] === '+' || tokens[i] === '-')) {
      const op = tokens[i++];
      const right = term();
      if (right === null) return null;
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };
  const result = expr();
  return result !== null && i === tokens.length && Number.isFinite(result)
    ? result
    : null;
}

function fillsWindow(el: StyledElement): boolean {
  try {
    return el._fillsWindow?.() === true;
  } catch {
    return false;
  }
}

/** The box an element's percentages and offsets resolve against. */
function containingBlock(el: StyledElement, depth: number): Box {
  const position = positionOf(el);
  const vp = viewport();
  if (position === 'fixed') return vp;
  let parent = el.parentElement ?? null;
  if (position === 'absolute') {
    while (parent && positionOf(parent) === 'static' && !fillsWindow(parent))
      parent = parent.parentElement ?? null;
  }
  return parent ? boxOf(parent, depth + 1) : vp;
}

/** The element's content box (inline sizes only). */
function boxOf(el: StyledElement, depth = 0): Box {
  const width = inline(el, 'width');
  const height = inline(el, 'height');
  if (fillsWindow(el) && !width && !height) return viewport();
  if (depth > MAX_DEPTH) return { width: 0, height: 0 };
  const cb = containingBlock(el, depth);
  const position = positionOf(el);
  const inFlowBlock = position === 'static' || position === 'relative';
  const w = resolveLength(width, cb.width);
  const h = resolveLength(height, cb.height);
  return {
    width: Math.max(0, w ?? (inFlowBlock ? cb.width : 0)),
    height: Math.max(0, h ?? 0),
  };
}

function px(n: number): string {
  return `${Math.round(n * 1000) / 1000}px`;
}

/**
 * The resolved values getComputedStyle reports for `el` beyond its inline declarations (property → value); empty
 * for an element that is not connected or not rendered.
 */
export function resolvedLayout(el: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const e = el as StyledElement;
  if (!e || e.isConnected !== true || inline(e, 'display') === 'none')
    return out;
  const box = boxOf(e);
  out.set('width', px(box.width));
  out.set('height', px(box.height));
  const position = positionOf(e);
  if (position === 'static') return out;
  const cb = containingBlock(e, 0);
  const offset = (name: string, base: number) =>
    resolveLength(inline(e, name), base);
  const top = offset('top', cb.height);
  const bottom = offset('bottom', cb.height);
  const left = offset('left', cb.width);
  const right = offset('right', cb.width);
  if (position === 'relative' || position === 'sticky') {
    const y = top ?? (bottom !== null ? -bottom : 0);
    const x = left ?? (right !== null ? -right : 0);
    out.set('top', px(y));
    out.set('bottom', px(-y));
    out.set('left', px(x));
    out.set('right', px(-x));
    return out;
  }
  // absolute / fixed: over-constrained offsets keep top and left (ltr), as browsers do.
  const y = top ?? (bottom !== null ? cb.height - bottom - box.height : 0);
  const x = left ?? (right !== null ? cb.width - right - box.width : 0);
  out.set('top', px(y));
  out.set('left', px(x));
  out.set('bottom', px(cb.height - y - box.height));
  out.set('right', px(cb.width - x - box.width));
  return out;
}
