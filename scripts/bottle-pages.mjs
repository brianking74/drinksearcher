#!/usr/bin/env node
/**
 * bottle-pages.mjs — one static, indexable page per bottle at /bottles/<slug>.
 *
 * Product pages used to be /product?name=<bottle>. One HTML file answering for
 * 125 bottles is not something a search engine can rank: every bottle shares a
 * title, a description and a canonical. This script gives each approved bottle
 * its own file.
 *
 * How the markup is produced: rather than hand-writing a template that drifts
 * from the real product page, it renders the live page in headless Chrome and
 * captures the rendered <main>. The result is byte-for-byte what app.js draws,
 * so the static first paint and the hydrated page match. app.js still re-renders
 * on load, picking up prices that changed since the last generation.
 *
 * Run:  node scripts/bottle-pages.mjs          (all approved bottles)
 *       node scripts/bottle-pages.mjs --limit 5
 *
 * Requires Chrome. Creates ./bottles/<slug>.html and rewrites the /bottles/
 * entries in sitemap.xml.
 */
import { execFile } from 'node:child_process'
import { readFile, writeFile, mkdir, readdir, unlink, mkdtemp } from 'node:fs/promises'
import { promisify } from 'node:util'
import path from 'node:path'
import os from 'node:os'

const run = promisify(execFile)
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const OUT = path.join(ROOT, 'bottles')
const SITE = process.env.PRERENDER_ORIGIN || 'https://drinksearcher.net'
const CHROME = process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const CONCURRENCY = Number(process.env.BOTTLE_CONCURRENCY || 5)
const LIMIT = (() => {
  const i = process.argv.indexOf('--limit')
  return i > -1 ? Number(process.argv[i + 1]) : Infinity
})()

// The anon key is public by design - it is already shipped to every browser in
// assets/js/supabase.js, and RLS is what protects the data.
async function apiConfig() {
  const src = await readFile(path.join(ROOT, 'assets/js/supabase.js'), 'utf8')
  const url = src.match(/SUPABASE_URL\s*=\s*'([^']+)'/)?.[1]
  const key = src.match(/SUPABASE_ANON_KEY\s*=\s*'([^']+)'/)?.[1]
  if (!url || !key) throw new Error('could not read Supabase config from assets/js/supabase.js')
  return { url, key }
}

async function approvedBottles() {
  const { url, key } = await apiConfig()
  const fields = 'slug,name,type,price,supplier_name,description,image,origin,abv,buy_url,availability,last_checked_at,check_status'
  const res = await fetch(
    `${url}/rest/v1/drinks?select=${fields}&status=eq.approved&slug=not.is.null&order=name`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } })
  if (!res.ok) throw new Error(`catalogue fetch failed: ${res.status} ${await res.text()}`)
  return res.json()
}

function money(price) {
  const raw = String(price || '').trim()
  if (!raw) return ''
  if (/^(free|enquire|tbc|n\/a)$/i.test(raw)) return raw
  const digits = raw.replace(/^hk\$/i, '').replace(/[,\s]/g, '')
  return /^\d+(\.\d+)?$/.test(digits) ? `HK$${Number(digits).toLocaleString('en-HK')}` : raw
}

