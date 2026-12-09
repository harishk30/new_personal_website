#!/usr/bin/env node
/*
 * Build step that makes the site readable by agents and other non-JavaScript clients.
 *
 * It runs after `react-scripts build`, renders every route of the real app in jsdom,
 * and writes, into build/:
 *   - <route>.md            Markdown copy of each page (index.md for the homepage)
 *   - <route>.html          the normal app shell, plus the page's text in a block that is
 *                           hidden as soon as JavaScript runs, so people see no difference
 *   - llms.txt, llms-full.txt, sitemap.xml, robots.txt
 *
 * Every route in src/index.js is included and listed in llms.txt and sitemap.xml.
 *
 * Any failure is reported and skipped: this step never fails the site build.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const SITE_URL = 'https://www.harishkk.com';
const ROOT = path.join(__dirname, '..');
const BUILD = path.join(ROOT, 'build');
const RENDER_TIMEOUT_MS = 30000;

function routesFromSource() {
  const index = fs.readFileSync(path.join(ROOT, 'src/index.js'), 'utf8');
  const routes = [];
  for (const match of index.matchAll(/<Route\s+path="([^"]+)"\s+element=\{(.*?)\}\s*\/>/g)) {
    const [, route, element] = match;
    if (/<Legacy\w*/.test(element) || /<Navigate\b/.test(element)) continue; // redirects
    routes.push(route);
  }
  return routes;
}

function serve(dir, shell) {
  const types = { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml' };
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = path.join(dir, urlPath);
    if (file.startsWith(dir) && fs.existsSync(file) && fs.statSync(file).isFile() && urlPath !== '/index.html') {
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(shell);
    }
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function installBrowserStubs(window) {
  const mediaQuery = query => ({
    matches: false, media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; },
  });
  window.matchMedia = mediaQuery;
  window.requestAnimationFrame = () => 0;
  window.cancelAnimationFrame = () => {};
  window.scrollTo = () => {};
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
  // A 2D context that accepts every call and draws nothing (for the homepage background animation).
  const noop = () => {};
  const gradient = { addColorStop: noop };
  const context = new Proxy({}, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return () => ({ width: 0 });
      if (prop === 'getImageData' || prop === 'createImageData') return () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 });
      if (/^create\w*(Gradient|Pattern)$/.test(String(prop))) return () => gradient;
      return noop;
    },
    set(target, prop, value) { target[prop] = value; return true; },
  });
  window.HTMLCanvasElement.prototype.getContext = () => context;
  class NoopObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
  window.ResizeObserver = NoopObserver;
  window.IntersectionObserver = NoopObserver;
}

async function render(JSDOM, VirtualConsole, origin, route) {
  // Keep the app's console output (e.g. chart sizing warnings) out of the build log.
  const virtualConsole = new VirtualConsole();
  const errors = [];
  virtualConsole.on('jsdomError', error => errors.push(error.message));
  const dom = await JSDOM.fromURL(origin + route, {
    virtualConsole,
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: false,
    beforeParse: installBrowserStubs,
  });
  const { document } = dom.window;
  const started = Date.now();
  let lastSize = -1;
  let stableSince = Date.now();
  // Wait for React to render, lazy article chunks to load, and the DOM to settle.
  for (;;) {
    await new Promise(r => setTimeout(r, 100));
    const root = document.getElementById('root');
    const ready = root && root.children.length && !document.querySelector('[aria-busy="true"]') &&
      (!route.startsWith('/writing/') || document.querySelector('main article'));
    const size = root ? root.innerHTML.length : 0;
    if (size !== lastSize) { lastSize = size; stableSince = Date.now(); }
    if (ready && Date.now() - stableSince > 400) {
      // On the homepage, open "et al." / "show more" disclosures so nothing is left out.
      const closed = route === '/' ? [...document.querySelectorAll('button[aria-expanded="false"]')] : [];
      if (!closed.length) break;
      closed.forEach(button => button.click());
      stableSince = Date.now();
      continue;
    }
    if (Date.now() - started > RENDER_TIMEOUT_MS) {
      dom.window.close();
      throw new Error(`timed out rendering ${route}${errors.length ? ` (${errors[0]})` : ''}`);
    }
  }
  return dom;
}

