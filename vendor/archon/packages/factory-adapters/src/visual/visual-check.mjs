// OWF's visual check driver (P07-06b). Run by the trusted executor with Node:
//   node visual-check.mjs <config.json>
// It opens each page at each width in the project's own Chromium (through the project's
// installed Playwright), saves a full-page screenshot, and measures what the design rules are
// judged on: text colours and their contrast, background colours, interactive target sizes,
// horizontal overflow and basic accessibility. It judges nothing itself; OWF does.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const runner = createRequire(config.runnerPackageJson);
const playwright = createRequire(runner.resolve('playwright/package.json'));
const { chromium } = playwright('playwright-core');

/** Runs in the page: what each visible element looks like. */
function measure() {
  const visible = el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const selector = el => {
    if (el.id) return `#${el.id}`;
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      const siblings = node.parentElement
        ? [...node.parentElement.children].filter(c => c.tagName === node.tagName)
        : [];
      const index = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(node) + 1})` : '';
      parts.unshift(`${node.tagName.toLowerCase()}${index}`);
      node = node.parentElement;
    }
    return parts.join(' > ');
  };
  const parse = c => {
    const m = c.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/);
    return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
  };
  const background = el => {
    for (let node = el; node; node = node.parentElement) {
      const c = parse(getComputedStyle(node).backgroundColor);
      if (c && c.a > 0) return c;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  const hex = c =>
    `#${[c.r, c.g, c.b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
  const texts = [];
  const backgrounds = new Set();
  for (const el of document.querySelectorAll('body *')) {
    if (!visible(el)) continue;
    const own = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim() !== '');
    const bg = parse(getComputedStyle(el).backgroundColor);
    if (bg && bg.a > 0) backgrounds.add(hex(bg));
    if (!own) continue;
    const fg = parse(getComputedStyle(el).color);
    if (!fg) continue;
    texts.push({
      selector: selector(el),
      color: hex(fg),
      background: hex(background(el)),
      text: el.textContent.trim().slice(0, 80),
    });
  }
  const bodyBg = parse(getComputedStyle(document.body).backgroundColor);
  if (bodyBg && bodyBg.a > 0) backgrounds.add(hex(bodyBg));
  const targets = [
    ...document.querySelectorAll('button, a[href], input, select, textarea, [role="button"]'),
  ]
    .filter(visible)
    .map(el => {
      const r = el.getBoundingClientRect();
      return { selector: selector(el), width: Math.round(r.width), height: Math.round(r.height) };
    });
  const accessibility = [];
  if (!document.documentElement.getAttribute('lang'))
    accessibility.push({ selector: 'html', problem: 'the page has no lang' });
  for (const img of document.querySelectorAll('img'))
    if (!img.hasAttribute('alt'))
      accessibility.push({ selector: selector(img), problem: 'an image has no alt text' });
  for (const el of document.querySelectorAll('button, a[href], [role="button"]'))
    if (!(el.textContent.trim() || el.getAttribute('aria-label') || el.getAttribute('title')))
      accessibility.push({ selector: selector(el), problem: 'a control has no accessible name' });
  return {
    texts,
    backgrounds: [...backgrounds],
    targets,
    accessibility,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  };
}

const browser = await chromium.launch({ headless: true });
const views = [];
try {
  for (const page of config.pages) {
    for (const width of config.widths) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const tab = await context.newPage();
      await tab.goto(new URL(page.path, config.baseUrl).href, { waitUntil: 'load' });
      const screenshot = join(config.outDir, `${page.name}-${width}.png`);
      mkdirSync(config.outDir, { recursive: true });
      await tab.screenshot({ path: screenshot, fullPage: true });
      views.push({
        page: page.name,
        path: page.path,
        width,
        screenshot,
        ...(await tab.evaluate(measure)),
      });
      await context.close();
    }
  }
} finally {
  await browser.close();
}
writeFileSync(join(config.outDir, 'result.json'), JSON.stringify({ views }, null, 2));