async function dumpDom(url, budget) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ds-bottle-'))
  const { stdout } = await run(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', `--user-data-dir=${dir}`,
    `--virtual-time-budget=${budget}`, '--dump-dom', url,
  ], { maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

function extractMain(dom) {
  const open = dom.match(/<main[^>]*id="app"[^>]*>/i)
  if (!open) return null
  const start = open.index + open[0].length
  const end = dom.indexOf('</main>', start)
  return end === -1 ? null : dom.slice(start, end)
}

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Build the page shell from the real product page, retargeted at this bottle. */
async function shellFor(bottle) {
  let head = await readFile(path.join(ROOT, 'product.html'), 'utf8')
  const canonical = `${SITE}/bottles/${bottle.slug}`
  const title = `${bottle.name}${bottle.price ? ` — ${money(bottle.price)}` : ''} | DrinkSearcher`
  const desc = [
    bottle.name,
    bottle.supplier_name ? `from ${bottle.supplier_name}` : '',
    bottle.price ? `at ${money(bottle.price)}` : '',
    'in Hong Kong. Compare sellers, check availability and buy locally.',
  ].filter(Boolean).join(' ').slice(0, 300)

  head = head.replace(/<title>[\s\S]*?<\/title>/i, `<title>${esc(title)}</title>`)
  head = head.replace(/<meta name="description"[^>]*>/i, `<meta name="description" content="${esc(desc)}">`)
  head = head.replace(/<link rel="canonical"[^>]*>/i, '')
  head = head.replace(/<meta property="og:title"[^>]*>/i, `<meta property="og:title" content="${esc(bottle.name)}">`)
  head = head.replace(/<meta property="og:description"[^>]*>/i, `<meta property="og:description" content="${esc(desc)}">`)

  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: bottle.name,
    ...(bottle.description ? { description: String(bottle.description).slice(0, 500) } : {}),
    ...(bottle.image ? { image: bottle.image } : {}),
    ...(bottle.type ? { category: bottle.type } : {}),
    ...(bottle.origin ? { countryOfOrigin: bottle.origin } : {}),
    ...(bottle.supplier_name ? { brand: { '@type': 'Brand', name: bottle.supplier_name } } : {}),
    ...(money(bottle.price) ? {
      offers: {
        '@type': 'Offer',
        priceCurrency: 'HKD',
        price: String(bottle.price).replace(/[^\d.]/g, '') || undefined,
        availability: /in stock/i.test(bottle.availability || '') || !bottle.availability
          ? 'https://schema.org/InStock' : 'https://schema.org/LimitedAvailability',
        ...(bottle.buy_url ? { url: bottle.buy_url } : {}),
        seller: bottle.supplier_name ? { '@type': 'Organization', name: bottle.supplier_name } : undefined,
      },
    } : {}),
  }

  const extra = `<link rel="canonical" href="${canonical}">
<meta property="og:type" content="product">
<meta property="og:url" content="${canonical}">
<script type="application/ld+json">${JSON.stringify(ld)}</script>
</head>`
  head = head.replace('</head>', extra)

  // These files live one directory down, so every asset path must be root-absolute.
  head = head.replace(/(href|src)="assets\//g, '$1="/assets/')
  return head
}

/** Swap the empty shell for the captured markup + the same scripts. */
function assemble(headHtml, inner) {
  const scripts = headHtml.match(/<script src="[^"]+"><\/script>/g) || []
  let body = headHtml.slice(headHtml.indexOf('<body'))
  body = body.replace(/<main[^>]*id="app"[^>]*>[\s\S]*?<\/main>/i,
    `<main id="app" class="page" data-page="product" data-prerendered="1">${inner.trim()}</main>`)
  body = body.replace(/(href|src)="assets\//g, '$1="/assets/')
  body = body.replace(/<script src="(?!\/assets)/g, '<script src="/')
  return headHtml.slice(0, headHtml.indexOf('<body')) + body
}

async function renderOne(bottle) {
  const url = `${SITE}/product?name=${encodeURIComponent(bottle.slug)}`
  let last
  // A second and third pass use a longer budget. Under several concurrent
  // Chromes the first dump sometimes lands before app.js has painted, and the
  // shell is only the empty placeholder.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const dom = await dumpDom(url, attempt === 1 ? 12000 : 20000)
      const inner = extractMain(dom)
      if (!inner || inner.trim().length < 600) {
        throw new Error(`empty render (${inner ? inner.trim().length : 0}B)`)
      }
      const head = await shellFor(bottle)
      const html = assemble(head, inner)
      await writeFile(path.join(OUT, `${bottle.slug}.html`), html, 'utf8')
      return Buffer.byteLength(inner)
    } catch (err) {
      last = err
      if (attempt < 3) {
        console.log(`retry ${attempt}          /bottles/${bottle.slug} — ${err.message.split('\n')[0]}`)
      }
    }
  }
  throw last
}

async function rewriteSitemap(bottles) {
  const file = path.join(ROOT, 'sitemap.xml')
  const current = await readFile(file, 'utf8')
  const stripped = current.replace(/\s*<url><loc>https:\/\/drinksearcher\.net\/bottles\/[^<]*<\/loc>[\s\S]*?<\/url>/g, '')
  const entries = bottles
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .map(b => `  <url><loc>https://drinksearcher.net/bottles/${b.slug}</loc><changefreq>weekly</changefreq><priority>0.5</priority></url>`)
    .join('\n')
  await writeFile(file, stripped.replace('</urlset>', `${entries}\n</urlset>`), 'utf8')
}

async function main() {
  await mkdir(OUT, { recursive: true })
  const all = await approvedBottles()
  // The product page refuses a listing whose link check marked it dead, and
  // the snapshot of that refusal is the short "Bottle not found" stub. Keeping
  // it would fail the run (the stub is under 600 bytes) and publish a page the
  // site itself will not show.
  const skipped = all.filter(b => b.slug && b.check_status === 'dead')
  const bottles = all.filter(b => b.slug && b.check_status !== 'dead').slice(0, LIMIT)
  console.log(`bottles: ${bottles.length} to render, ${skipped.length} skipped (dead link)`)
  for (const b of skipped) console.log(`skip            /bottles/${b.slug} — dead link`)

  const results = { ok: 0, failed: [] }
  const queue = [...bottles]
  async function worker() {
    while (queue.length) {
      const bottle = queue.shift()
      try {
        const bytes = await renderOne(bottle)
        results.ok++
        console.log(`ok   ${String(bytes).padStart(6)}B  /bottles/${bottle.slug}`)
      } catch (err) {
        results.failed.push(`${bottle.slug}: ${err.message}`)
        console.log(`fail            /bottles/${bottle.slug} — ${err.message}`)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, bottles.length) }, worker))

  // Drop pages for bottles that left the catalogue. Only safe on a full run -
  // a --limit run would delete every page it did not touch.
  if (LIMIT === Infinity) {
    const keep = new Set(bottles.map(b => `${b.slug}.html`))
    for (const file of await readdir(OUT)) {
      if (file.endsWith('.html') && !keep.has(file)) await unlink(path.join(OUT, file))
    }
  }

  await rewriteSitemap(bottles.filter(b => !results.failed.some(f => f.startsWith(b.slug + ':'))))
  console.log(`\ndone: ${results.ok} pages, ${results.failed.length} failed, ${skipped.length} skipped`)
  if (results.failed.length) process.exitCode = 1
}

main().catch(err => { console.error(err); process.exit(1) })