// Copy of the page's main content with interactive chrome removed and only meaningful attributes kept.
function cleanContent(document, route) {
  const source = (route.startsWith('/writing/') && document.querySelector('main article')) || document.querySelector('main') || document.getElementById('root');
  const node = source.cloneNode(true);
  node.querySelectorAll('script, style, svg, canvas, dialog, noscript, .skip-link').forEach(el => el.remove());
  // Decorative elements go, but keep visual separators such as " · " between a date and a link.
  node.querySelectorAll('[aria-hidden="true"]').forEach(el => {
    if (/^[\s·|•,–—/]+$/.test(el.textContent) && !el.querySelector('img')) el.removeAttribute('aria-hidden'); else el.remove();
  });
  // Buttons that only reveal more of something (e.g. "et al.") or copy text: keep their text only if it's content.
  node.querySelectorAll('button').forEach(button => {
    const keep = button.querySelector('img, figure, p');
    if (keep) button.replaceWith(...button.childNodes); else button.remove();
  });
  node.querySelectorAll('*').forEach(el => {
    for (const attr of [...el.attributes]) {
      const keep = ['id', 'href', 'src', 'alt', 'title', 'datetime', 'colspan', 'rowspan', 'scope', 'start', 'value'];
      if (!keep.includes(attr.name)) el.removeAttribute(attr.name);
    }
    if (el.tagName === 'A' && el.getAttribute('href')?.startsWith('/')) el.setAttribute('href', SITE_URL + el.getAttribute('href'));
    if (el.tagName === 'A' && el.getAttribute('href')?.startsWith('#')) el.setAttribute('href', SITE_URL + (route === '/' ? '/' : route) + el.getAttribute('href'));
    if (el.tagName === 'IMG') {
      const src = el.getAttribute('src') || '';
      el.setAttribute('src', new URL(src, SITE_URL + route).href);
    }
  });
  // Empty wrappers left after stripping (charts drawn as SVG, icon-only links) add nothing.
  node.querySelectorAll('div, span, figure').forEach(el => {
    if (!el.textContent.trim() && !el.querySelector('img')) el.remove();
  });
  return node;
}

