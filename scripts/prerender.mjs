#!/usr/bin/env node
/**
 * prerender.mjs — bake the rendered page into the HTML so first paint is real.
 *
 * Every page is an empty shell (`<main id="app"></main>`) and the whole page is
 * drawn by app.js. That means nothing can paint until ~95KB of JS has executed,
 * which reads as a blank pause of a few hundred ms to a couple of seconds.
 *
 * This script drives headless Chrome to render each public page, lifts the
 * resulting `<main id="app">` inner HTML, and writes it into the source file.
 * app.js still renders on load and replaces it, so interactivity is unchanged —
 * the snapshot only decides what the first frame shows.
 *
 * Run:  node scripts/prerender.mjs            (all pages)
 *       node scripts/prerender.mjs pricing    (one page, by stem)
 *
 * Re-run after changing markup that lives above the fold. Entity-specific and
 * auth-gated pages are deliberately excluded: a snapshot of one supplier's
 * profile would be served to every other supplier.
 */
import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import path from 'node:path'
import os from 'node:os'

const run = promisify(execFile)
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const SITE = process.env.PRERENDER_ORIGIN || 'https://drinksearcher.net'
const CHROME = process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

// Pages whose content is the same for every visitor.
// Excluded on purpose: product.html, supplier-template.html, supplier-profile.html,
// venue-template.html, venue-profile.html, forum-thread.html, blog-post.html,
// guide.html (all take ?slug / ?name / ?id), and account, dashboard, admin,
// searcher-account, blog-admin, reset-password, 404 (auth-gated or error pages).
// bars-restaurants and events are excluded too: while their feature flags are off
// app.js redirects them to /drinks, so a snapshot would bake the drinks page in.
const PAGES = [
  'index',
  'drinks',
  'suppliers',
  'blog',
  'forum',
  'pricing',
  'about',
  'list-your-business',
  'signup',
  'signin',
  'privacy',
  'terms',
  'guide-rooftop-bars',
]

function htmlPath(stem) {
  return path.join(ROOT, `${stem}.html`)
}

/** Render a URL in headless Chrome and return the serialized DOM. */
async function dumpDom(url) {
  const dir = await import('node:fs/promises').then(fs =>
    fs.mkdtemp(path.join(os.tmpdir(), 'ds-prerender-')))
  const { stdout } = await run(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${dir}`,
    '--virtual-time-budget=9000',   // let app.js render and the first fetch settle
    '--dump-dom',
    url,
  ], { maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

/** Pull the inner HTML of <main id="app" ...>. */
function extractMain(dom) {
  const open = dom.match(/<main[^>]*id="app"[^>]*>/i)
  if (!open) return null
  const start = open.index + open[0].length
  // main is not nested in this codebase; first close wins.
  const end = dom.indexOf('</main>', start)
  if (end === -1) return null
  return dom.slice(start, end)
}

async function prerender(stem) {
  const file = htmlPath(stem)
  const source = await readFile(file, 'utf8')
  if (!/<main[^>]*id="app"[^>]*>/i.test(source)) {
    return { stem, skipped: 'no #app shell' }
  }

  const url = `${SITE}/${stem === 'index' ? '' : stem}`
  let dom
  try {
    dom = await dumpDom(url)
  } catch (err) {
    return { stem, error: `chrome failed: ${err.message.split('\n')[0]}` }
  }

  const inner = extractMain(dom)
  if (!inner || inner.trim().length < 400) {
    return { stem, skipped: 'rendered shell empty or too small' }
  }

  // Mark it so it is obvious in view-source that this content is a snapshot.
  const stamped = `<main id="app" class="page" data-prerendered="1">${inner.trim()}</main>`
  const next = source
    .replace(/<main[^>]*id="app"[^>]*>[\s\S]*?<\/main>/i, stamped)
    .replace(/\n{3,}/g, '\n\n')

  if (next === source) return { stem, skipped: 'no change' }
  await writeFile(file, next, 'utf8')
  return { stem, bytes: Buffer.byteLength(inner), written: true }
}

const only = process.argv.slice(2)
const targets = only.length ? only : PAGES
for (const stem of targets) {
  const res = await prerender(stem)
  const label = res.written
    ? `ok   ${String(res.bytes).padStart(7)}B`
    : `skip ${res.skipped || res.error || ''}`
  console.log(`${stem.padEnd(22)} ${label}`)
}