function toMarkdown(node) {
  const out = [];
  const PROSE = /^(P|H[1-6]|STRONG|B|EM|I|A|CODE)$/;
  const FORMATTING = /^(STRONG|B|EM|I|CODE|SUP|SUB|BR)$/;
  const inline = el => {
    // Outside prose, elements placed side by side (link rows, caption spans, list labels)
    // have no text between them; add a separator so they don't run together.
    let text = '';
    let previous = null;
    for (const child of el.childNodes) {
      if (child.nodeType === 3 && child.textContent.trim()) previous = null;
      if (child.nodeType !== 1) { text += renderInline(child); continue; }
      const rendered = renderInline(child);
      if (!rendered.trim()) continue;
      if (previous && !PROSE.test(el.tagName) && !FORMATTING.test(child.tagName) && !FORMATTING.test(previous.tagName)) {
        text += previous.tagName === 'A' && child.tagName === 'A' ? ' · ' : (child.tagName === 'IMG' || previous.tagName === 'IMG') ? ' ' : ' — ';
      }
      text += rendered;
      previous = child;
    }
    return text.replace(/[ \t\n]+/g, ' ');
  };
  function renderInline(n) {
    if (n.nodeType === 3) return n.textContent;
    if (n.nodeType !== 1) return '';
    const tag = n.tagName.toLowerCase();
    const text = inline(n);
    if (tag === 'a') return text.trim() ? `[${text.trim()}](${n.getAttribute('href')})` : '';
    if (tag === 'strong' || tag === 'b') return text.trim() ? `**${text.trim()}**` : text;
    if (tag === 'em' || tag === 'i') return text.trim() ? `*${text.trim()}*` : text;
    if (tag === 'code') return '`' + n.textContent + '`';
    if (tag === 'img') return `![${n.getAttribute('alt') || ''}](${n.getAttribute('src')})`;
    if (tag === 'br') return '\n';
    return text;
  }
  function block(n, depth = 0) {
    if (n.nodeType === 3) { if (n.textContent.trim()) out.push(n.textContent.trim()); return; }
    if (n.nodeType !== 1) return;
    const tag = n.tagName.toLowerCase();
    const heading = /^h([1-6])$/.exec(tag);
    if (heading) { out.push('#'.repeat(Number(heading[1])) + ' ' + inline(n).replace(/\*\*|(^|\s)\*|\*(\s|$)/g, '$1$2').trim()); return; }
    if (tag === 'p') { const t = inline(n).trim(); if (t) out.push(t); return; }
    if (tag === 'img') { out.push(renderInline(n)); return; }
    if (tag === 'pre') { out.push('```\n' + n.textContent.trim() + '\n```'); return; }
    if (tag === 'ul' || tag === 'ol') {
      const items = [...n.children].filter(c => c.tagName === 'LI');
      const start = Number(n.getAttribute('start') || 1);
      out.push(items.map((li, i) => {
        const marker = tag === 'ol' ? `${li.getAttribute('value') || start + i}.` : '-';
        const nested = [...li.children].filter(c => c.tagName === 'UL' || c.tagName === 'OL');
        nested.forEach(c => c.remove());
        let line = '  '.repeat(depth) + marker + ' ' + inline(li).trim();
        for (const child of nested) {
          const saved = out.length; block(child, depth + 1);
          line += '\n' + out.splice(saved).join('\n');
        }
        return line;
      }).join('\n'));
      return;
    }
    if (tag === 'table') {
      const rows = [...n.querySelectorAll('tr')].map(tr => [...tr.children].map(c => inline(c).trim().replace(/\|/g, '\\|')));
      if (rows.length) {
        const width = Math.max(...rows.map(r => r.length));
        const pad = r => [...r, ...Array(width - r.length).fill('')];
        out.push(['| ' + pad(rows[0]).join(' | ') + ' |', '|' + ' --- |'.repeat(width), ...rows.slice(1).map(r => '| ' + pad(r).join(' | ') + ' |')].join('\n'));
      }
      return;
    }
    if (tag === 'figcaption' || tag === 'time') { const t = inline(n).trim(); if (t) out.push(t); return; }
    // Containers: if they only hold inline content, emit it as one paragraph.
    const hasBlock = [...n.children].some(c => /^(P|DIV|SECTION|ARTICLE|HEADER|NAV|FIGURE|UL|OL|TABLE|PRE|H[1-6]|BLOCKQUOTE|MAIN|FOOTER)$/.test(c.tagName));
    if (!hasBlock) { const t = inline(n).trim(); if (t) out.push(t); return; }
    [...n.childNodes].forEach(c => block(c, depth));
  }
  block(node);
  return out.join('\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// Markdown starting with the page's H1 (or its title), followed by a link back to the page.
function withSource(markdown, title, route) {
  const blocks = markdown.split('\n\n');
  const h1 = blocks.findIndex(b => /^# /.test(b));
  const heading = h1 >= 0 ? blocks.splice(h1, 1)[0] : `# ${title.replace(/ \| Harish Krishnakumar$/, '')}`;
  return [heading, `Source: ${SITE_URL}${route === '/' ? '/' : route}`, ...blocks].join('\n\n');
}

// Name and one-line summary for llms.txt, taken from the page when its <title> or
// description is the site-wide default.
function summarize(page, defaults) {
  const h1 = /^# (.+)$/m.exec(page.markdown)?.[1];
  const firstHeading = /^#{1,3} (.+)$/m.exec(page.markdown)?.[1];
  const fromRoute = page.route.split('/').pop().replace(/-/g, ' ').replace(/^\w/, c => c.toUpperCase());
  const pageHeading = [h1, firstHeading].find(h => h && h !== defaults.title);
  const name = page.title === defaults.title ? (pageHeading || fromRoute || page.title) : page.title.replace(/ \| Harish Krishnakumar$/, '');
  let summary = page.description;
  if (!summary || summary === defaults.description) {
    const paragraph = page.markdown.split('\n\n').find(b => !/^(#|!|\[|-|\d+\.|\||Source:|Table of contents)/.test(b) && b.length > 60) || '';
    const plain = paragraph.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]/g, '');
    summary = plain.length > 220 ? plain.slice(0, plain.lastIndexOf(' ', 217)) + '…' : plain;
  }
  return { name, summary };
}

function pageFile(route, ext) {
  return route === '/' ? `index${ext}` : route.slice(1) + ext;
}

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function pageHtml(shell, { route, title, description, contentHtml }) {
  const url = SITE_URL + (route === '/' ? '/' : route);
  const md = SITE_URL + '/' + pageFile(route, '.md');
  const head = [
    '<!--agent-files-->',
    `<link rel="canonical" href="${url}">`,
    `<link rel="alternate" type="text/markdown" href="${md}" title="Markdown version">`,
    `<link rel="alternate" type="text/plain" href="${SITE_URL}/llms.txt" title="Site index for language models">`,
    // People with JavaScript get the normal app; the text below is only for clients that don't run it.
    '<script>document.documentElement.classList.add(\'js-enabled\')</script>',
    '<style>.js-enabled .agent-content{display:none}</style>',
    '<!--/agent-files-->',
  ].join('');
  const body = `<!--agent-files--><div class="agent-content"><p>Markdown version of this page: <a href="${md}">${md}</a>. Index of the whole site: <a href="${SITE_URL}/llms.txt">${SITE_URL}/llms.txt</a>.</p>` +
    `<nav><a href="${SITE_URL}/">Home</a> · <a href="${SITE_URL}/#blog">Blog</a> · <a href="${SITE_URL}/#research">Research</a> · <a href="${SITE_URL}/photography">Photography</a></nav>` +
    `${contentHtml}</div><!--/agent-files-->`;
  return shell
    .replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtml(title)}</title>`)
    .replace(/<meta name="description" content="[^"]*"\s*\/?>/, () => `<meta name="description" content="${escapeHtml(description)}"/>`)
    .replace('</head>', () => head + '</head>')
    .replace(/(<noscript>|<div id="root"><\/div>)/, match => body + match);
}

function writeFile(relative, contents) {
  const file = path.join(BUILD, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

async function main() {
  const { JSDOM, VirtualConsole } = require('jsdom');
  // The app shell as react-scripts wrote it (re-runs strip what an earlier run added).
  const shell = fs.readFileSync(path.join(BUILD, 'index.html'), 'utf8').replace(/<!--agent-files-->[\s\S]*?<!--\/agent-files-->/g, '');
  const server = await serve(BUILD, shell);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const pages = [];
  try {
    for (const route of routesFromSource()) {
      let dom;
      try {
        dom = await render(JSDOM, VirtualConsole, origin, route);
        const { document } = dom.window;
        const content = cleanContent(document, route);
        const title = document.title;
        const description = document.querySelector('meta[name="description"]')?.getAttribute('content') || '';
        const markdown = toMarkdown(content);
        pages.push({ route, title, description, markdown });
        writeFile(pageFile(route, '.md'), withSource(markdown, title, route));
        writeFile(pageFile(route, '.html'), pageHtml(shell, { route, title, description, contentHtml: content.outerHTML }));
        console.log(`agent-files: ${route} (${markdown.length.toLocaleString()} chars of Markdown)`);
      } catch (error) {
        console.warn(`agent-files: skipped ${route}: ${error.message}`);
      } finally {
        dom?.window.close();
      }
    }
  } finally {
    server.close();
  }
  if (!pages.length) throw new Error('no pages rendered');

  const listed = pages;
  const home = pages.find(p => p.route === '/');
  const writing = listed.filter(p => p.route.startsWith('/writing/'));
  const other = listed.filter(p => p.route !== '/' && !p.route.startsWith('/writing/'));
  const bio = home ? home.markdown.split('\n\n').filter(b => !b.startsWith('#') && !b.startsWith('[') && b.length > 80).slice(0, 2).join('\n\n') : '';
  const defaults = { title: home?.title, description: home?.description };
  const entry = p => {
    const { name, summary } = summarize(p, defaults);
    return `- [${name}](${SITE_URL}/${pageFile(p.route, '.md')})${summary ? `: ${summary}` : ''}`;
  };
  writeFile('llms.txt', [
    '# Harish Krishnakumar',
    '',
    `> Personal site of Harish Krishnakumar: research on reinforcement learning, multimodal reasoning, and AI for science, plus writing and astrophotography. Every page below is available as Markdown.`,
    '',
    bio,
    '',
    '## Pages',
    '',
    ...(home ? [`- [Home: bio, blog list, and selected research](${SITE_URL}/index.md)`] : []),
    ...other.map(entry),
    '',
    '## Writing',
    '',
    ...writing.map(entry),
    '',
    '## Optional',
    '',
    `- [All listed pages in one file](${SITE_URL}/llms-full.txt)`,
    `- [Sitemap](${SITE_URL}/sitemap.xml)`,
    '',
  ].join('\n'));
  writeFile('llms-full.txt', listed.map(p => withSource(p.markdown, p.title, p.route)).join('\n\n---\n\n'));
  writeFile('sitemap.xml', [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...listed.map(p => `  <url><loc>${SITE_URL}${p.route === '/' ? '/' : p.route}</loc></url>`),
    '</urlset>',
    '',
  ].join('\n'));
  writeFile('robots.txt', `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}/sitemap.xml\n`);
  console.log(`agent-files: wrote llms.txt, llms-full.txt, sitemap.xml, robots.txt (${listed.length} listed pages)`);
}

main().catch(error => {
  console.warn(`agent-files: skipped agent-readable files: ${error.stack || error.message}`);
});
