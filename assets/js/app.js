function $(sel, root = document) { return root.querySelector(sel); }
function $$(sel, root = document) { return Array.from(root.querySelectorAll(sel)); }
// HTML-escape helper. Must live at global scope here: premium.js defines its own
// `safe` inside an IIFE, so app.js cannot see it. Without this, every error
// handler that calls safe() throws "safe is not defined" and swallows the real
// error message (the user saw "Signing in…" stuck with no feedback).
function safe(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, function(c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

// Normalise any image URL through Cloudinary so every image renders at a
// consistent size/aspect regardless of source: managed uploads get the standard
// transform injected, remote URLs are auto-fetched + transformed on first load.
function dsImage(url, mode = 'bottle') {
  const src = String(url || '').trim();
  if (!src || src.startsWith('data:') || src.startsWith('assets/') || src.startsWith('/')) return src;
  const transforms = mode === 'scene'
    ? 'c_fill,w_800,h_800,g_center,f_auto,q_auto'
    : 'c_pad,w_800,h_800,b_white,f_auto,q_auto';
  if (src.includes('res.cloudinary.com')) {
    const m = src.match(/\/image\/upload\/([^/]+)/);
    if (m && !m[1].includes('_')) return src.replace('/image/upload/', `/image/upload/${transforms}/`);
    return src;
  }
  if (/^https?:\/\//i.test(src)) {
    return `https://res.cloudinary.com/rqokncht/image/fetch/${transforms}/${encodeURIComponent(src)}`;
  }
  return src;
}

// Rehost a remote image on Cloudinary via the upload-image Edge Function
// (signed, server-side; requires a signed-in admin for the rehost slot).
// Falls back to the original URL on any failure.
async function dsUploadImage(url) {
  const src = String(url || '').trim();
  if (!src || !/^https?:\/\//i.test(src)) return src;
  try {
    const session = await sb.auth.getSession();
    const token = session.data?.session?.access_token;
    if (!token) return src; // not signed in — leave the original URL
    const res = await fetch(`${SUPABASE_URL}/functions/v1/upload-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ slot: 'rehost', file: src })
    });
    if (!res.ok) return src;
    const data = await res.json();
    return (data && data.url) || src;
  } catch { return src; }
}

// Re-display a one-shot dashboard notice that survives the post-import re-render.
function takeImportNotice() {
  const m = sessionStorage.getItem('ds_import_notice');
  sessionStorage.removeItem('ds_import_notice');
  return m || '';
}

// Same pattern for the catalogue panel: a re-render wipes the DOM, so the result
// of a save/sync is parked in sessionStorage and read back on the next paint.
function setCatalogueNotice(html) { try { sessionStorage.setItem('ds_catalogue_notice', html || ''); } catch (e) {} }
function takeCatalogueNotice() {
  const m = sessionStorage.getItem('ds_catalogue_notice');
  sessionStorage.removeItem('ds_catalogue_notice');
  return m || '';
}

// Best-effort transactional email — never blocks the action on email failure.
async function sendEmail(payload) {
  try {
    await fetch('https://kktlbznmhxaortogqspy.supabase.co/functions/v1/send-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (e) { /* email is best-effort */ }
}

// Approvals arrive one at a time from the moderation screen, so a 10-item
// import produced 10 separate "your drink is live" emails. Buffer them per
// supplier and send a single summary once the approvals stop arriving.
const _statusEmailBuffer = new Map();
const STATUS_EMAIL_DELAY_MS = 30000;

async function sendDrinkStatusEmail(drinkId, status) {
  try {
    const { data: d } = await sb.from('drinks').select('name, submitted_by, supplier_id').eq('id', drinkId).single();
    if (!d) return;
    const key = String(d.submitted_by || d.supplier_id || 'unknown') + ':' + status;
    const buf = _statusEmailBuffer.get(key) || {
      names: [],
      userId: d.submitted_by || null,
      supplierId: d.supplier_id || null,
      timer: null
    };
    if (d.name && buf.names.indexOf(d.name) === -1) buf.names.push(d.name);
    clearTimeout(buf.timer);
    buf.timer = setTimeout(async () => {
      _statusEmailBuffer.delete(key);
      const names = buf.names.slice(0, 20);
      await sendEmail({
        template: 'drink_status',
        data: { names, count: buf.names.length, status },
        userId: buf.userId,
        supplierId: buf.supplierId
      });
    }, STATUS_EMAIL_DELAY_MS);
    _statusEmailBuffer.set(key, buf);
  } catch (e) { /* best-effort */ }
}

async function sendEventStatusEmail(eventId, status) {
  try {
    const { data: e } = await sb.from('events').select('name, submitted_by').eq('id', eventId).single();
    if (!e) return;
    await sendEmail({ template: 'event_status', data: { eventName: e.name, status }, userId: e.submitted_by || null });
  } catch (e) { /* best-effort */ }
}

// In-memory current-user cache, hydrated from Supabase (dsAuth) on page load
// and refreshed on sign-in/sign-up. Every other helper reads this cache.
let _currentUser = null;
// Listing-cap snapshot for the dashboard (limit + live server count), refreshed
// on every dashboard render so the "add another row" guard reflects reality.
let _listingCap = { limit: window.dsFreeListingLimit ? window.dsFreeListingLimit() : 25, count: 0 };

async function hydrateCurrentUser() {
  try { _currentUser = await dsAuth.getCurrentUser(); } catch { _currentUser = null; }
  return _currentUser;
}

// In-memory cache of saved composite ids ("drink:slug"), hydrated from Supabase
// so isSaved()/saveButton() can stay synchronous during render.
let _savedItemIds = null;
async function hydrateSavedItems() {
  try { _savedItemIds = new Set((await fetchSavedItems()).map(i => i.id)); }
  catch { _savedItemIds = new Set(); }
  syncSaveButtons();
}

const storage = {
  // Auth: Supabase-backed via the in-memory cache above.
  getCurrentUserEmail() { return _currentUser ? _currentUser.email : ''; },
  getCurrentUser() { return _currentUser; },
  setCurrentUser(user) { _currentUser = user || null; },
  signUp() { return { ok: false, message: 'Use the signup form.' }; },
  signIn() { return { ok: false, message: 'Use the signin form.' }; },
  signOut() {
    _currentUser = null;
    // Memory alone was not enough: the Supabase session persisted and the user
    // came back signed in after a reload. Best-effort here; use signOutNow()
    // whenever you can await.
    try { if (typeof sb !== 'undefined' && sb && sb.auth) sb.auth.signOut(); } catch (e) { /* noop */ }
  },
  isAdmin() { return !!(_currentUser && _currentUser.role === 'admin'); },

  // Saved items are Supabase-backed (saved_items); see fetchSavedItems() in supabase.js.
  async updateCurrentUserProfile(data) {
    const current = this.getCurrentUser();
    if (!current) return null;
    try { await dsAuth.updateProfile({ name: data.name, city: data.city }); }
    catch (e) { console.warn('Profile update failed:', e); }
    _currentUser = { ...current, name: data.name || current.name, city: data.city || current.city };
    return _currentUser;
  },
  setPendingSave(item) {
    localStorage.setItem('ds_pending_save', JSON.stringify(item));
  },
  getPendingSave() {
    try { return JSON.parse(localStorage.getItem('ds_pending_save') || 'null'); } catch { return null; }
  },
  clearPendingSave() {
    localStorage.removeItem('ds_pending_save');
  },
  setPostAuthRedirect(path) {
    localStorage.setItem('ds_post_auth_redirect', path);
  },
  getPostAuthRedirect() {
    return localStorage.getItem('ds_post_auth_redirect') || '';
  },
  clearPostAuthRedirect() {
    localStorage.removeItem('ds_post_auth_redirect');
  },
  getDashboardKey() {
    const user = this.getCurrentUser();
    return user ? `ds_dashboard_${user.email}` : '';
  },
  defaultDashboardState(user) {
    // IMPORTANT: this must return EMPTY profile fields, not sample data.
    // A brand-new account should see a blank dashboard they fill in themselves —
    // seeded sample data (fake website/phone/district/listing name) leaked into
    // real listings before, so never put placeholders here. The only non-empty
    // defaults are the free-tier membership/labels and the user's own email.
    return {
      activeRole: 'merchant',
      directoryTier: 'standard',
      plan: '',
      merchant: {
        membership: 'Merchant Starter',
        billing: 'Free Entry',
        featuredSupplier: false,
        featuredEvent: false,
        extraProducts: false,
        listingName: '',
        website: '',
        contactEmail: user?.email || '',
        phone: '',
        district: user?.city || '',
        notes: '',
        image: '',
        heroImage: '',
        deliveryTime: '',
        minOrder: '',
        items: []
      },
      venue: {
        membership: 'Venue Starter',
        billing: 'Free Entry',
        featuredVenue: false,
        featuredEvent: false,
        bookingBoost: false,
        listingName: '',
        website: '',
        contactEmail: user?.email || '',
        phone: '',
        district: user?.city || '',
        notes: '',
        image: '',
        heroImage: '',
        items: []
      }
    };
  },
  // Strips the legacy sample/placeholder values that were seeded into new
  // accounts before the fix. Runs transparently on read so existing accounts
  // self-heal without the user having to clear their browser.
  sanitizeDashboardState(state) {
    if (!state || typeof state !== 'object') return state;
    const SAMPLE = {
      'https://example-store.hk': '', 'https://example-bar.hk': '',
      '+852 1234 5678': '', '+852 9876 5432': '',
      'Tell us about your business (max 50 words)': ''
    };
    for (const role of ['merchant', 'venue']) {
      const c = state[role];
      if (!c || typeof c !== 'object') continue;
      for (const k of ['website', 'phone', 'notes']) {
        if (Object.prototype.hasOwnProperty.call(SAMPLE, c[k])) c[k] = SAMPLE[c[k]];
      }
      // Old seed set listingName to "<Name>'s Merchant/Venue Listing"
      if (typeof c.listingName === 'string' && /(Merchant|Venue) Listing$/.test(c.listingName)) {
        c.listingName = '';
      }
    }
    return state;
  },
  getDashboardState() {
    const key = this.getDashboardKey();
    const user = this.getCurrentUser();
    if (!key || !user) return null;
    try {
      const existing = JSON.parse(localStorage.getItem(key) || 'null');
      if (existing) {
        const cleaned = this.sanitizeDashboardState(existing);
        if (JSON.stringify(cleaned) !== JSON.stringify(existing)) {
          localStorage.setItem(key, JSON.stringify(cleaned));
        }
        return cleaned;
      }
    } catch {}
    const seeded = this.defaultDashboardState(user);
    localStorage.setItem(key, JSON.stringify(seeded));
    return seeded;
  },
  setDashboardState(state) {
    const key = this.getDashboardKey();
    if (key) localStorage.setItem(key, JSON.stringify(state));
  },
  getDashboardStateForEmail(email) {
    if (!email) return null;
    try { return JSON.parse(localStorage.getItem(`ds_dashboard_${email}`) || 'null'); } catch { return null; }
  }
};

function currentPagePath() {
  const file = window.location.pathname.split('/').pop() || '/';
  return `${file}${window.location.search || ''}`;
}

// Bottles now live at /bottles/<slug>, a real static page per bottle. Old
// /product?name=<slug> links stay valid, so resolution accepts either.
function bottleSlugFromPath() {
  const match = window.location.pathname.match(/\/bottles\/([^/]+)\/?$/);
  return match ? decodeURIComponent(match[1]) : '';
}

async function consumePendingSave() {
  const pending = storage.getPendingSave();
  if (!pending || !storage.getCurrentUser()) return;
  try {
    await addSavedItem(pending);
    await hydrateSavedItems();
  } catch (e) { console.warn('Migrate pending save failed:', e); }
  storage.clearPendingSave();
}

function finishAuthFlow(defaultTarget = '/account') {
  const hadPendingSave = !!storage.getPendingSave();
  consumePendingSave();
  const redirect = storage.getPostAuthRedirect();
  storage.clearPostAuthRedirect();
  const user = storage.getCurrentUser();
  const pendingPlan = localStorage.getItem('ds_pending_plan');
  // A pending plan only means "resume a checkout" when we're actually heading to
  // the pricing page to resume it. A leftover flag must never bounce a business
  // account onto the payment page.
  const resumingCheckout = !!pendingPlan && (redirect || '').indexOf('pricing') === 0;
  if (resumingCheckout) {
    window.location.href = redirect; // pricing — the resume block there clears ds_pending_plan
    return;
  }
  if (pendingPlan) localStorage.removeItem('ds_pending_plan'); // stale — clear
  // Business accounts land on their dashboard. The lead form sets a post-auth
  // redirect for EVERY anonymous visitor, which would otherwise bounce a
  // signed-in merchant/venue back to "list your business" instead of their
  // dashboard. Only an explicit save return overrides this.
  if (user && (user.role === 'merchant' || user.role === 'venue') && !hadPendingSave) {
    window.location.href = '/dashboard?role=' + user.role;
    return;
  }
  window.location.href = redirect || defaultTarget;
}

function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

function hasUsableHref(url) {
  const value = String(url || '').trim();
  return !!value && value !== '#' && !/^javascript:/i.test(value);
}

function externalLinkAttrs(url) {
  return /^https?:\/\//i.test(String(url || '')) ? 'target="_blank" rel="noreferrer"' : '';
}

// One currency formatter, used everywhere a price is rendered. "MOQ $650" was
// showing a bare "$650"; this normalises "$650", "650" and "HK$650" to "HK$650"
// and leaves non-numeric values ("Free") alone.
function hkd(v) {
  if (v === null || v === undefined) return '';
  let s = String(v).trim();
  if (!s) return '';
  if (/^[\uFF04$]\s*/.test(s)) s = s.replace(/^[\uFF04$]\s*/, '');
  if (/^\d/.test(s)) s = s;
  s = s.replace(/^hk\$\s*/i, 'HK$');
  if (!/^\d/.test(s) && !/^HK\$/.test(s)) return s;   // 'Free', 'TBC' ...
  if (!/^HK\$/.test(s)) s = 'HK$' + s;
  // 'HK$24498' and 'HK$15988' were rendering without separators while the pricing
  // page used them. Format every 4+ digit run the same way.
  return s.replace(/\d{4,}/g, (n) => n.replace(/\B(?=(\d{3})+(?!\d))/g, ','));
}
window.hkd = hkd;

// ── Listing freshness ───────────────────────────────────────────────────────
// Thresholds mirror public.drinks_health (migration 081) so the site, the daily
// digest email and the admin panel can never disagree:
//   <= 7 days fresh · <= 14 days aging · older or never = stale
//   The label is a last-checked timescale; the class carries the judgement.
// Dead rows never reach these helpers — supabase.js filters check_status 'dead'
// before the renderer sees them, so a 404 can never be shown as a live offer.
const DS_FRESH_DAYS = 7;
const DS_STALE_DAYS = 14;

function dsAgeDays(iso) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (isNaN(t)) return null;
  return Math.floor((Date.now() - t) / 86400000);
}

// Numeric price for sorting. The column is free text ("HK$1500"), and ordering
// it as text put HK$1500 above HK$98, so every "cheapest first" list was wrong.
function dsPriceNum(v) {
  const n = parseFloat(String(v === null || v === undefined ? '' : v).replace(/[^0-9.]/g, ''));
  return isNaN(n) ? null : n;
}

// The chip states WHEN we last checked, not whether we trust the supplier.
// "Unconfirmed" on a listing the owner had just uploaded read as an accusation,
// and a supplier who typed the price minutes ago is the most reliable source we
// have. Freshness is therefore expressed as elapsed time, and the colour alone
// carries the staleness signal.
function dsHealthChip(row) {
  const r = row || {};
  if (r.check_status === 'out_of_stock') {
    return { label: 'Sold out', cls: 'aging', title: r.health_note || 'The supplier shows this as unavailable' };
  }
  if (r.check_status === 'blocked' || r.check_status === 'timeout' || r.check_status === 'error') {
    return { label: "Couldn't check", cls: 'aging', title: 'We could not reach the shop on the last check' };
  }
  const ts = r.last_confirmed_at ? Date.parse(r.last_confirmed_at) : NaN;
  if (isNaN(ts)) {
    return { label: 'Not checked yet', cls: 'stale', title: 'This listing has not been checked yet' };
  }
  const mins = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  const days = Math.floor(mins / 1440);
  const cls = days <= DS_FRESH_DAYS ? 'fresh' : (days <= DS_STALE_DAYS ? 'aging' : 'stale');
  let label;
  if (mins < 60) label = 'Checked just now';
  else if (mins < 1440) label = 'Checked ' + Math.floor(mins / 60) + 'h ago';
  else if (days === 1) label = 'Checked yesterday';
  else if (days < 30) label = 'Checked ' + days + ' days ago';
  else if (days < 365) {
    const m = Math.floor(days / 30);
    label = 'Checked ' + m + ' month' + (m > 1 ? 's' : '') + ' ago';
  } else {
    const y = Math.floor(days / 365);
    label = 'Checked ' + y + ' year' + (y > 1 ? 's' : '') + ' ago';
  }
  const exact = new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  return { label, cls, title: 'Last checked ' + exact };
}

function dsHealthBadge(row) {
  const c = dsHealthChip(row);
  return '<span class="fresh-badge ' + c.cls + '" title="' + safe(c.title) + '">' + safe(c.label) + '</span>';
}
window.dsHealthBadge = dsHealthBadge;


function ctaLink(label, url, className = 'btn btn-ghost btn-small', fallbackLabel = 'Coming soon', attrs = '') {
  return hasUsableHref(url)
    ? `<a class="${className}" href="${url}" ${externalLinkAttrs(url)}${attrs}>${label}</a>`
    : `<span class="${className} is-disabled" aria-disabled="true">${fallbackLabel}</span>`;
}

function normalizedText(value) {
  return String(value || '').trim().toLowerCase();
}

function matchesSearch(fields, query) {
  const q = normalizedText(query);
  if (!q) return true;
  return fields.some(field => normalizedText(field).includes(q));
}

function buildSearchHref(base, query = '', area = '') {
  const params = new URLSearchParams();
  if (String(query || '').trim()) params.set('q', String(query).trim());
  if (String(area || '').trim()) params.set('area', String(area).trim());
  return `${base}${params.toString() ? `?${params.toString()}` : ''}`;
}

// ── One source of truth for the numbers shown anywhere on the site ──────────
// These used to be computed in two places with different rules, and the bottle
// figure was rounded UP — 86 real bottles displayed as "90+", which overstates
// the catalogue. One helper, real counts, no rounding.
let dsCountsCache = null;
async function dsCounts() {
  if (dsCountsCache) return dsCountsCache;
  try {
    const [drinks, suppliers, venues] = await Promise.all([fetchDrinks(), fetchSuppliers(), fetchVenues()]);
    const n = (o) => ((o && o.enhanced) || []).length + ((o && o.featured) || []).length + ((o && o.standard) || []).length;
    dsCountsCache = { bottles: (drinks || []).length, suppliers: n(suppliers), venues: n(venues) };
  } catch (e) {
    dsCountsCache = { bottles: 0, suppliers: 0, venues: 0 };
  }
  return dsCountsCache;
}
window.dsCounts = dsCounts;

// The single StatBlock: one row of three, everywhere, always.
function statBlockHTML(counts) {
  const c = counts || { bottles: 0, suppliers: 0, venues: 0 };
  return `<div class="stats-row homepage-stats">` +
    `<div class="stat"><strong>${c.bottles}</strong><span class="muted">Bottles indexed</span></div>` +
    `<div class="stat"><strong>${c.suppliers}</strong><span class="muted">HK suppliers</span></div>` +
    (dsFeature('venues') ? `<div class="stat"><strong>${c.venues}</strong><span class="muted">Bars &amp; restaurants</span></div>` : '') +
    `</div>`;
}
window.statBlockHTML = statBlockHTML;

// ── CSP-safe actions ────────────────────────────────────────────────────────
// vercel.json sets script-src 'self' with no 'unsafe-inline', so inline onclick=
// attributes never execute. Every pricing button, Sign out and the dashboard's
// save/delete controls were silently dead because of it. Rather than weaken the
// CSP (which is what protects this site from injected script), markup emits
// data-action="fn('arg')" and one delegated handler dispatches it against an
// explicit allowlist — no eval, and only these names can ever run.
const DS_ACTIONS = ['addDashboardEvent', 'removeVenueMenuItem', 'uploadVenueMenuFiles', 'saveSupplierEmail', 'sendListingDigest', 'sendSupplierConfirmations', 'syncLocalItems', 'discardLocalItems', 'addDashboardEventRow', 'addDashboardItem', 'adminAddEventFromForm', 'bulkImportEvents', 'closeProductEdit', 'dsDashboardImageRemove', 'dsDashboardImageUpload', 'fetchMissingImages', 'fillSampleTemplate', 'importInventory', 'moderateEvent', 'removeDashboardEvent', 'removeDashboardEventRow', 'removeDashboardItem', 'removeVenueGalleryImage', 'runLinkCheck', 'uploadVenueGalleryImages', 'saveDashboardEventRow', 'saveDashboardEvents', 'saveDashboardItems', 'saveDashboardProfile', 'saveProductEdit', 'setPmFilter', 'signOutNow', 'startCheckout', 'openBillingPortal'];
function runDsAction(expr) {
  // Zero-argument actions ("signOutNow") and calls with arguments
  // ("startCheckout('merchant_enhanced')") both have to work. The first version
  // required parentheses, so every bare name was silently ignored — which is why
  // the pricing buttons worked and Sign out did nothing.
  const raw = String(expr || '').trim();
  const m = /^([A-Za-z_$][\w$]*)\s*(?:\((.*)\))?$/s.exec(raw);
  if (!m) { console.warn('[ds] unparseable action:', raw); return false; }
  const name = m[1];
  if (DS_ACTIONS.indexOf(name) === -1) { console.warn('[ds] action not allowlisted:', name); return false; }
  const fn = window[name];
  if (typeof fn !== 'function') { console.warn('[ds] action is not a function:', name); return false; }
  let args = [];
  const argStr = (m[2] || '').trim();
  if (argStr) {
    try { args = JSON.parse('[' + argStr.replace(/'/g, '"') + ']'); }
    catch (e) { console.warn('[ds] bad argument list for', name, ':', argStr); return false; }
  }
  try { fn.apply(null, args); return true; }
  catch (e) { console.error('action ' + name + ' failed', e); return false; }
}

// Sign out has to clear the Supabase session AND the local cache, then leave.
async function signOutNow() {
  try { await sb.auth.signOut(); } catch (e) { /* offline is fine */ }
  try { dsAuth.signOut(); } catch (e) { /* noop */ }
  try { storage.signOut(); } catch (e) { /* noop */ }
  location.href = '/';
}
window.signOutNow = signOutNow;

document.addEventListener('click', (ev) => {
  const el = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
  if (!el) return;
  if (runDsAction(el.getAttribute('data-action'))) ev.preventDefault();
});

// Venue gallery tiles are square. Cloudinary does the crop so a portrait phone
// photo doesn't letterbox inside the carousel.
function galleryImage(src) {
  const raw = String(src || '');
  if (!raw) return '';
  if (/res\.cloudinary\.com/.test(raw) && !/\/upload\/(c_|w_|h_)/.test(raw)) {
    return raw.replace('/upload/', '/upload/c_fill,w_800,h_800,q_auto,f_auto/');
  }
  return raw;
}
window.galleryImage = galleryImage;

// ── Venue menus ─────────────────────────────────────────────────────────────
// A menu page is stored as { url, type: 'image'|'pdf', name }. Older rows may
// hold a bare URL string, so every reader goes through menuUrl().
function menuUrl(item) {
  return typeof item === 'string' ? item : ((item && item.url) || '');
}
function menuIsPdf(item) {
  return !!item && typeof item === 'object' && (item.type === 'pdf' || /\.pdf($|\?)/i.test(menuUrl(item)));
}
// Cloudinary rasterises PDFs, so page 1 can be shown as an image while the link
// still opens the real file. Non-Cloudinary PDFs have no preview — the card
// falls back to a labelled placeholder rather than a broken <img>.
function menuSrc(item) {
  const url = menuUrl(item);
  if (!url) return '';
  if (!menuIsPdf(item)) return url;
  const m = url.match(/^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(.+?)\.pdf(\?.*)?$/i);
  return m ? m[1] + 'pg_1,w_900,q_auto,f_jpg/' + m[2] + '.jpg' : '';
}
window.menuSrc = menuSrc;

// "French Café in Central", "Central" when there is no type, and never a bare
// "in Central" — which is what a venue with no cuisine was rendering.
function venueSubtitle(v) {
  const type = (v && (v.specialty || v.cuisine)) || '';
  const area = (v && v.area) || '';
  if (type && area) return type + ' in ' + area;
  return type || area || '';
}
window.venueSubtitle = venueSubtitle;

// The venue gallery is a paid benefit. 'standard' is the free Venue Starter tier,
// so anything else counts as paid.
function isPaidVenue(v) {
  const t = String((v && v.tier) || 'standard').toLowerCase();
  return t !== 'standard' && t !== 'free' && t !== '';
}
window.isPaidVenue = isPaidVenue;

// Gallery arrows are delegated because the carousel only exists on some pages.
document.addEventListener('click', (ev) => {
  const btn = ev.target && ev.target.closest ? ev.target.closest('.gallery-arrow') : null;
  if (!btn) return;
  // The menu carousel reuses these arrows, so the track is named on the button.
  const track = document.getElementById(btn.dataset.target || 'venue-gallery');
  if (!track) return;
  const step = Math.max(240, Math.round(track.clientWidth * 0.5));
  track.scrollBy({ left: Number(btn.dataset.dir || 1) * step, behavior: 'smooth' });
});

// Business types offered on the lead form and in the dashboard. Must stay in
// step with the allowlist in supabase/functions/submit-lead — the server rejects
// anything outside it, so a drift here shows up as a silently empty type.
const BUSINESS_TYPES = {
  merchant: ['Wine Merchant', 'Wine & Spirits Retailer', 'Spirits Specialist',
    'Whisky Specialist', 'Sake Specialist', 'Craft Beer & Cider',
    'Importer / Distributor', 'Non-alcoholic', 'Other'],
  venue: ['Cocktail Bar', 'Wine Bar', 'Speakeasy', 'Rooftop Bar', 'Hotel Bar / Lounge',
    'Restaurant', 'Sake & Izakaya', 'Craft Beer Bar', 'Live Music Bar', 'Other']
};
function businessTypeOptions(kind, selected) {
  const key = kind === 'venue' ? 'venue' : 'merchant';
  return '<option value="">Select a business type</option>' +
    BUSINESS_TYPES[key].map(t =>
      `<option value="${safe(t)}"${t === (selected || '') ? ' selected' : ''}>${safe(t)}</option>`
    ).join('');
}
window.BUSINESS_TYPES = BUSINESS_TYPES;
window.businessTypeOptions = businessTypeOptions;

function navHTML(active = '', user) {
  // Venues and events are built but not advertised while the site is drinks-first
  // (assets/js/features.js). Flip the flag and both links come back.
  const links = [
    ['/','Home'],
    ['/drinks','Drinks'],
    ['/suppliers','Suppliers'],
    dsFeature('venues') ? ['/bars-restaurants','Bars & Restaurants'] : null,
    dsFeature('events') ? ['/events','Events'] : null,
    ['/blog','Blog'],
    ['/forum','Forum'],
    ].filter(Boolean);
  const authActions = user
    ? `<a class="btn btn-ghost btn-small" href="/account">My Account</a>`
    : `<a class="btn btn-ghost btn-small" href="/signin">Sign In / Create Account</a>`;
  return `
    <div class="container nav-inner">
      <a class="logo brand-logo" href="/" aria-label="DrinkSearcher home"><img src="/assets/brand/drinksearcher-logo.webp" alt="DrinkSearcher"></a>
      <nav class="nav-links" id="nav-links" aria-label="Main">
        <div class="drawer-top">
          <a class="logo brand-logo" href="/" aria-label="DrinkSearcher home"><img src="/assets/brand/drinksearcher-logo.webp" alt="DrinkSearcher"></a>
          <button class="drawer-close" type="button" aria-label="Close menu"><svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
        </div>
        <div class="drawer-links">
          ${links.map(([href,label]) => `<a class="${active===label?'active':''}" href="${href}">${label}</a>`).join('')}
          <a class="nav-mobile-auth" href="${user ? '/account' : '/signin'}">${user ? 'My Account' : 'Sign In / Create Account'}</a>
        </div>
        <a class="btn btn-primary drawer-cta" href="/list-your-business?type=merchant">List your business</a>
      </nav>
      <div class="nav-actions">
        ${authActions}
        <a class="btn btn-primary btn-small" href="/list-your-business?type=merchant">List your business</a>
        <button class="mobile-toggle" type="button" aria-label="Open menu" aria-expanded="false" aria-controls="nav-links"><span></span><span></span><span></span></button>
      </div>
    </div>`;
}

function footerHTML() {
  return `
    <footer class="footer">
      <div class="container footer-grid">
        <div>
          <a class="logo brand-logo footer-brand" href="/" aria-label="DrinkSearcher home"><img src="/assets/brand/drinksearcher-logo.webp" alt="DrinkSearcher"></a>
          <p class="muted">Discover bottles worth your time, in stock across Hong Kong right now.</p>
        </div>
        <div>
          <h3 style="font-size:1.1rem; margin-bottom:10px;">Explore</h3>
          <div class="muted" style="display:grid; gap:8px;">
            <a href="/drinks">Drinks</a>
            ${dsFeature('events') ? '<a href="/events">Events</a>' : ''}
            ${dsFeature('venues') ? '<a href="/bars-restaurants">Bars & Restaurants</a>' : ''}
            <a href="/suppliers">Suppliers</a>
            <a href="/blog">Blog</a>
            <a href="/pricing">Pricing</a>
          </div>
        </div>
        <div>
          <h3 style="font-size:1.1rem; margin-bottom:10px;">Trade</h3>
          <div class="muted" style="display:grid; gap:8px;">
            <a href="/list-your-business?type=merchant">Join as supplier</a>
            ${dsFeature('venues') ? '<a href="/list-your-business?type=venue">Claim your venue</a>' : ''}
            ${dsFeature('events') ? '<a href="/events">Promote an event</a>' : ''}
            <a href="/pricing">Membership pricing</a>
          </div>
        </div>
        <div>
          <h3 style="font-size:1.1rem; margin-bottom:10px;">About</h3>
          <small>Local bottle discovery — verified Hong Kong stock, honest pricing, direct links to the suppliers who sell it.</small>
        </div>
      </div>
      <div class="container footer-bottom">
        <small>© ${new Date().getFullYear()} DrinkSearcher. All rights reserved.</small>
        <div class="footer-legal">
          <a href="/about">About</a>
          <a href="/privacy">Privacy Policy</a>
          <a href="/terms">Terms of Service</a>
          <a href="mailto:hello@drinksearcher.net">Contact</a>
          <button type="button" data-consent-reset>Cookie preferences</button>
        </div>
      </div>
    </footer>`;
}

async function setupChrome(activeLabel) {
  const nav = document.createElement('header');
  const user = await dsAuth.getCurrentUser();
  nav.innerHTML = navHTML(activeLabel, user);
  document.body.prepend(nav);
  const footerWrap = document.createElement('div');
  footerWrap.innerHTML = footerHTML();
  document.body.appendChild(footerWrap.firstElementChild);
  // ── Mobile drawer ──────────────────────────────────────────────────────
  // Full-screen and solid, above all page content, so nothing overlaps the
  // link rows. Closes on the X, on a link tap and on Escape; background scroll
  // is locked while open; focus moves in on open and back to the burger on close.
  const toggle = $('.mobile-toggle');
  const links = $('.nav-links');
  const drawerClose = $('.drawer-close');
  if (toggle && links) {
    const isOpen = () => links.classList.contains('open');
    const setOpen = (open) => {
      links.classList.toggle('open', open);
      document.body.classList.toggle('nav-open', open);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) {
        const first = links.querySelector('a, button');
        if (first) first.focus({ preventScroll: true });
      } else if (document.activeElement && links.contains(document.activeElement)) {
        toggle.focus({ preventScroll: true });
      }
    };
    toggle.addEventListener('click', () => setOpen(!isOpen()));
    if (drawerClose) drawerClose.addEventListener('click', () => setOpen(false));
    links.addEventListener('click', (ev) => { if (ev.target.closest('a')) setOpen(false); });
    document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && isOpen()) setOpen(false); });
  }
  const signOutBtn = $('#signout-btn');
  if (signOutBtn) signOutBtn.addEventListener('click', async () => {
    await dsAuth.signOut();
    window.location.href = '/';
  });
  window.addEventListener('scroll', () => nav.classList.toggle('scrolled', window.scrollY > 8));
}

async function saveItem(item) {
  if (!storage.getCurrentUser()) {
    storage.setPendingSave(item);
    storage.setPostAuthRedirect(currentPagePath());
    window.location.href = '/signin?intent=save';
    return;
  }
  const exists = isSaved(item.id);
  try {
    if (exists) { await removeSavedItem(item.id); _savedItemIds.delete(item.id); }
    else { await addSavedItem(item); _savedItemIds.add(item.id); }
  } catch (e) { console.warn('Save failed:', e); }
  syncSaveButtons();
  renderAccountSaved();
}

function isSaved(id) {
  return _savedItemIds ? _savedItemIds.has(id) : false;
}

function saveButton(item) {
  const saved = isSaved(item.id);
  return `<button class="btn btn-ghost btn-small save-btn ${saved ? 'saved' : ''}" data-save='${JSON.stringify(item).replace(/'/g, '&apos;')}'>${saved ? 'Saved' : 'Save'}</button>`;
}

function bindSaveButtons(root = document) {
  $$('.save-btn', root).forEach(btn => {
    btn.addEventListener('click', () => {
      const data = JSON.parse(btn.dataset.save.replace(/&apos;/g, "'"));
      saveItem(data);
    });
  });
}

function syncSaveButtons() {
  $$('.save-btn').forEach(btn => {
    const data = JSON.parse(btn.dataset.save.replace(/&apos;/g, "'"));
    const saved = isSaved(data.id);
    btn.classList.toggle('saved', saved);
    btn.textContent = saved ? 'Saved' : 'Save';
  });
}

// Supplier-entered prices are free text. A row typed as "880" or "880.00" must
// still read as money on the site, so normalise anything that is not already
// currency-formatted. Never touches "Free", "Enquire" or an existing HK$ value.
function dsPrice(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (/^(hk\$|hkd|us\$|\$|€|£|¥)/i.test(raw)) return raw;
  if (/\b(free|enquir|poa|tbc|on request)\b/i.test(raw)) return raw;
  const num = raw.replace(/[^0-9.,]/g, '');
  return num ? 'HK$' + num : raw;
}

// Wide one-per-row product layout, used when a supplier has few bottles.
function renderCatalogueRow(item) {
  const href = `/bottles/${item.slug || slugify(item.name)}`;
  const img = dsImage(item.image, 'bottle') || 'assets/images/bottle-placeholder.svg';
  return `<article class="catalogue-row">
    <a class="catalogue-row-media" href="${href}" aria-label="${safe(item.name)}"><img src="${safe(img)}" alt="${safe(item.name)}" onerror="this.src='assets/images/bottle-placeholder.svg'" /></a>
    <div class="catalogue-row-body">
      <h3><a href="${href}">${safe(item.name)}</a></h3>
      <div class="card-price-row"><span class="card-price">${safe(dsPrice(item.price))}</span>${item.type ? `<span class="card-price-tag">${safe(item.type)}</span>` : ''}</div>
      ${item.description ? `<p class="muted card-copy">${safe(item.description)}</p>` : ''}
      <div class="inline-actions"><a class="btn btn-primary btn-small" href="${href}">View bottle</a></div>
    </div>
  </article>`;
}

function renderCard(item, options = {}) {
  const type = options.type || 'generic';
  const cta = options.cta || '';
  const imageClass = options.portrait ? 'card-media portrait' : 'card-media';
  const locationBits = String(item.area || '').split('·').map(part => part.trim()).filter(Boolean);
  const primaryMeta = locationBits[0] || item.area || '';
  const secondaryMeta = locationBits[1] || '';
  const cardClasses = ['card', options.small ? 'small-card' : '', options.className || '', type === 'supplier' ? 'supplier-card' : '', type === 'venue' ? 'venue-card' : '', type === 'event' ? 'event-card' : ''].filter(Boolean).join(' ');
  const overline = type === 'supplier'
    ? [item.tierLabel, primaryMeta].filter(Boolean).join(' · ')
    : type === 'venue'
      ? [primaryMeta, item.cuisine].filter(Boolean).join(' · ')
      : type === 'event'
        ? [item.tierLabel || item.type, primaryMeta].filter(Boolean).join(' · ')
        : '';
  // Supplier cards were stacking three copies of the same facts: a "Distributor"
  // badge, the same word again in the kicker, then pills for "Shop direct" and
  // the specialty. The pills are the wasted space, so they are opt-out.
  const hideMetaPills = options.hideMetaPills === true;
  const detailTags = hideMetaPills
    ? []
    : type === 'supplier'
      ? [secondaryMeta, item.specialty].filter(Boolean)
      : type === 'venue'
        ? [item.booking].filter(Boolean)
        : [];
  const showBadge = options.showBadge !== false;
  const showDescription = options.showDescription !== false;
  const badgeTone = type === 'venue' ? 'pink' : type === 'event' ? 'jade' : 'gold';
  const topBadges = showBadge ? [
    item.tierLabel ? `<span class="badge ${badgeTone}">${safe(item.tierLabel)}</span>` : '',
    type === 'event' && item.date ? `<span class="badge event-date-badge">${safe(item.date)}</span>` : '',
    type !== 'supplier' && type !== 'venue' && type !== 'event' && item.specialty ? `<span class="badge gold">${safe(item.specialty)}</span>` : ''
  ].filter(Boolean).join('') : '';
  const isProductCard = type !== 'supplier' && type !== 'venue' && type !== 'event';
  // A price buried in the meta line reads as a footnote. Product cards show it
  // under the title, at display size, with the category beside it.
  const priceBlock = (isProductCard && item.price)
    ? `<div class="card-price-row"><span class="card-price">${safe(dsPrice(item.price))}</span>${item.type ? `<span class="card-price-tag">${safe(item.type)}</span>` : ''}</div>`
    : '';
  const fallbackMeta = ((item.price && !isProductCard) || item.phone || item.booking)
    ? `<div class="meta">${item.price && !isProductCard ? `<span>${safe(dsPrice(item.price))}</span>` : ''}${item.phone ? `<span>${safe(item.phone)}</span>` : ''}${item.booking ? `<span>${safe(item.booking)}</span>` : ''}</div>`
    : '';
  // Venue cards no longer show a star rating: the number was decorative (it is
  // not a live aggregate) and it competed with the venue type for attention.
  const inlineMeta = hideMetaPills
    ? ''
    : type === 'supplier'
      ? `<div class="card-inline-meta">${secondaryMeta ? `<span class="info-pill subtle-pill">${safe(secondaryMeta)}</span>` : ''}<span class="info-pill subtle-pill">Shop direct</span></div>`
      : type === 'venue'
        ? `${item.specialty ? `<div class="card-inline-meta"><span class="info-pill">${safe(item.specialty)}</span></div>` : ''}`
        : type === 'event'
        ? `${item.venue ? `<div class="card-inline-meta"><span class="info-pill subtle-pill">${safe(item.venue)}</span></div>` : ''}`
        : fallbackMeta;

  return `
    <article class="${cardClasses}">
      <div class="${imageClass}">
        <img src="${safe(dsImage(item.image, (type === 'supplier' || type === 'venue' || type === 'event') ? 'scene' : 'bottle') || 'assets/images/bottle-placeholder.svg')}" alt="${safe(item.name)}" onerror="this.src='assets/images/bottle-placeholder.svg'" />
        <div class="card-overlay"></div>
        <div class="badge-row">${topBadges}</div>
      </div>
      <div class="card-body">
        ${overline ? `<div class="card-kicker">${safe(overline)}</div>` : ''}
        ${type === 'generic' ? `<div class="meta">${item.area ? `<span>${safe(item.area)}</span>` : ''}${item.cuisine ? `<span>${safe(item.cuisine)}</span>` : ''}${item.rating ? `<span>★ ${safe(item.rating)}</span>` : ''}</div>` : ''}
        <h3>${safe(item.name)}</h3>
        ${priceBlock}
        ${showDescription && item.description ? `<p class="${type === 'supplier' ? 'muted supplier-card-copy' : type === 'venue' ? 'muted venue-card-copy' : type === 'event' ? 'muted event-card-copy' : 'muted card-copy'}">${safe(item.description)}</p>` : ''}
        ${detailTags.length ? `<div class="card-tags">${detailTags.map(tag => `<span class="info-pill${type === 'supplier' || type === 'event' ? ' subtle-pill' : ''}">${safe(tag)}</span>`).join('')}</div>` : ''}
        ${inlineMeta}
      </div>
      <div class="card-foot ${type === 'supplier' ? 'card-foot-stacked' : type === 'venue' ? 'venue-card-foot' : type === 'event' ? 'event-card-foot' : ''}">
        ${cta}
        ${saveButton({id:`${type}:${item.slug || slugify(item.name)}`, name:item.name, kind:type, href:options.href || currentPagePath(), meta:item.area || item.type || ''})}
      </div>
    </article>`;
}

function bindCarouselButtons(scope = document) {
  $$('[data-carousel-target]', scope).forEach(btn => {
    btn.addEventListener('click', () => {
      const track = document.getElementById(btn.dataset.carouselTarget);
      if (!track) return;
      const firstCard = $('.card', track);
      const gap = 18;
      const step = firstCard ? (firstCard.getBoundingClientRect().width + gap) : Math.max(track.clientWidth * 0.8, 240);
      const dir = Number(btn.dataset.dir || 1);
      track.scrollBy({ left: step * dir, behavior: 'smooth' });
    });
  });
}

async function renderHomepage() {
  const app = $('#app');
  // Fetch live data from Supabase — parallelized for speed
  const [allDrinks, sData, vData, allEvents] = await Promise.all([
    fetchDrinks(),
    fetchSuppliers(),
    fetchVenues(),
    fetchEvents()
  ]);
  const featuredDrinks = allDrinks.filter(d => d.tier === 'featured' || d.tier === 'enhanced').slice(0, 6);
  const featuredSuppliers = sData.enhanced.concat(sData.featured).slice(0, 4).map(s => ({
    slug: s.slug || '',
    name: s.name,
    area: s.area || '',
    tierLabel: s.specialty || '',
    specialty: s.specialty || '',
    image: s.image || '',
    description: s.summary || ''
  }));
  // Venue discovery. Filtering by tier left this section empty: every one of the
  // 40 venues in the directory is on 'standard', so there were no enhanced or
  // featured venues to show. These four are shown by name instead, pulled with
  // their slug and image so the cards render properly. Their tiers are untouched.
  const HOME_VENUE_NAMES = ['Aqua', 'Cardinal Point', 'COA', 'La Rambla'];
  let curatedVenues = [];
  try {
    const { data: cv } = await sb.from('venues')
      .select('name,slug,area,cuisine,rating,specialty,image,website')
      .in('name', HOME_VENUE_NAMES);
    curatedVenues = (cv || []).slice().sort(
      (a, b) => HOME_VENUE_NAMES.indexOf(a.name) - HOME_VENUE_NAMES.indexOf(b.name)
    );
  } catch (e) {
    curatedVenues = [];
  }
  const paidVenues = (vData.enhanced || []).concat(vData.featured || []);
  const venueSource = paidVenues.length ? paidVenues : curatedVenues;
  const featuredVenues = venueSource.slice(0, 4).map(v => ({
    slug: v.slug || '',
    name: v.name,
    area: v.area || '',
    tierLabel: v.cuisine || '',
    rating: v.rating || '4.5',
    specialty: v.specialty || '',
    image: v.image || '',
    description: '',
    website: v.website || '#'
  }));
  // NOTE: fetchDrinks()/fetchSuppliers() already fall back to the bundled
  // data.js arrays when Supabase returns nothing, so no separate hardcoded
  // fallback is needed here. Keeps all homepage content Supabase-driven.
  const events = allEvents.slice(0, 4);

  const bottlesSection = featuredDrinks.length ? `
    <section class="section homepage-bottles-section">
      <div class="container">
        <div class="section-head carousel-head"><div><span class="eyebrow">Popular in Hong Kong</span><h2>Featured bottles available now.</h2><p class="lead" style="margin-top:14px;">The bottles Hong Kong drinkers are searching for, available now from trusted local suppliers.</p></div><div class="carousel-controls"><button class="carousel-arrow" type="button" data-carousel-target="featured-bottles" data-dir="-1" aria-label="Scroll bottles left">←</button><button class="carousel-arrow" type="button" data-carousel-target="featured-bottles" data-dir="1" aria-label="Scroll bottles right">→</button><a class="btn btn-ghost" href="/drinks">See all drinks</a></div></div>
        <div class="carousel-shell"><div class="carousel-track bottles-carousel" id="featured-bottles">${featuredDrinks.map(d => renderCard({...d}, {type:'drink', portrait:true, showBadge:false, showDescription:false, href:`/bottles/${d.slug || slugify(d.name)}`, className:'homepage-bottle-card', cta:`${ctaLink('View', `/bottles/${d.slug || slugify(d.name)}`, 'btn btn-primary btn-small', 'View details')}${d.buy ? ` <a class="btn btn-ghost btn-small" href="${d.buy}" target="_blank" rel="noreferrer">Buy →</a>` : ''}`})).join('')}</div></div>
      </div>
    </section>` : '';

  app.innerHTML = `
    <section class="hero homepage-hero">
      <div class="hero-media" style="background-image:url('${siteImages.hero}')"></div>
      <div class="container hero-grid">
        <div class="hero-copy">
          <span class="kicker">Hong Kong drinks discovery</span>
          <h1>Hong Kong's Favourite Drinks<br><span class="text-jade headline-script">All in One Place</span></h1>
          <p class="lead">Discover wine, whisky, sake, craft beer, and more — from suppliers we verify are actually in stock, right here in HK.</p>
        </div>
        <div class="search-shell homepage-search-shell">
          <div class="search-tabs" id="home-search-tabs">
            <button class="search-tab active" type="button" data-home-search-type="drinks">🍷 Drinks</button>
            ${dsFeature('events') ? '<button class="search-tab" type="button" data-home-search-type="events">🎉 Events</button>' : ''}
            ${dsFeature('venues') ? '<button class="search-tab" type="button" data-home-search-type="venues">🥂 Bars & Restaurants</button>' : ''}
          </div>
          <div class="search-box">
            <input class="input" id="home-search-input" placeholder="Search Nikka From The Barrel, Pommery Brut, Château Margaux..." />
            <button class="btn btn-primary" id="home-search-submit" type="button">Search</button>
          </div>
          <div style="margin-top:14px" class="chip-row">
            <button class="chip" type="button" data-home-chip="Margaux">Margaux</button><button class="chip" type="button" data-home-chip="Nikka From The Barrel">Nikka From The Barrel</button><button class="chip" type="button" data-home-chip="Pommery">Pommery</button><button class="chip" type="button" data-home-chip="Sake Tasting">Sake Tasting</button><button class="chip" type="button" data-home-chip="Central Bars">Central Bars</button><button class="chip" type="button" data-home-chip="Non-Alcoholic">Non-Alcoholic</button>
          </div>
        </div>
        ${statBlockHTML({ bottles: allDrinks.length, suppliers: sData.enhanced.length + sData.featured.length + sData.standard.length, venues: vData.enhanced.length + vData.featured.length + vData.standard.length })}
      </div>
    </section>

    ${bottlesSection}

    <section class="section homepage-suppliers-section">
      <div class="container">
        <div class="section-head section-head-center"><div><span class="eyebrow">Directory</span><h2>Premium <span class="text-gold headline-script">suppliers</span></h2><p class="lead" style="margin-top:14px;">Merchants, specialists, and local producers worth knowing — browse by neighbourhood, style, or specialty.</p></div></div>
        <div class="grid grid-4">${featuredSuppliers.map(s => renderCard({...s, tierLabel: ''}, {type:'supplier', showBadge:false, hideMetaPills:true, href:`supplier-template.html?slug=${s.slug}`, cta:`<a class="btn btn-primary btn-small" href="/supplier-template?slug=${s.slug}">View</a>`})).join('')}</div>
      </div>
    </section>

    <section class="section promise-section">
      <div class="container">
        <div class="promise-shell">
          <div class="promise-photo"><img src="/assets/images/sommelier.jpg" alt="Sommelier pouring wine"></div>
          <div class="promise-copy">
            <span class="eyebrow">Why DrinkSearcher</span>
            <h2>The <span class="text-jade headline-script">Hong Kong</span> Promise</h2>
            <p class="lead" style="margin-top:16px;">We built this platform to solve the “phantom inventory” problem. No more finding a great bottle only to realise it ships from overseas and is out of stock.</p>
            <div class="promise-points">
              <div class="promise-point"><div class="promise-icon">✓</div><div><h3>Verified Local Stock</h3><p class="muted">Every listing is confirmed available with a Hong Kong supplier right now.</p></div></div>
              <div class="promise-point"><div class="promise-icon">◎</div><div><h3>Honest HK Pricing</h3><p class="muted">Prices include local availability — no misleading international listings that triple at checkout.</p></div></div>
              <div class="promise-point"><div class="promise-icon">↗</div><div><h3>Direct to Supplier</h3><p class="muted">Click straight through to the supplier’s store or venue booking page. We are the bridge, not the middleman.</p></div></div>
            </div>
          </div>
        </div>
      </div>
    </section>

    ${dsFeature('venues') ? `<section class="section homepage-venues-section">
      <div class="container">
        <div class="section-head section-head-center"><div><span class="eyebrow">Venue discovery</span><h2>Where Hong Kong <span class="text-pink headline-script">drinks</span></h2><p class="lead" style="margin-top:14px;">Cocktail bars, rooftops, hotel lounges, and neighbourhood favourites — compare by area, style, and drinks focus.</p></div></div>
        <div class="chip-row section-filter-pills"><span class="chip chip-active">All Venues</span><span class="chip">Cocktail Bars</span><span class="chip">Wine Bars</span><span class="chip">Rooftop</span><span class="chip">Hidden Speakeasies</span></div>
        <div class="grid grid-4">${featuredVenues.map(v => renderCard(v, {type:'venue', href:`venue-template.html?slug=${v.slug}`, cta:`${ctaLink('View', `venue-template.html?slug=${v.slug}`, 'btn btn-primary btn-small')}${ctaLink('Book', v.website, 'btn btn-ghost btn-small', 'Book', venueBookingAttrs(v, 'homepage_block'))}`})).join('')}</div>
      </div>
    </section>` : ''}

    ${dsFeature('events') ? `<section class="section">
      <div class="container">
        <div class="section-head"><div><span class="eyebrow">Calendar</span><h2>Upcoming <em>Events</em></h2></div><a class="btn btn-ghost" href="/events">Open events page</a></div>
        <div class="grid grid-4">${events.map(evt => renderCard({name:evt.name, area:'Hong Kong', venue:evt.venue, date:evt.date, image:evt.image, description:evt.venue, tierLabel:evt.type}, {type:'event', className:'event-card', href:buildSearchHref('/events', evt.name), cta:ctaLink('View', buildSearchHref('/events', evt.name), 'btn btn-primary btn-small')})).join('')}</div>
      </div>
    </section>` : ''}

    <section class="section">
      <div class="container">
        <div class="section-head"><div><span class="eyebrow">For Consumers</span><h2>How it <em>works</em></h2></div></div>
        <div class="grid grid-3">
          <div class="panel"><span class="badge gold">1</span><h3 style="margin:10px 0 12px;">Search</h3><p class="muted">Find a specific bottle, label, or grape across every Hong Kong supplier we track.</p></div>
          <div class="panel"><span class="badge gold">2</span><h3 style="margin:10px 0 12px;">Verify</h3><p class="muted">See real stock availability and honest Hong Kong pricing, in dollars, with no hidden shipping.</p></div>
          <div class="panel"><span class="badge gold">3</span><h3 style="margin:10px 0 12px;">Buy or book</h3><p class="muted">Click straight through to the supplier's own store to buy from the shop that actually holds the stock.</p></div>
        </div>
      </div>
    </section>

    <section class="section" id="join-trade">
      <div class="container ${dsFeature('venues') ? 'grid grid-3' : 'grid grid-2'}">
        <div class="panel"><span class="eyebrow">For drinks suppliers</span><h3 style="margin:14px 0;">Reach buyers already searching for what you stock.</h3><p class="muted">Start with a free directory listing, list your first 25 products for free, and upgrade when you want stronger visibility.</p><div class="inline-actions" style="margin-top:18px;"><a class="btn btn-primary btn-small" href="/pricing">View pricing</a><a class="btn btn-ghost btn-small" href="/list-your-business?type=merchant">List as supplier</a></div></div>
        ${dsFeature('venues') ? `<div class="panel"><span class="eyebrow">For bar owners</span><h3 style="margin:14px 0;">Get discovered by locals and visitors looking for their next favorite spot.</h3><p class="muted">Create a free venue profile, add booking links, promote events, and feature your bar on neighbourhood discovery lists.</p><div class="inline-actions" style="margin-top:18px;"><a class="btn btn-secondary btn-small" href="/pricing">Venue pricing</a><a class="btn btn-ghost btn-small" href="/list-your-business?type=venue">Claim venue</a></div></div>` : ''}
        <div class="panel"><span class="eyebrow">The forum</span><h3 style="margin:14px 0;">Ask the community. Get answers from suppliers.</h3><p class="muted">Post a question about a bottle, a vintage, or where to find it in stock &mdash; suppliers and other drinkers reply on the forum.</p><div class="inline-actions" style="margin-top:18px;"><a class="btn btn-primary btn-small" href="/forum">Visit the forum</a><a class="btn btn-ghost btn-small" href="/forum#ask">Ask a question</a></div></div>
      </div>
    </section>

    <!-- Newsletter block removed until the list is live. -->`;
  bindSaveButtons(app);
  bindCarouselButtons(app);

  const searchState = { type: 'drinks' };
  const searchTabs = $$('[data-home-search-type]', app);
  const searchInput = $('#home-search-input', app);
  const searchLocation = $('#home-search-location', app);
  const runHomepageSearch = () => {
    const pageMap = {
      drinks: '/drinks',
      events: '/events',
      venues: '/bars-restaurants'
    };
    const params = new URLSearchParams();
    const q = String(searchInput?.value || '').trim();
    const area = String(searchLocation?.value || '').trim();
    if (q) params.set('q', q);
    if (area) params.set('area', area);
    params.set('source', 'home-search');
    const target = pageMap[searchState.type] || '/drinks';
    window.location.href = `${target}${params.toString() ? `?${params.toString()}` : ''}`;
  };
  searchTabs.forEach(tab => tab.addEventListener('click', () => {
    searchState.type = tab.dataset.homeSearchType;
    searchTabs.forEach(node => node.classList.toggle('active', node === tab));
    const placeholderMap = {
      drinks: 'Search Cincoro, Clase Azul, Alfred GIRAUD...',
      events: 'Search tastings, launches, guest shifts...',
      venues: 'Search rooftop bars, wine bars, Central venues...'
    };
    if (searchInput) searchInput.placeholder = placeholderMap[searchState.type] || placeholderMap.drinks;
  }));
  $('#home-search-submit', app)?.addEventListener('click', runHomepageSearch);
  searchInput?.addEventListener('keydown', event => {
    if (event.key === 'Enter') runHomepageSearch();
  });
  // The chips are categories, not products, so they go to the marketplace with a
  // category filter rather than filling the search box. premium.js rewrites this
  // row's innerHTML right after render, which threw away per-button listeners —
  // hence delegation on the row element, which survives the rewrite.
  const HOME_CATEGORY_SLUGS = { wine: 'wine', whisky: 'whisky', sake: 'sake', tequila: 'tequila', champagne: 'champagne', 'craft beer': 'craft-beer' };
  const chipRow = $('.chip-row', app);
  if (chipRow) {
    chipRow.addEventListener('click', (event) => {
      const chip = event.target.closest('[data-home-chip]');
      if (!chip) return;
      const label = String(chip.dataset.homeChip || '');
      const slug = HOME_CATEGORY_SLUGS[label.trim().toLowerCase()];
      if (slug) { location.href = `drinks.html?category=${slug}`; return; }
      if (searchInput) searchInput.value = label;
      runHomepageSearch();
    });
  }
}

async function renderVenueDirectory() {
  const app = $('#app');
  app.innerHTML = `
    <section class="hero" style="min-height:60vh;"><div class="hero-media" style="background-image:url('${siteImages.rooftop}')"></div><div class="container hero-grid"><div class="hero-copy"><span class="kicker">Bars & Restaurants</span><h1>Where Hong Kong <span class="text-pink headline-script">drinks</span>.</h1><p class="lead">Browse cocktail bars, rooftops, hotel lounges, wine-led restaurants, and tasting spots with useful detail before you book.</p></div><div class="search-shell"><div class="search-tabs"><span class="search-tab active">Filter venues</span></div><div class="filter-bar" style="margin-bottom:0;"><input id="venue-query" class="input" placeholder="Search venues, bars, rooftops..." /><select id="venue-area" class="select"><option value="all">All locations</option></select><select id="venue-type" class="select"><option value="all">All venue types</option></select><select id="venue-tier" class="select"><option value="all">All tiers</option><option value="enhanced">Enhanced</option><option value="featured">Featured</option><option value="standard">Standard</option></select><button id="venue-reset" class="btn btn-ghost">Reset</button></div><div id="venue-results-note"></div></div></div></section>
    <section class="section"><div class="container"><div class="section-head"><div><span class="eyebrow">Featured venues</span><h2>Standout places for date nights, celebrations, and serious drinks.</h2><p class="lead" style="margin-top:14px;">Start with the venues people most often search for when they want atmosphere, strong drinks, and an easy booking path.</p></div></div><div id="venue-enhanced" class="grid grid-4"></div></div></section>
    <section class="section-tight"><div class="container"><div class="section-head"><div><span class="eyebrow">More to explore</span><h2>More bars, dining rooms, and drinking spots across Hong Kong.</h2><p class="lead" style="margin-top:14px;">Compare neighbourhoods, styles, and drinks focus before you decide where to go.</p></div></div><div id="venue-featured" class="grid grid-5"></div></div></section>
    <section class="section" id="join-venues"><div class="container"><div class="section-head"><div><span class="eyebrow">All venues</span><h2>Explore the wider Hong Kong venue directory.</h2><p class="lead" style="margin-top:14px;">Filter by neighbourhood, venue style, or drinks focus to plan the right evening faster.</p></div></div><div class="list-panel"><div class="table-head"><div>Venue</div><div>Location</div><div>Phone</div><div>Food type</div></div><div id="venue-standard"></div></div><div class="pagination"><button id="venue-prev" class="btn btn-ghost btn-small">Previous</button><span id="venue-page" class="muted"></span><button id="venue-next" class="btn btn-ghost btn-small">Next</button></div></div></section>`;

  const queryInput = $('#venue-query');
  const areaSelect = $('#venue-area');
  const typeSelect = $('#venue-type');
  const tierSelect = $('#venue-tier');
  const vData = await fetchVenues();
  const areas = [...new Set([...vData.enhanced, ...vData.featured].map(v => v.area).concat(vData.standard.map(v => v[1])))];
  const types = [...new Set([...vData.enhanced, ...vData.featured].map(v => v.cuisine).concat(vData.standard.map(v => v[3])))];
  areas.sort().forEach(a => areaSelect.insertAdjacentHTML('beforeend', `<option value="${a}">${a}</option>`));
  types.sort().forEach(t => typeSelect.insertAdjacentHTML('beforeend', `<option value="${t}">${t}</option>`));
  const requestedArea = queryParam('area');
  const requestedQuery = queryParam('q') || '';
  if (requestedArea && areas.includes(requestedArea)) areaSelect.value = requestedArea;
  if (queryInput) queryInput.value = requestedQuery;

  let page = 1; const perPage = 6;
  function filterMatch(itemArea, itemType, tier, searchFields = []) {
    const matchArea = areaSelect.value === 'all' || itemArea === areaSelect.value;
    const matchType = typeSelect.value === 'all' || itemType === typeSelect.value;
    const matchTier = tierSelect.value === 'all' || tier === tierSelect.value;
    const matchQuery = matchesSearch(searchFields, queryInput?.value || '');
    return matchArea && matchType && matchTier && matchQuery;
  }
  function render() {
    const enhanced = vData.enhanced.filter(v => filterMatch(v.area, v.cuisine, 'enhanced', [v.name, v.area, v.cuisine, v.specialty, v.booking])).slice(0, 12);
    const featured = vData.featured.filter(v => filterMatch(v.area, v.cuisine, 'featured', [v.name, v.area, v.cuisine])).slice(0, 20);
    const standard = vData.standard.filter(v => filterMatch(v[1], v[3], 'standard', [v[0], v[1], v[3]]));
    $('#venue-enhanced').innerHTML = enhanced.length ? enhanced.map(v => renderCard({...v, tierLabel:'Enhanced'}, {type:'venue', href:`venue-template.html?slug=${v.slug}`, cta:`${ctaLink('View', `venue-template.html?slug=${v.slug}`, 'btn btn-primary btn-small')}${ctaLink('Book', v.website, 'btn btn-ghost btn-small', 'Book', venueBookingAttrs(v, 'directory'))}`})).join('') : '<div class="empty-state">No enhanced venues match these filters yet.</div>';
    $('#venue-featured').innerHTML = featured.length ? featured.map(v => renderCard({...v, tierLabel:'Featured'}, {type:'venue', small:true, href:buildSearchHref('/bars-restaurants', v.name, v.area), cta:ctaLink('View listing', buildSearchHref('/bars-restaurants', v.name, v.area), 'btn btn-ghost btn-small')})).join('') : '<div class="empty-state">No featured venues match these filters.</div>';
    const totalPages = Math.max(1, Math.ceil(standard.length / perPage));
    page = Math.min(page, totalPages);
    const slice = standard.slice((page - 1) * perPage, page * perPage);
    $('#venue-standard').innerHTML = slice.length ? slice.map(row => `<div class="list-row"><div><strong>${row[0]}</strong></div><div>${row[1]}</div><div>${row[2]}</div><div>${row[3]}</div></div>`).join('') : '<div class="empty-state">No standard venues match these filters.</div>';
    const totalMatches = enhanced.length + featured.length + standard.length;
    $('#venue-page').textContent = `Page ${page} of ${totalPages}`;

    // Analytics: venue search impressions. Without this a venue's search-terms
    // report is always empty — only the drinks search was being captured. Real
    // searches only, and only for DB-backed venues (the bundled fallback list
    // has no id to attribute to).
    if (dsAnalytics && typeof dsAnalytics.impressions === 'function' && queryInput?.value) {
      const venueImpressions = [...enhanced, ...featured].filter(v => v && v.id).map(v => ({ venue_id: v.id }));
      if (venueImpressions.length) dsAnalytics.impressions(queryInput.value, venueImpressions, 'venue');
    }
    $('#venue-results-note').innerHTML = `<div class="notice">Showing <strong>${totalMatches}</strong> matching venues${queryInput?.value ? ` for “${queryInput.value}”` : ''}${areaSelect.value !== 'all' ? ` in ${areaSelect.value}` : ''}.</div>`;
    $('#venue-prev').disabled = page <= 1; $('#venue-next').disabled = page >= totalPages;
    bindSaveButtons(app);
  }
  [areaSelect, typeSelect, tierSelect].forEach(el => el.addEventListener('change', () => { page = 1; render(); }));
  queryInput?.addEventListener('input', () => { page = 1; render(); });
  $('#venue-reset').addEventListener('click', () => { if (queryInput) queryInput.value = ''; areaSelect.value = 'all'; typeSelect.value = 'all'; tierSelect.value = 'all'; page = 1; render(); });
  $('#venue-prev').addEventListener('click', () => { if (page > 1) { page--; render(); } });
  $('#venue-next').addEventListener('click', () => { page++; render(); });
  render();
}

async function renderSupplierDirectory() {
  const app = $('#app');
  app.innerHTML = `
    <section class="hero" style="min-height:60vh;"><div class="hero-media" style="background-image:url('${siteImages.shop}')"></div><div class="container hero-grid"><div class="hero-copy"><span class="kicker">Supplier directory</span><h1>Where Hong Kong <span class="text-gold headline-script">buys</span>.</h1><p class="lead">Browse wine merchants, sake specialists, craft breweries, whisky retailers, and importers with direct store links and useful local context.</p></div><div class="search-shell"><div class="search-tabs"><span class="search-tab active">Filter suppliers</span></div><div class="filter-bar" style="margin-bottom:0;"><input id="supplier-query" class="input" placeholder="Search merchants, sake, whisky, wine..." /><select id="supplier-area" class="select"><option value="all">All locations</option></select><select id="supplier-type" class="select"><option value="all">All specialties</option></select><select id="supplier-tier" class="select"><option value="all">All tiers</option><option value="enhanced">Enhanced</option><option value="featured">Featured</option><option value="standard">Standard</option></select><button id="supplier-reset" class="btn btn-ghost">Reset</button></div><div id="supplier-results-note"></div></div></div></section>
    <section class="section"><div class="container"><div class="section-head"><div><span class="eyebrow">Featured suppliers</span><h2>Reliable merchants and specialists to check first.</h2><p class="lead" style="margin-top:14px;">Good for premium bottles, gift buys, cellar hunting, and everyday favourites from trusted Hong Kong sellers.</p></div></div><div id="supplier-enhanced" class="grid grid-4"></div></div></section>
    <section class="section-tight"><div class="container"><div class="section-head"><div><span class="eyebrow">More suppliers</span><h2>More wine shops, breweries, and spirits specialists across Hong Kong.</h2><p class="lead" style="margin-top:14px;">Compare by category and location, then head straight to the supplier site when something fits.</p></div></div><div id="supplier-featured" class="grid grid-5"></div></div></section>
    <section class="section" id="join-trade"><div class="container"><div class="section-head"><div><span class="eyebrow">Full directory</span><h2>Browse the wider Hong Kong supplier list.</h2><p class="lead" style="margin-top:14px;">Compare merchants by area, specialty, and shopping route before you click through to buy.</p></div></div><div class="list-panel"><div class="table-head"><div>Supplier</div><div>Location</div><div>Phone</div><div>Specialty</div></div><div id="supplier-standard"></div></div></div></section>`;
  const queryInput = $('#supplier-query'); const area = $('#supplier-area'); const type = $('#supplier-type'); const tier = $('#supplier-tier');
  const sData = await fetchSuppliers();
  const supplierAreas = [...new Set([...sData.enhanced, ...sData.featured].map(s => s.area).concat(sData.standard.map(s => s[1])))].sort();
  const supplierTypes = [...new Set([...sData.enhanced, ...sData.featured].map(s => s.specialty).concat(sData.standard.map(s => s[3])))].sort();
  supplierAreas.forEach(v => area.insertAdjacentHTML('beforeend', `<option value="${v}">${v}</option>`));
  supplierTypes.forEach(v => type.insertAdjacentHTML('beforeend', `<option value="${v}">${v}</option>`));
  const requestedArea = queryParam('area');
  const requestedQuery = queryParam('q') || '';
  if (requestedArea && supplierAreas.includes(requestedArea)) area.value = requestedArea;
  if (queryInput) queryInput.value = requestedQuery;
  function match(a, t, tierName, searchFields = []) { return (area.value === 'all' || a === area.value) && (type.value === 'all' || t === type.value) && (tier.value === 'all' || tier.value === tierName) && matchesSearch(searchFields, queryInput?.value || ''); }
  function render() {
    const enhanced = sData.enhanced.filter(s => match(s.area, s.specialty, 'enhanced', [s.name, s.area, s.specialty]));
    const featured = sData.featured.filter(s => match(s.area, s.specialty, 'featured', [s.name, s.area, s.specialty]));
    const standard = sData.standard.filter(s => match(s[1], s[3], 'standard', [s[0], s[1], s[3]]));
    $('#supplier-enhanced').innerHTML = enhanced.length ? enhanced.map(s => renderCard({...s, tierLabel:'Enhanced'}, {type:'supplier', hideMetaPills:true, href:`supplier-template.html?slug=${s.slug}`, cta:`<a class="btn btn-primary btn-small" href="/supplier-template?slug=${s.slug}">View</a>`})).join('') : '<div class="empty-state">No enhanced suppliers match these filters.</div>';
    $('#supplier-featured').innerHTML = featured.length ? featured.map(s => renderCard({...s, tierLabel:'Featured'}, {type:'supplier', hideMetaPills:true, small:true, href:hasUsableHref(s.website) ? s.website : buildSearchHref('/suppliers', s.name, s.area), cta:hasUsableHref(s.website) ? ctaLink('Visit website', s.website, 'btn btn-ghost btn-small') : ctaLink('View listing', buildSearchHref('/suppliers', s.name, s.area), 'btn btn-ghost btn-small')})).join('') : '<div class="empty-state">No featured suppliers match these filters.</div>';
    $('#supplier-standard').innerHTML = standard.length ? standard.map(row => `<div class="list-row"><div><strong>${row[0]}</strong></div><div>${row[1]}</div><div>${row[2]}</div><div>${row[3]}</div></div>`).join('') : '<div class="empty-state">No standard suppliers match these filters.</div>';
    const totalMatches = enhanced.length + featured.length + standard.length;
    $('#supplier-results-note').innerHTML = `<div class="notice">Showing <strong>${totalMatches}</strong> matching suppliers${queryInput?.value ? ` for “${queryInput.value}”` : ''}${area.value !== 'all' ? ` in ${area.value}` : ''}.</div>`;
    bindSaveButtons(app);
  }
  [area, type, tier].forEach(el => el.addEventListener('change', render));
  queryInput?.addEventListener('input', render);
  $('#supplier-reset').addEventListener('click', () => { if (queryInput) queryInput.value=''; area.value='all'; type.value='all'; tier.value='all'; render(); });
  render();
}

async function renderDrinksPage() {
  const app = $('#app');
  const query = queryParam('q') || '';
  const area = queryParam('area') || '';
  const allDrinks = await fetchDrinks();
  const filteredDrinks = allDrinks.filter(d => matchesSearch([d.name, d.supplier, d.type, d.area], query) && (!area || d.area === area));
  // Analytics: impressions for the results actually rendered (capped in
  // analytics.js; fires only when there is a real keyword).
  if (dsAnalytics && typeof dsAnalytics.impressions === 'function') {
    dsAnalytics.impressions(query, filteredDrinks.map(d => ({ drink_id: d.id })), 'product');
  }
  app.innerHTML = `
    <section class="hero" style="min-height:56vh;"><div class="hero-media" style="background-image:url('${siteImages.event}')"></div><div class="container hero-grid"><div class="hero-copy"><span class="kicker">Drinks</span><h1>Bottles actually available in Hong Kong.</h1><p class="lead">From cellar icons to sake, Champagne, beer, spirits, and no-alcohol discoveries — all routed to local suppliers.</p></div><div class="search-shell"><div class="search-tabs"><span class="search-tab active">Search results</span></div><div class="notice">Showing <strong>${filteredDrinks.length}</strong> drinks${query ? ` for “${query}”` : ''}${area ? ` in ${area}` : ''}.</div><div class="panel" style="padding:18px; background:transparent; border:none; box-shadow:none;"><div class="muted" style="display:grid; gap:10px;"><span>Direct links to local supplier stores</span><span>HK pricing and neighbourhood context</span><span>A mix of discovery bottles and everyday favourites</span></div></div></div></div></section>
    <section class="section"><div class="container"><div class="section-head"><div><span class="eyebrow">Featured bottles</span><h2>Popular drinks from Hong Kong suppliers.</h2></div></div>${filteredDrinks.length ? `<div class="grid grid-4">${filteredDrinks.map(d => renderCard({...d}, {type:'drink', portrait:true, showBadge:false, showDescription:false, href:`/bottles/${d.slug || slugify(d.name)}`, cta:d.tier==='enhanced' ? `${ctaLink('View', `/bottles/${d.slug || slugify(d.name)}`, 'btn btn-primary btn-small', 'View')}${d.buy ? ` <a class="btn btn-ghost btn-small" href="${d.buy}" target="_blank" rel="noreferrer">Buy →</a>` : ''}` : ctaLink('View', `/bottles/${d.slug || slugify(d.name)}`, 'btn btn-ghost btn-small')})).join('')}</div>` : (allDrinks.length ? '<div class="empty-state">No drinks match that search yet. Try a broader bottle name, category, or area.</div>' : '<div class="empty-state">No drinks listed yet. Local suppliers are adding their stock — check back soon.</div>')}</div></section>`;
  bindSaveButtons(app);
}

function flashNotice(message) {
  const existing = document.querySelector('.flash-notice');
  if (existing) existing.remove();
  const el = document.createElement('div');
  el.className = 'flash-notice';
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => { el.classList.add('flash-notice--show'); }, 10);
  setTimeout(() => { el.classList.remove('flash-notice--show'); setTimeout(() => el.remove(), 300); }, 2800);
}

function starRating(rating) {
  if (!rating) return '';
  const full = Math.round(rating);
  let html = '';
  for (let i = 1; i <= 5; i++) html += i <= full ? '★' : '☆';
  return `<span class="stars" aria-label="${rating} out of 5">${html}</span>`;
}

function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleDateString('en-HK', { year: 'numeric', month: 'short', day: 'numeric' });
}

async function renderBottleDetail() {
  const app = $('#app');
  const name = queryParam('name') || bottleSlugFromPath() || '';
  if (!name) {
    app.innerHTML = `<div class="empty-state">No bottle specified. <a href="/drinks">Browse drinks →</a></div>`;
    return;
  }

  // Slug first (exact, handles accents); name-matching only as a fallback for
  // old /product?name= links.
  let rows = (await fetchDrinksBySlug(name)) || [];
  if (!rows.length) rows = (await fetchDrinkByName(decodeURIComponent(name).replace(/-/g, ' ').trim())) || [];
  // If slug-based name with special chars fails, try fuzzy match
  if (!rows.length && name.includes('-')) {
    const fuzzy = await fetchDrinkByNameSlug(name);
    if (fuzzy) rows = [fuzzy];
  }
  // Dead links (check_status 'dead', set by the check-links job) never render.
  // A row we know returns 404 must not appear as a live offer — that is the
  // whole point of the health columns.
  const liveRows = rows.filter(r => r.check_status !== 'dead');

  // Old /product?name=<slug> URLs are still reachable, but the bottle's real
  // page is now /bottles/<slug>. Point the canonical there so the two do not
  // compete and the query-string version retires from the index.
  const canonicalSlug = bottleSlugFromPath() || (rows[0] && rows[0].slug) || '';
  if (canonicalSlug) {
    const canonicalLink = document.head.querySelector('link[rel="canonical"]');
    if (canonicalLink) canonicalLink.setAttribute('href', `https://drinksearcher.net/bottles/${canonicalSlug}`);
  }
  const supplierRows = liveRows
    .filter(r => (r.supplier_name || '').trim() || (r.buy_url || '').trim() || (r.price || '').trim())
    .sort((a, b) => {
      // Numeric sort: `price` is free text, and ordering it as text put
      // HK$1,500 above HK$98.
      const pa = dsPriceNum(a.price);
      const pb = dsPriceNum(b.price);
      if (pa === null && pb === null) return 0;
      if (pa === null) return 1;
      if (pb === null) return -1;
      return pa - pb;
    });
  const supplierCount = supplierRows.length;

  // Analytics: one product_view per product page render. The RPC dedupes a
  // repeat inside 30 minutes for the same session, so tab refreshes don't
  // inflate the number.
  if (typeof dsTrack === 'function' && rows.length && rows[0].id) {
    dsTrack('product_view', { drink_id: rows[0].id });
  }

  // Enrich each supplier row with the supplier's DIRECTORY PROFILE (area,
  // min_order, tier, website) so the compare table can show location, MOQ
  // and the enhanced-tier Buy now CTA.
  const supplierNames = [...new Set(supplierRows.map(r => (r.supplier_name || '').trim()).filter(Boolean))];
  const supplierProfileByName = new Map();
  if (supplierNames.length) {
    const { data: supProfiles } = await sb.from('suppliers')
      .select('name, area, min_order, tier, website')
      .in('name', supplierNames);
    (supProfiles || []).forEach(p => supplierProfileByName.set(p.name, p));
  }
  supplierRows.forEach(r => {
    const p = supplierProfileByName.get((r.supplier_name || '').trim());
    r.supplier_area = p ? (p.area || '') : '';
    r.supplier_min_order = p ? (p.min_order || '') : '';
    r.supplier_tier = p ? (p.tier || 'standard') : 'standard';
  });
  if (!supplierCount) {
    app.innerHTML = `<div class="empty-state">Bottle not found: "${safe(decodeURIComponent(name))}". <a href="/drinks">Browse drinks →</a></div>`;
    return;
  }
  const drink = supplierRows[0];
  const cheapestPrice = supplierRows[0].price;
  const highestPrice = supplierRows.length > 1 ? supplierRows[supplierRows.length - 1].price : null;
  const priceDisplay = supplierCount > 1 ? `${cheapestPrice} – ${highestPrice}` : cheapestPrice;
  const venues = await fetchVenuesForDrink(drink.id);
  const reviews = await fetchReviewsForItem('drink', drink.id);
  const slug = slugify(drink.name);

  // OG meta tags
  document.title = `${drink.name} — drinksearcher.net`;
  const metaDesc = $(`meta[name="description"]`);
  if (metaDesc) metaDesc.setAttribute('content', `${drink.name} — from ${priceDisplay}. ${supplierCount} supplier${supplierCount>1?'s':''}. Find where to drink it in Hong Kong.`);

  app.innerHTML = `
    <nav class="breadcrumb"><div class="container">
      <a href="/">Home</a> › <a href="/drinks">Drinks</a>${drink.type ? ` › <a href="/drinks?q=${encodeURIComponent(drink.type)}">${safe(drink.type)}</a>` : ''} › <span>${safe(drink.name)}</span>
    </div></nav>

    <section class="section bottle-hero">
      <div class="container bottle-page-col">
        <div class="bottle-hero-grid">
          <div class="bottle-hero-info">
            <span class="kicker">${safe(drink.type || '')}</span>
            <h1>${safe(drink.name)}</h1>
            <div class="bottle-meta">
              ${drink.origin ? `<span class="meta-tag">${safe(drink.origin)}</span>` : ''}
              ${drink.abv ? `<span class="meta-tag">${safe(drink.abv)} ABV</span>` : ''}
            </div>
            <div class="bottle-price">${safe(hkd(priceDisplay))}</div>
            <p class="bottle-price-caption">Across ${supplierCount} supplier${supplierCount > 1 ? 's' : ''}</p>
            ${drink.description ? `<p class="bottle-desc">${safe(drink.description)}</p>` : ''}
            ${!drink.description && (drink.origin || drink.abv) ? `<p class="bottle-desc muted">${[
              drink.type ? `${safe(drink.type)}` : '',
              drink.origin ? `from ${safe(drink.origin)}` : '',
              drink.abv ? `${safe(drink.abv)} ABV` : ''
            ].filter(Boolean).join(' · ')}</p>` : ''}
            <div class="bottle-actions">
              ${saveButton({id: `drink:${slug}`, name: drink.name, kind: 'drink'})}
            </div>
          </div>
          <div class="bottle-hero-media">
            <img src="${safe(dsImage(drink.image) || 'assets/images/bottle-placeholder.svg')}" alt="${safe(drink.name)}" class="bottle-hero-img" onerror="this.src='assets/images/bottle-placeholder.svg'">
          </div>
        </div>
        ${supplierCount ? `
        <div class="supplier-inline" style="margin-top:24px">
          <div class="section-head supplier-buy-head">
            <span class="eyebrow">Where to buy</span><h3>${supplierCount} supplier${supplierCount>1?'s':''} in Hong Kong</h3>
          </div>
          <div class="supplier-compare-table" style="margin-top:14px">
            ${supplierRows.map((s, i) => `
              <div class="supplier-row">
                <div class="supplier-row__topline">
                  <span class="supplier-row__name">${safe(s.supplier_name || 'Supplier')}</span>
                  <span class="supplier-row__price">${safe(hkd(s.price))} ${dsHealthBadge(s)}</span>
                </div>
                <div class="supplier-row__meta">${[s.supplier_area ? safe(s.supplier_area) : '', s.supplier_min_order ? 'Min. order ' + safe(hkd(s.supplier_min_order)) : ''].filter(Boolean).join(' · ')}${s.check_status === 'out_of_stock' ? ' · <span class="supplier-row__oos">listed as unavailable</span>' : ''}</div>
                <div class="supplier-row__foot">
                  ${s.availability ? `<span class="supplier-row__stock ${s.availability.toLowerCase().includes('stock') ? 'in-stock' : ''}">${safe(s.availability)}</span>` : '<span></span>'}
                ${(i === 0 || s.buy_url || s.supplier_tier === 'enhanced' || s.supplier_tier === 'featured') ? `<div class="supplier-row__actions">
                  ${s.check_status === 'out_of_stock'
                    ? (s.buy_url ? `<a href="${safe(s.buy_url)}" target="_blank" rel="noreferrer" class="btn btn-ghost btn-small" data-track-id="${safe(s.id)}" data-track-name="${safe(s.name)}" data-track-supplier="${safe(s.supplier_name || '')}">Check stock</a>` : '')
                    : s.buy_url ? `<a href="${safe(s.buy_url)}" target="_blank" rel="noreferrer" class="btn btn-primary btn-small" data-track-id="${safe(s.id)}" data-track-name="${safe(s.name)}" data-track-supplier="${safe(s.supplier_name || '')}">Buy now →</a>` : (s.supplier_tier === 'enhanced' || s.supplier_tier === 'featured') ? `<a href="/supplier-template?slug=${safe(slugify(s.supplier_name || ''))}" class="btn btn-ghost btn-small">View supplier</a>` : ''}
                  <a class="supplier-row__report" href="mailto:hello@drinksearcher.net?subject=${encodeURIComponent('Listing report: ' + (s.name || ''))}&body=${encodeURIComponent('This listing looks wrong or the link is broken:\n\n' + (s.name || '') + '\n' + (s.buy_url || ''))}" title="Report a wrong price or a broken link">Report</a>
                </div>` : ''}
                </div>
              </div>
            `).join('')}
          </div>
        </div>
        ` : ''}
      </div>
    </section>
  </div>

    ${dsFeature('venues') && venues.length ? `
    <section class="section bottle-venues">
      <div class="container">
        <div class="section-head" style="margin-bottom:52px;">
          <div><span class="eyebrow">Drink it here</span><h2 class="product-venue-title">Where to enjoy ${safe(drink.name)} in Hong Kong</h2></div>
        </div>
        <div class="grid grid-3">
          ${venues.map(v => `
            <article class="card venue-card">
              <div class="card-media">
                <img src="${safe(v.image || 'assets/images/cocktail-bar.jpg')}" alt="${safe(v.name)}" onerror="this.src='assets/images/cocktail-bar.jpg'">
                <span class="card-badge">${v.verified ? '✓ Verified' : 'Reported'}</span>
              </div>
              <div class="card-body">
                <span class="card-kicker">${safe(v.area || '')} · ${safe(v.cuisine || '')}</span>
                <h3 class="card-title">${safe(v.name)}</h3>
                ${v.specialty ? `<p class="card-subtitle">${safe(v.specialty)}</p>` : ''}
                <div class="card-actions">
                  <a class="btn btn-ghost btn-small" href="/venue-profile?name=${slugify(v.name)}">View →</a>
                  ${v.website && v.website !== '#' ? `<a class="btn btn-primary btn-small" href="${safe(v.website)}" target="_blank" rel="noreferrer">Book →</a>` : ''}
                </div>
              </div>
            </article>
          `).join('')}
        </div>
      </div>
    </section>
    ` : (dsFeature('venues') ? `
    <section class="section bottle-venues">
      <div class="container">
        <div class="section-head">
          <div><span class="eyebrow">Drink it here</span><h2>No venues tagged yet</h2></div>
        </div>
        <p class="muted">Know a bar that pours this? <a href="/signup">Join as a venue</a> and tag it.</p>
      </div>
    </section>
    ` : '')}

    <section class="section bottle-reviews">
      <div class="container">
        <div class="section-head">
          <div><span class="eyebrow">What people say</span><h2>Reviews for ${safe(drink.name.split(' ').slice(0, 3).join(' '))}</h2></div>
        </div>
        ${reviews.length ? `
          <div class="reviews-list">
            ${reviews.map(r => `
              <div class="review-card">
                <div class="review-header">
                  <span class="review-author">${safe(r.author)}</span>
                  ${r.rating ? starRating(r.rating) : ''}
                  <span class="review-date">${formatDate(r.createdAt)}</span>
                </div>
                <p class="review-content">${safe(r.content)}</p>
              </div>
            `).join('')}
          </div>
        ` : `
          <div class="empty-state">No reviews yet. Be the first to share your experience.</div>
        `}
        <div class="review-form-shell" id="review-form-shell">
          <h3>Write a review</h3>
          <p class="muted" id="review-signin-prompt">Please <a href="/signin">sign in</a> to leave a review.</p>
          <form id="review-form" style="display:none;">
            <textarea id="review-content" rows="4" placeholder="What did you think of this bottle? Where did you try it?" required></textarea>
            <div class="review-rating-row">
              <label>Rating (optional):</label>
              <select id="review-rating">
                <option value="">No rating</option>
                <option value="5">★★★★★</option>
                <option value="4">★★★★</option>
                <option value="3">★★★</option>
                <option value="2">★★</option>
                <option value="1">★</option>
              </select>
            </div>
            <button type="submit" class="btn btn-primary">Submit review</button>
          </form>
        </div>
      </div>
    </section>
  `;

  // Delegated click tracking for the Buy buttons (replaces inline onclick,
  // which interpolated DB strings into an attribute — an XSS vector).
  // Outbound clicks are deliberately never deduped: every tap counts.
  $('#app').querySelectorAll('[data-track-id]').forEach(btn => {
    btn.addEventListener('click', () => {
      trackClick(btn.dataset.trackId, btn.dataset.trackName, btn.dataset.trackSupplier);
      if (typeof dsTrack === 'function') {
        dsTrack('outbound_click', {
          drink_id: btn.dataset.trackId,
          surface: btn.dataset.trackSurface || 'price_row'
        });
      }
    });
  });

  // Wire up review form
  const user = await dsAuth.getCurrentUser().catch(() => null);
  const form = $('#review-form');
  const prompt = $('#review-signin-prompt');
  if (user) {
    if (form) form.style.display = 'block';
    if (prompt) prompt.style.display = 'none';
  }
  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const content = $('#review-content').value.trim();
      if (!content) return;
      try {
        await submitReview({ drinkId: drink.id, content, rating: parseInt($('#review-rating').value) || null });
        flashNotice('Review submitted — it will appear after approval.');
        form.reset();
      } catch (err) {
        flashNotice('Failed to submit review. Please try again.');
      }
    });
  }

  bindSaveButtons(app);
}

async function renderEventsPage() {
  const app = $('#app');
  const query = queryParam('q') || '';
  const area = queryParam('area') || '';
  const allEvents = await fetchEvents();
  const filteredEvents = allEvents.filter(e => matchesSearch([e.name, e.venue, e.type, e.area], query) && (!area || e.area === area));
  const cards = filteredEvents.length ? `<div class="grid grid-3">${filteredEvents.map(e => renderCard({...e, description:e.venue, tierLabel:e.type}, {type:'event', className:'event-card', href:buildSearchHref('/events', e.name, e.area), cta:ctaLink('Event details', hasUsableHref(e.url) ? e.url : buildSearchHref('/events', e.name, e.area), 'btn btn-primary btn-small', 'Details soon', eventClickAttrs(e))})).join('')}</div>` : '<div class="empty-state">No current events match that search yet — try a venue, event type, or a broader area.</div>';

  // Analytics: event views. There is no per-event detail page — events render as
  // cards — so a "view" means the listing was displayed. Only DB-backed events
  // carry an id; anything else is skipped rather than miscounted. Capped so a
  // long results page cannot dominate a venue's numbers.
  if (dsAnalytics && typeof dsAnalytics.track === 'function') {
    filteredEvents.slice(0, 20).forEach(ev => {
      if (!ev || !ev.id) return;
      dsAnalytics.track('event_view', { event_id: ev.id, venue_id: ev.venue_id || undefined, source: 'events' });
    });
  }
  app.innerHTML = `
    <section class="hero" style="min-height:56vh;"><div class="hero-media" style="background-image:url('${siteImages.event}')"></div><div class="container hero-grid"><div class="hero-copy"><span class="kicker">Events</span><h1>Tastings, launches, guest shifts, and social nights.</h1><p class="lead">Masterclasses, pairings, cocktail takeovers, launch nights, and zero-proof happenings around Hong Kong.</p></div><div class="search-shell"><div class="search-tabs"><span class="search-tab active">Plan your next night out</span></div><div class="notice">Showing <strong>${filteredEvents.length}</strong> events${query ? ` for “${query}”` : ''}${area ? ` in ${area}` : ''}.</div><p class="muted">From hotel tastings to bar collabs and community-led pours.</p></div></div></section>
    <section class="section"><div class="container"><div class="section-head"><div><span class="eyebrow">Upcoming events</span><h2>What's on around Hong Kong.</h2><p class="lead" style="margin-top:14px;">Tastings, launches, guest shifts, and social nights across Hong Kong — find your next night out.</p></div></div>${cards}</div></section>`;
  bindSaveButtons(app);
}

// Starts a Stripe Checkout session for a paid tier and redirects to Stripe.
// Requires the user to be signed in (the subscription is keyed to their
// profile). Not signed in -> stash the intent, send them to sign in, and
// resume the checkout automatically after login.
async function startCheckout(planSlug) {
  const user = await dsAuth.getCurrentUser();
  if (!user) {
    // No account yet: 'List your business' is the only path that actually creates
    // one. Sending a first-time buyer to sign-in was a dead end, and with the CSP
    // blocking the inline handler these buttons did nothing at all.
    try { localStorage.setItem('ds_pending_plan', String(planSlug)); } catch (e) { /* noop */ }
    const kind = String(planSlug).startsWith('venue') ? 'venue' : 'merchant';
    const planParam = String(planSlug).replace(/_/g, '-');
    location.href = '/list-your-business?type=' + kind + '&plan=' + encodeURIComponent(planParam);
    return;
  }
  const type = String(planSlug).startsWith('venue') ? 'venue' : 'merchant';
  const successUrl = `${location.origin}/dashboard.html?role=${type}&checkout=success`;
  const cancelUrl = `${location.origin}/pricing.html`;
  let btn = null;
  try {
    btn = document.querySelector(`[data-checkout-plan="${planSlug}"]`);
  } catch (e) { /* noop */ }
  const originalLabel = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Redirecting to Stripe…'; }
  try {
    const { data: sessionData } = await sb.auth.getSession();
    const token = (sessionData && sessionData.session && sessionData.session.access_token) || '';
    const res = await fetch(`${SUPABASE_URL}/functions/v1/create-checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ plan: planSlug, successUrl, cancelUrl })
    });
    let data = null;
    try { data = await res.json(); } catch (e2) { data = null; }
    if (!res.ok) throw new Error((data && data.error) || `Checkout request failed (${res.status})`);
    if (!data || !data.url) throw new Error('No checkout URL returned');
    location.href = data.url;
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = originalLabel; }
    const msg = String(e && e.message ? e.message : e);
    alert('Checkout could not be started: ' + msg);
  }
}

// Opens Stripe's hosted Customer Portal: cancel, switch plan, update card and
// download invoices there. Card data never touches this site, and cancellation
// policy (at period end) is enforced by Stripe rather than by our code.
async function openBillingPortal(flow) {
  try {
    const { data: sessionData } = await sb.auth.getSession();
    const token = (sessionData && sessionData.session && sessionData.session.access_token) || '';
    if (!token) { location.href = '/signin'; return; }
    const role = state.activeRole || 'merchant';
    const res = await fetch(`${SUPABASE_URL}/functions/v1/billing-portal`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({
        returnUrl: `${location.origin}/dashboard.html?role=${role}`,
        flow: flow || ''
      })
    });
    let data = null;
    try { data = await res.json(); } catch (e2) { data = null; }
    if (!res.ok || !data || !data.url) throw new Error((data && data.error) || `Billing request failed (${res.status})`);
    location.href = data.url;
  } catch (e) {
    alert('Billing could not be opened: ' + String(e && e.message ? e.message : e));
  }
}

async function renderPricingPage() {
  const app = $('#app');
  app.innerHTML = `
    <section class="hero pricing-hero" style="min-height:44vh;">
      <div class="hero-media" style="background-image:url('${siteImages.shop}')"></div>
      <div class="container">
        <div class="hero-copy">
          <span class="kicker">Business memberships</span>
          <h1 class="pricing-hero-title">Turn local discovery into measurable demand.</h1>
          <p class="lead">Plans for Hong Kong suppliers who want credible profiles, direct customer actions and better visibility.</p>
          <div class="pricing-toggle" style="margin-top:28px"><span class="badge jade">Founding offer</span></div>
          <p class="muted" style="margin-top:12px">Founding members lock today's lower price for life — standard rates return once the launch window closes. Most approved profiles can be ready in 2–5 working days after content and verification are complete.</p>
          <div class="hero-actions" style="margin-top:30px">
            <a class="btn btn-primary" href="/list-your-business?type=merchant">Start your application</a>
            ${dsFeature('venues') ? '<a class="btn btn-ghost" href="/list-your-business?type=venue">Claim your venue</a>' : ''}
          </div>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="container">
        <div class="section-head section-head-single"><div><span class="eyebrow">Merchant memberships</span><h2>Built for suppliers, retailers, importers, and breweries.</h2></div></div>
        <div class="grid grid-4 pricing-grid">
          <article class="price-card">
            <span class="badge gold">Starter</span>
            <h3>Merchant Starter</h3>
            <p class="muted">Free company profile and your first 25 products.</p>
            <div class="price"><span class="amount">HK$0</span><span class="price-period">/ month</span></div>
            <ul class="feature-list">
              <li>Free company profile</li>
              <li>25 product listings</li>
              <li>Website and contact details</li>
              <li>Standard supplier directory placement</li>
              <li>Click insights: monthly snapshot email</li>
            </ul>
            <a class="btn btn-ghost btn-block" href="/list-your-business?type=merchant&plan=merchant-starter">Start free</a>
          </article>
          <article class="price-card featured-tier">
            <span class="badge jade">Founding offer</span>
            <h3>Merchant Enhanced</h3>
            <p class="muted">Stronger visibility and 100 listings for early supporters.</p>
            <div class="price"><span class="amount">HK$388</span><span class="price-period">/ month</span></div>
            <div class="price-note"><s>HK$980</s> standard rate · founding price locked for life</div>
            <ul class="feature-list">
              <li>Everything in Starter</li>
              <li>100 product listings</li>
              <li>Enhanced directory placement</li>
              <li>Homepage featured eligibility</li>
              <li>Priority support</li>
              <li>Click insights: full dashboard</li>
            </ul>
            <button class="btn btn-primary btn-block" type="button" data-checkout-plan="merchant_enhanced" data-action="startCheckout('merchant_enhanced')">Choose Enhanced</button>
          </article>
          <article class="price-card featured-tier">
            <span class="badge pink">Featured</span>
            <h3>Merchant Featured</h3>
            <p class="muted">High-visibility reach — up to 500 listings, featured placement and EDM inclusion.</p>
            <div class="price"><span class="amount">HK$888</span><span class="price-period">/ month</span></div>
            <div class="price-note"><s>HK$1,488</s> standard rate · founding price locked for life</div>
            <ul class="feature-list">
              <li>Everything in Enhanced</li>
              <li>Up to 500 product listings</li>
              <li>Featured directory placement</li>
              <li>Direct links to products on your site</li>
                            <li>Inclusion in marketing EDMs</li>
              <li>Click insights: full dashboard + benchmarks</li>
            </ul>
            <button class="btn btn-primary btn-block" type="button" data-checkout-plan="merchant_featured" data-action="startCheckout('merchant_featured')">Choose Featured</button>
          </article>
          <article class="price-card">
            <span class="badge pink">Premium</span>
            <h3>Merchant Premium</h3>
            <p class="muted">The whole catalogue, top placement, and a managed hand.</p>
            <div class="price"><span class="amount">HK$2,480</span><span class="price-period">/ month</span></div>
            <ul class="feature-list">
              <li>Everything in Featured</li>
              <li>Unlimited product listings</li>
              <li>Featured directory placement</li>
              <li>Homepage premium supplier block</li>
              <li>Priority support for launches</li>
              <li>Click insights: full dashboard + benchmarks + monthly report (coming soon)</li>
            </ul>
            <button class="btn btn-primary btn-block" type="button" data-checkout-plan="merchant_premium" data-action="startCheckout('merchant_premium')">Choose Premium</button>
          </article>
        </div>
      </div>
    </section>

    ${dsFeature('venues') ? `<section class="section-tight">
      <div class="container">
        <div class="section-head section-head-single"><div><span class="eyebrow">Bar & restaurant memberships</span><h2>Simple venue plans with booking and event upside.</h2></div></div>
        <div class="grid grid-3 pricing-grid">
          <article class="price-card">
            <span class="badge gold">Starter</span>
            <h3>Venue Starter</h3>
            <p class="muted">Free venue profile for brand presence and discovery.</p>
            <div class="price"><span class="amount">HK$0</span><span class="price-period">/ month</span></div>
            <ul class="feature-list">
              <li>Basic venue profile</li>
              <li>Address, phone, cuisine type</li>
              <li>Standard venue directory placement</li>
              <li>1 event listing</li>
              <li>Click insights: monthly snapshot email</li>
            </ul>
            <a class="btn btn-ghost btn-block" href="/list-your-business?type=venue&plan=venue-starter">Start free</a>
          </article>
          <article class="price-card featured-tier">
            <span class="badge jade">Founding offer</span>
            <h3>Venue Enhanced</h3>
            <p class="muted">A stronger story and direct booking conversion.</p>
            <div class="price"><span class="amount">HK$388</span><span class="price-period">/ month</span></div>
            <div class="price-note"><s>HK$980</s> standard rate · founding price locked for life</div>
            <ul class="feature-list">
              <li>Everything in Starter</li>
              <li>Enhanced venue page</li>
              <li>Direct booking link (SevenRooms / Bistrochat / site)</li>
              <li>Image-led listing card</li>
              <li>Priority directory placement</li>
              <li>Click insights: monthly snapshot email + booking clicks</li>
            </ul>
            <button class="btn btn-primary btn-block" type="button" data-checkout-plan="venue_enhanced" data-action="startCheckout('venue_enhanced')">Choose Venue Enhanced</button>
          </article>
          <article class="price-card">
            <span class="badge pink">Growth</span>
            <h3>Venue Enhanced + Events</h3>
            <p class="muted">For venues hosting frequent tastings and guest shifts.</p>
            <div class="price"><span class="amount">HK$688</span><span class="price-period">/ month</span></div>
            <div class="price-note"><s>HK$1,480</s> standard rate · founding price locked for life</div>
            <ul class="feature-list">
              <li>Everything in Venue Enhanced</li>
              <li>Unlimited event listings</li>
              <li>Always-on event promotion slot</li>
              <li>Homepage event consideration</li>
              <li>Seasonal campaign priority</li>
              <li>Click insights: monthly snapshot email + booking clicks + benchmarks (coming soon)</li>
            </ul>
            <button class="btn btn-secondary btn-block" type="button" data-checkout-plan="venue_enhanced_events" data-action="startCheckout('venue_enhanced_events')">Choose Growth Plan</button>
          </article>
        </div>
      </div>

    <section class="section-tight">
      <div class="container">
        <div class="section-head"><div><span class="eyebrow">Pricing FAQ</span><h2>What analytics do I get?</h2></div></div>
        <div class="panel">
          <p class="lead" style="margin:0;">Every plan includes the monthly snapshot email covering your profile views and outbound clicks, and paid plans add the live dashboard — Enhanced adds per-product clicks and click-through rate, Featured adds category benchmarks, and Premium adds a shareable monthly report.</p>
        </div>
      </div>
    </section>
    </section>` : ''}

  `;

  // Resume a checkout that was interrupted by a sign-in redirect.
  try {
    const pendingPlan = localStorage.getItem('ds_pending_plan');
    if (pendingPlan) {
      localStorage.removeItem('ds_pending_plan');
      const user = await dsAuth.getCurrentUser();
      if (user) startCheckout(pendingPlan);
    }
  } catch (e) { /* noop */ }
}

function renderLeadCapturePage() {
  const app = $('#app');
  const user = storage.getCurrentUser();
  if (!user) storage.setPostAuthRedirect(currentPagePath());
  // Venue onboarding is off with the venue directory: a venue that signed up now
  // would land on a profile nobody can reach.
  const requestedType = (queryParam('type') === 'venue' && !dsFeature('venues')) ? 'merchant' : (queryParam('type') || 'merchant');
  const requestedPlan = queryParam('plan') || (requestedType === 'venue' ? 'venue-enhanced' : 'merchant-starter');
  const source = queryParam('source') || 'site';
  const claimSlug = queryParam('claim') || '';
  let resolvedClaimType = '';
  const plans = {
    merchant: [
      ['merchant-starter', 'Merchant Starter'],
      ['merchant-enhanced', 'Merchant Enhanced'],
      ['merchant-featured', 'Merchant Featured'],
      ['merchant-premium', 'Merchant Premium']
    ],
    venue: [
      ['venue-starter', 'Venue Starter'],
      ['venue-enhanced', 'Venue Enhanced'],
      ['venue-enhanced-events', 'Venue Enhanced + Events']
    ]
  };
  const selectedPlans = plans[requestedType] || plans.merchant;
  const signedInNote = user
    ? `<div class="notice">Signed in as ${user.email}. Your details are prefilled and any submission will appear in your account dashboard.</div>`
    : `<div class="notice">Have an account already? <a class="text-jade" href="/signin">Sign in</a> to prefill your details and track submissions.</div>`;
  app.innerHTML = `
    <section class="hero" style="min-height:62vh;"><div class="hero-media" style="background-image:url('${requestedType === 'venue' ? siteImages.rooftop : siteImages.shop}')"></div><div class="container hero-grid"><div class="hero-copy"><span class="kicker">${requestedType === 'venue' ? 'Claim your venue' : 'List your business'}</span><h1>${requestedType === 'venue' ? 'Claim your venue and start turning visibility into bookings.' : 'List your business and start turning discovery into sales.'}</h1><p class="lead">Tell us about your business and we'll help match you with the right listing, profile, and visibility options.</p><div class="hero-actions"><a class="btn btn-primary" href="/pricing">Back to pricing</a><a class="btn btn-ghost" href="${user ? '/account' : '/signin'}">${user ? 'My account' : 'Sign in'}</a></div></div><div class="search-shell"><span class="eyebrow">Application form</span>${signedInNote}<div class="notice" style="background:rgba(120,180,140,.09);border-color:rgba(120,180,140,.28);color:#d9ecda;"><strong>Free to start.</strong> A free company profile with up to 25 products, no card required. Every listing is reviewed by our team before it goes live.</div><form id="lead-form" class="form-grid" style="margin-top:14px;"><select class="select full" name="listingType"><option value="merchant" ${requestedType === 'merchant' ? 'selected' : ''}>Supplier / Merchant</option>${dsFeature('venues') ? `<option value="venue" ${requestedType === 'venue' ? 'selected' : ''}>Bar / Restaurant / Venue</option>` : ''}</select><input class="input" name="businessName" placeholder="Business name" required /><input class="input" name="contactName" placeholder="Contact name" value="${user?.name || ''}" required /><input class="input" name="email" type="email" placeholder="Email" value="${user?.email || ''}" required /><input class="input" name="phone" type="tel" placeholder="Phone / WhatsApp (optional)" /><input class="input full" name="website" type="url" placeholder="Website or online shop (optional)" /><select class="select" name="businessType" id="lead-business-type" aria-label="Business type">${businessTypeOptions(requestedType)}</select>${!user ? '<input class="input full" name="password" type="password" placeholder="Create password (required for new accounts)" required />' : ''}<div class="turnstile-mount" style="margin-top:12px;"></div><button class="btn btn-primary full" type="submit">${user ? 'Submit application' : 'Create account and submit'}</button><p class="muted" style="font-size:.76rem;margin:10px 0 0;">By submitting you agree to our <a href="/terms">Terms of Service</a> and <a href="/privacy">Privacy Policy</a>.</p></form><div id="lead-notice"></div></div></div></section>
    <section class="section"><div class="container grid grid-2"><div class="panel"><span class="eyebrow">What happens next</span><h2 style="margin:14px 0;">What happens next.</h2><div class="muted" style="display:grid; gap:12px;"><span>• We review your application and listing details.</span><span>• If you're signed in, your account information pre-fills automatically.</span><span>• We confirm the right plan, profile type, and any featured add-ons.</span><span>• Once approved, your business can appear across the directory, profile pages, and relevant discovery sections.</span></div></div><div class="panel"><span class="eyebrow">Why this matters</span><h2 style="margin:14px 0;">Why list on drinksearcher.net.</h2><p class="muted">This is where suppliers and venues move from browsing to joining — with a clear path into profiles, product visibility, featured placements, and direct customer discovery.</p><div class="inline-actions" style="margin-top:18px;"><a class="btn btn-ghost btn-small" href="/suppliers">View suppliers</a>${dsFeature('venues') ? '<a class="btn btn-ghost btn-small" href="/bars-restaurants">View venues</a>' : ''}</div></div></div></section>`;

  mountTurnstile(app);

  // Claim mode: the user is adopting an existing listing (deep-linked ?claim=<slug>).
  if (claimSlug) {
    const claimBanner = (claimedName) => `<div class="notice" style="background:rgba(200,170,110,.08);border:1px solid rgba(200,170,110,.25);color:#e8d5a8;margin:14px 0;">${claimedName ? 'Claiming an existing listing: <strong>' + safe(claimedName) + '</strong>. ' : ''}Your submission will be reviewed before the listing is linked to your account.</div>`;
    (async () => {
      const sup = await sb.from('suppliers').select('name,slug').eq('slug', claimSlug).limit(1);
      let claimed = (sup.data && sup.data[0]) || null;
      let kind = 'merchant';
      if (!claimed) {
        const ven = await sb.from('venues').select('name,slug').eq('slug', claimSlug).limit(1);
        claimed = (ven.data && ven.data[0]) || null;
        if (claimed) kind = 'venue';
      }
      if (claimed) {
        resolvedClaimType = kind;
        const nameInput = $('[name="businessName"]', app);
        if (nameInput) { nameInput.value = claimed.name; nameInput.readOnly = true; }
        const typeSel = $('[name="listingType"]', app);
        if (typeSel) { typeSel.value = kind; typeSel.disabled = true; }
      }
      const form = $('#lead-form', app);
      if (form) form.insertAdjacentHTML('beforebegin', claimBanner(claimed && claimed.name));
    })();
  }

  const typeField = $('[name="listingType"]', app);
  // Suppliers and venues are different kinds of business, so the list changes
  // with the listing type.
  if (typeField) typeField.addEventListener('change', () => {
    const sel = $('#lead-business-type', app);
    if (sel) sel.innerHTML = businessTypeOptions(typeField.value);
  });
  const leadNotice = $('#lead-notice', app);

  $('#lead-form').addEventListener('submit', async e => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const listingType = resolvedClaimType || form.get('listingType');
    const email = String(form.get('email') || '').trim().toLowerCase();
    const contactName = form.get('contactName');
    const businessName = form.get('businessName');

    // Every submission must clear the captcha — the submit-lead Edge Function
    // verifies this token server-side (for signed-in users too).
    const captchaToken = getCaptchaToken();
    if (!captchaToken) {
      leadNotice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Please complete the security check before submitting.</div>';
      return;
    }

    // If not signed in, create a Supabase Auth account first
    if (!user) {
      const password = form.get('password');
      if (!password || password.length < 8) {
        leadNotice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Password must be at least 8 characters.</div>';
        return;
      }
      const signUpResult = await dsAuth.signUp({ name: contactName, city: '', email, password, role: listingType, captchaToken });
      if (!signUpResult.ok) {
        resetTurnstile();
        leadNotice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${signUpResult.message}</div>`;
        return;
      }
      // The signup consumed the captcha token (they're single-use). The lead
      // submission needs a fresh one — reset the widget and wait for the new
      // solve (invisible Turnstile re-solves automatically).
      resetTurnstile();
      const freshToken = await new Promise(resolve => {
        let waited = 0;
        const check = () => {
          const t = getCaptchaToken();
          if (t) return resolve(t);
          if (waited >= 10000) return resolve('');
          waited += 200;
          setTimeout(check, 200);
        };
        check();
      });
      if (!freshToken) {
        leadNotice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Please complete the security check and submit again — your account was created.</div>';
        return;
      }
    }

    const leadPayload = {
      accountEmail: email,
      listingType,
      businessName,
      contactName,
      email,
      source,
      businessType: form.get('businessType') || '',
      phone: form.get('phone') || '',
      website: form.get('website') || '',
      claimedSlug: claimSlug || ''
    };
    let lead = null;
    try {
      lead = await submitLead(leadPayload);
    } catch (e) {
      resetTurnstile();
      leadNotice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not save your enquiry: ${e.message || 'Please try again.'}</div>`;
      return;
    }
    // Persist business fields to the new account's profile (server-side source
    // of truth) so the dashboard shows them immediately — even before admin
    // provisioning creates the directory listing. Best-effort: if the session
    // isn't ready yet, the lead still carries the data for later hydration.
    try {
      const cu = await dsAuth.getCurrentUser();
      if (cu && cu.id) {
        const profilePatch = { business_name: businessName };
        const phoneVal = String(form.get('phone') || '').trim();
        const websiteVal = String(form.get('website') || '').trim();
        if (phoneVal) profilePatch.phone = phoneVal;
        if (websiteVal) profilePatch.website = websiteVal;
        await sb.from('profiles').update(profilePatch).eq('id', cu.id);
      }
    } catch (e) { console.warn('Profile persist after lead failed (non-critical):', e && e.message); }
    leadNotice.innerHTML = `<div class="notice">Account created! Your enquiry for <strong>${businessName}</strong> has been received. Redirecting to your dashboard…</div>`;
    // Send admin notification email
    try {
      await fetch('https://kktlbznmhxaortogqspy.supabase.co/functions/v1/send-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: 'brianking@sky.com',
          template: 'admin_new_lead',
          data: {
            businessName,
            listingType,
            contactName,
            email,
            planInterest: requestedPlan
          }
        })
      });
    } catch (e) { console.warn('Email notification failed (non-critical):', e); }
    // Send welcome email to the new business account
    try {
      await fetch('https://kktlbznmhxaortogqspy.supabase.co/functions/v1/send-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: email, template: 'welcome_business', data: { name: contactName, businessName, listingType } })
      });
    } catch (e) { console.warn('Welcome email failed (non-critical):', e); }
    setTimeout(() => { window.location.href = `dashboard.html?role=${listingType}`; }, 600);
  });
}

function queryParam(name) {
  return new URLSearchParams(location.search).get(name);
}

// Normalises a venue's free-text booking field ('SevenRooms', 'Bistrochat',
// 'Walk-in / Waitlist', 'Website'...) into the vocabulary the analytics rollup
// stores, and marks which event the link should fire.
function venueBookingAttrs(v, surface = 'profile') {
  const id = (v && v.id) ? String(v.id) : '';
  if (!id) return '';
  const b = String((v && v.booking) || '').toLowerCase();
  if (b.includes('sevenrooms')) return ` data-booking-venue="${id}" data-booking-provider="sevenrooms" data-booking-surface="${surface}"`;
  if (b.includes('bistrochat')) return ` data-booking-venue="${id}" data-booking-provider="bistrochat" data-booking-surface="${surface}"`;
  if (b.includes('walk-in') || b.includes('waitlist')) return ` data-outbound-venue="${id}" data-outbound-surface="${surface}"`;
  return ` data-booking-venue="${id}" data-booking-provider="own_site" data-booking-surface="${surface}"`;
}

// Events render as cards rather than pages, so the outbound click is the
// conversion. Only DB-backed events carry an id.
function eventClickAttrs(e) {
  const id = (e && e.id) ? String(e.id) : '';
  if (!id) return '';
  return ` data-event-out="${id}"` + ((e && e.venue_id) ? ` data-event-venue="${e.venue_id}"` : '');
}

// Booking, event and venue-outbound clicks are bound once, at the top level, for
// every page. Binding this inside a page render was a bug: directory and
// homepage Book links fired nothing because that render never ran there.
function bindAttributionClicks() {
  if (window.__dsAttributionBound) return;
  window.__dsAttributionBound = true;
  document.addEventListener('click', (ev) => {
    if (typeof dsTrack !== 'function') return;
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;

    const bk = target.closest('[data-booking-venue]');
    if (bk) {
      dsTrack('booking_click', {
        venue_id: bk.dataset.bookingVenue,
        provider: bk.dataset.bookingProvider || 'own_site',
        surface: bk.dataset.bookingSurface || 'profile'
      });
      return;
    }

    const eo = target.closest('[data-event-out]');
    if (eo) {
      dsTrack('event_outbound_click', {
        event_id: eo.dataset.eventOut,
        venue_id: eo.dataset.eventVenue || undefined,
        surface: 'events_page'
      });
      return;
    }

    const ob = target.closest('[data-outbound-venue]');
    if (ob) {
      dsTrack('outbound_click', {
        venue_id: ob.dataset.outboundVenue,
        surface: ob.dataset.outboundSurface || 'profile'
      });
    }
  });
}
bindAttributionClicks();

async function renderVenueProfile() {
  const slug = queryParam('slug') || 'quinary';
  const app = $('#app');
  
  // Fetch venue from Supabase
  const { data: venues } = await sb.from('venues').select('*').eq('slug', slug).limit(1);
  let v = (venues && venues.length) ? venues[0] : null;
  
  // Fallback: look up in local venueListings.enhanced
  if (!v && typeof venueListings !== 'undefined') {
    const local = venueListings.enhanced.find(x => x.slug === slug);
    if (local) v = local;
  }
  
  if (!v) {
    app.innerHTML = '<section class="section"><div class="container"><div class="empty-state">Venue not found.</div></div></section>';
    return;
  }
  
  const heroBg = v.hero_image || v.image || siteImages.rooftop;
  const logo = v.image || '';
  const rawSite = (v.website && v.website !== '#') ? String(v.website).trim() : '';
  const website = rawSite ? (/^https?:\/\//i.test(rawSite) ? rawSite : 'https://' + rawSite) : '#';
  const claimed = !!v.user_id;

  // Analytics: venue profile view. Only DB-backed venues carry an id, so the
  // bundled fallback list is skipped rather than miscounted.
  if (typeof dsTrack === 'function' && v.id) {
    dsTrack('profile_view', { venue_id: v.id });
  }

  const summaryText = v.summary || ((v.specialty ? 'Known for ' + v.specialty.toLowerCase() + '.' : '') + ' A ' + (v.cuisine || 'bar') + (v.area ? ' in ' + v.area : '') + (v.price ? ' with ' + v.price.toLowerCase() + ' pricing' : '') + '.');
  
  app.innerHTML = `
    <section class="profile-hero"><div class="hero-media" style="background-image:url('${heroBg}')"></div><div class="container profile-content"><div>${logo ? `<img src="${safe(logo)}" alt="Logo" style="width:80px;height:80px;object-fit:cover;border-radius:12px;border:1px solid rgba(255,255,255,.18);margin-bottom:16px;" />` : ''}<span class="kicker">${v.tier === 'enhanced' ? 'Featured venue' : 'Venue'}</span><h1>${safe(v.name)}</h1><p class="lead" style="margin-top:16px;">${safe(venueSubtitle(v))}</p>${summaryText ? `<p style="margin-top:14px;max-width:60ch;color:var(--muted);font-size:1.02rem;line-height:1.65;">${safe(summaryText)}</p>` : ''}<div class="info-strip">${v.area ? `<div class="info-chip"><div class="muted">Area</div><strong>${safe(v.area)}</strong></div>` : ''}${v.cuisine ? `<div class="info-chip"><div class="muted">Category</div><strong>${safe(v.cuisine)}</strong></div>` : ''}${v.price ? `<div class="info-chip"><div class="muted">Price</div><strong>${safe(v.price)}</strong></div>` : ''}${v.cuisine_type ? `<div class="info-chip"><div class="muted">Cuisine</div><strong>${safe(v.cuisine_type)}</strong></div>` : ''}</div></div><div class="panel"><span class="eyebrow">Quick actions</span><div class="inline-actions" style="margin-top:16px;">${v.booking_url ? `<a class="btn btn-primary" href="${safe(v.booking_url)}" target="_blank" rel="noreferrer"${venueBookingAttrs(v, 'profile')}>Book now</a>` : ''}${website !== '#' ? `<a class="btn ${v.booking_url ? 'btn-ghost' : 'btn-secondary'}" href="${safe(website)}" target="_blank" rel="noreferrer">Visit website</a>` : ''}${saveButton({id:`venue:${slug}`, name:v.name, kind:'venue', href:`venue-template.html?slug=${slug}`, meta:v.area})}</div>${v.phone ? `<hr class="sep"><div class="muted" style="display:grid; gap:8px;"><span>${safe(v.phone)}</span>${(v.price || v.cuisine) ? `<span>${[v.price, v.cuisine].filter(Boolean).map(safe).join(' · ')}</span>` : ''}</div>` : ''}</div></div></section>
    ${isPaidVenue(v) && Array.isArray(v.gallery) && v.gallery.length ? `
    <section class="section venue-gallery">
      <div class="container">
        <div class="section-head"><div><span class="eyebrow">Gallery</span><h2>Inside <span class="text-pink headline-script">${safe(v.name)}</span></h2></div><div class="carousel-controls"><button class="carousel-arrow gallery-arrow" type="button" data-dir="-1" aria-label="Previous image">←</button><button class="carousel-arrow gallery-arrow" type="button" data-dir="1" aria-label="Next image">→</button></div></div>
        <div class="gallery-track" id="venue-gallery">
          ${v.gallery.slice(0, 10).map((src, i) => `<figure class="gallery-slide"><img src="${safe(galleryImage(src))}" alt="${safe(v.name)} gallery image ${i + 1}" loading="lazy" /></figure>`).join('')}
        </div>
      </div>
    </section>` : ''}
    ${isPaidVenue(v) && Array.isArray(v.menus) && v.menus.length ? `
    <section class="section venue-menus">
      <div class="container">
        <div class="section-head"><div><span class="eyebrow">Menu</span><h2>What's pouring at <span class="text-pink headline-script">${safe(v.name)}</span></h2></div><div class="carousel-controls"><button class="carousel-arrow gallery-arrow" type="button" data-dir="-1" data-target="venue-menus" aria-label="Previous menu page">←</button><button class="carousel-arrow gallery-arrow" type="button" data-dir="1" data-target="venue-menus" aria-label="Next menu page">→</button></div></div>
        <div class="menu-track" id="venue-menus">
          ${v.menus.slice(0, 6).map((m, i) => {
            const href = menuUrl(m);
            const src = menuSrc(m);
            const pdf = menuIsPdf(m);
            const label = safe((m && m.name) || (v.name + ' menu'));
            return `<figure class="menu-slide"><a class="menu-link" href="${safe(href)}" target="_blank" rel="noreferrer" aria-label="${label}">${src ? `<img src="${safe(src)}" alt="${label} — page ${i + 1}" loading="lazy" />` : `<span class="menu-fallback">${pdf ? 'PDF menu' : 'Menu page'}</span>`}${pdf ? '<span class="menu-flag">PDF</span>' : ''}</a></figure>`;
          }).join('')}
        </div>
      </div>
    </section>` : ''}
    <section class="section-tight"><div class="container${claimed ? '' : ' grid grid-2'}">${claimed ? `<div class="panel"><span class="eyebrow">Find us</span><h3 style="margin:14px 0;">${safe(v.name)}${v.area ? ` · ${safe(v.area)}` : ''}</h3><div style="border-radius:8px;overflow:hidden;border:1px solid var(--border);"><iframe title="Map of ${safe(v.name)}" src="https://maps.google.com/maps?q=${encodeURIComponent(((v.name || '') + ' ' + (v.area || '') + ' Hong Kong').trim())}&output=embed" width="100%" height="300" style="border:0;display:block;" loading="lazy" referrerpolicy="no-referrer-when-downgrade"></iframe></div>${v.maps_url ? `<div class="inline-actions" style="margin-top:14px;"><a class="btn btn-ghost btn-small" href="${safe(v.maps_url)}" target="_blank" rel="noreferrer">Open in Google Maps</a></div>` : ''}</div>` : `<div class="panel"><span class="eyebrow">Claim your venue</span><h3 style="margin:14px 0;">Own this venue?</h3><p class="muted">Add direct booking links, imagery, and promoted placement so guests find you first.</p><div class="inline-actions" style="margin-top:18px;"><a class="btn btn-primary" href="/list-your-business?type=venue&claim=${encodeURIComponent(slug)}">Claim your venue</a></div></div>`}</div></section>
`;
  bindSaveButtons(app);
}

async function renderSupplierProfile() {
  const slug = queryParam('slug') || 'watsons-wine';
  const app = $('#app');

  // Supplier profile now reads straight from Supabase so every listed
  // merchant shows its own (admin-editable) details — never a hardcoded fallback.
  let profile = null;
  let catalogue = [];
  let supplierEvents = [];
  try {
    const { data: suppliers } = await sb.from('suppliers').select('*').eq('slug', slug).limit(1);
    profile = (suppliers && suppliers.length) ? suppliers[0] : null;
    if (profile) {
      const [drinksRes, eventsRes] = await Promise.all([
        sb.from('drinks').select('*').eq('status', 'approved').eq('supplier_name', profile.name).order('price').limit(12),
        sb.from('events').select('*').eq('venue', profile.name).order('created_at').limit(6)
      ]);
      catalogue = (drinksRes.data || []).map(d => ({ name: d.name, price: d.price, image: d.image || '', type: d.type || '', origin: d.origin || '', abv: d.abv || '', description: d.description || '' }));
      supplierEvents = (eventsRes.data || []).map(e => ({ name: e.name, date: e.event_date || '', area: e.area || '', image: e.image || '', venue: e.venue || '' }));
    }
  } catch (e) { /* fall through to bundled fallback below */ }

  // Only fall back to bundled data when Supabase has nothing at all (e.g. table empty).
  if (!profile && typeof supplierProfiles !== 'undefined' && supplierProfiles[slug]) {
    profile = supplierProfiles[slug];
  }

  if (!profile) {
    app.innerHTML = '<section class="section"><div class="container"><div class="empty-state">Supplier not found.</div></div></section>';
    return;
  }

  const name = profile.name;
  const claimed = !!profile.user_id;

  // Analytics: merchant/venue profile view. Only DB-backed profiles carry an
  // id, so bundled fallbacks are skipped rather than miscounted.
  if (typeof dsTrack === 'function' && profile.id) {
    dsTrack('profile_view', { supplier_id: profile.id });
  }
  const heroBg = profile.hero_image || profile.image || profile.hero || siteImages.shop;
  const logo = profile.image || '';
  const area = profile.area || '';
  const specialty = profile.specialty || '';
  const phone = profile.phone || '';
  const rawSite = (profile.website && profile.website !== '#') ? String(profile.website).trim() : '';
  const website = rawSite ? (/^https?:\/\//i.test(rawSite) ? rawSite : 'https://' + rawSite) : '#';
  const summary = profile.summary || '';
  const sellingPoints = Array.isArray(profile.selling_points)
    ? profile.selling_points
    : (Array.isArray(profile.sellingPoints) ? profile.sellingPoints : []);

  // One or two bottles in a three-up grid leaves two dead columns. Small
  // catalogues get full-width rows instead, which also gives the price and
  // description room to be read.
  const catalogueHTML = catalogue.length
    ? (catalogue.length <= 3
        ? `<div class="catalogue-list">${catalogue.map(item => renderCatalogueRow(item)).join('')}</div>`
        : `<div class="grid grid-3">${catalogue.map(item => renderCard({name:item.name, area, price:item.price, image:item.image || siteImages.shop, type:item.type || specialty, description:item.description || ''}, {type:'drink', href:`/bottles/${item.slug || slugify(item.name)}`, cta:`<a class="btn btn-primary btn-small" href="/bottles/${item.slug || slugify(item.name)}">View</a>`})).join('')}</div>`)
    : '<div class="empty-state"><h3>No products listed yet.</h3><p class="muted">This supplier\'s catalogue is being added.</p></div>';

  const eventsHTML = supplierEvents.length
    ? `<div class="grid grid-2">${supplierEvents.map(evt => renderCard({name:evt.name, area:evt.area || area, venue:name, date:evt.date, image:evt.image || siteImages.event, tierLabel:'Supplier event'}, {type:'event', className:'event-card', cta:`<a class="btn btn-primary btn-small" href="/events">Browse events</a>`})).join('')}</div>`
    : '<div class="empty-state"><h3>No upcoming events.</h3><p class="muted">Check back soon for tastings and launches.</p></div>';

  app.innerHTML = `
    <section class="profile-hero"><div class="hero-media" style="background-image:url('${heroBg}')"></div><div class="container profile-content"><div>${logo ? `<img src="${safe(logo)}" alt="Logo" style="width:80px;height:80px;object-fit:cover;border-radius:12px;border:1px solid rgba(255,255,255,.18);margin-bottom:16px;" />` : ''}<span class="kicker">${profile.tier === 'enhanced' ? 'Featured supplier' : 'Supplier'}</span><h1>${safe(name)}</h1>${summary ? `<p class="lead" style="margin-top:16px;">${safe(summary)}</p>` : ''}<div class="info-strip">${claimed ? `<div class="info-chip"><div class="muted">${/online/i.test(area) ? 'Availability' : 'Visit us'}</div><strong>${safe(area)}</strong></div>` : ''}<div class="info-chip"><div class="muted">Specialty</div><strong>${safe(specialty || 'Drinks')}</strong></div>${claimed ? `<div class="info-chip"><div class="muted">Website</div><strong>Online store</strong></div>` : ''}<div class="info-chip"><div class="muted">Listing</div><strong>${claimed ? 'Verified profile' : 'Unclaimed listing'}</strong></div></div></div><div class="panel"><span class="eyebrow">Quick actions</span><div class="inline-actions" style="margin-top:16px;">${claimed && website !== '#' ? `<a class="btn btn-primary" href="${safe(website)}" target="_blank" rel="noreferrer">Visit supplier website</a>` : ''}${saveButton({id:`supplier:${slug}`, name, kind:'supplier', href:`supplier-template.html?slug=${slug}`, meta:area})}</div>${claimed ? `<hr class="sep"><div class="muted" style="display:grid; gap:8px;">${phone ? `<span>${safe(phone)}</span>` : ''}<span>${safe(specialty || '')}</span></div>` : `<hr class="sep"><p class="muted" style="font-size:.82rem;">This listing hasn't been claimed yet — contact details appear once the owner verifies their profile.</p>`}</div></div></section>
    <div class="anchor-nav"><div class="container"><a class="anchor-link active" href="#catalogue">Catalogue</a><a class="anchor-link" href="#overview">Overview</a>${dsFeature('events') ? '<a class="anchor-link" href="#events">Events</a>' : ''}<a class="anchor-link" href="#contact">Contact</a></div></div>
    <section id="catalogue" class="section-tight"><div class="container"><div class="section-head catalogue-head"><div><span class="eyebrow">Catalogue</span><h2>Bottles and categories to start with.</h2><p class="lead" style="margin-top:14px;">Live products this supplier has listed with us.</p></div></div>${catalogueHTML}</div></section>
    <section id="overview" class="section"><div class="container split"><div><span class="eyebrow">Overview</span><h2>${claimed ? 'Why shoppers use this supplier.' : 'About this listing.'}</h2><p class="lead" style="margin-top:16px;">${claimed ? 'Get a quick sense of what this merchant does best, the bottle categories they are known for, and the easiest route to browse or buy locally.' : 'This business appears in our Hong Kong supplier directory. The owner has not claimed the listing yet, so stock and store links are not shown.'}</p></div><div class="panel"><div class="muted" style="display:grid; gap:12px;">${sellingPoints.length ? sellingPoints.map(i => `<span>• ${i}</span>`).join('') : (claimed ? '<span>• Hong Kong supplier</span><span>• Direct store links</span><span>• Local availability</span>' : '<span>• Listed in our Hong Kong supplier directory</span><span>• Profile not yet claimed by the business</span>')}</div></div></div></section>
    ${dsFeature('events') ? `<section id="events" class="section"><div class="container"><div class="section-head"><div><span class="eyebrow">Supplier events</span><h2>Tastings and activations worth watching.</h2><p class="lead" style="margin-top:14px;">Supplier tastings and launches worth planning your calendar around.</p></div></div>${eventsHTML}</div></section>` : ''}
    <section id="contact" class="section"><div class="container ${claimed ? '' : 'grid grid-2'}"><div class="panel"><span class="eyebrow">Contact</span><h3 style="margin:14px 0;">Ready to browse or buy?</h3><div class="muted" style="display:grid; gap:10px;">${claimed ? `${phone ? `<span>${safe(phone)}</span>` : ''}<span>${safe(area || 'Hong Kong')}</span><span><a href="${safe(website)}" target="_blank" rel="noreferrer">${website === '#' ? 'Visit website' : safe(website)}</a></span>` : `<span>Contact details are hidden until this listing is claimed. <a class="text-gold" href="/list-your-business?type=merchant&claim=${encodeURIComponent(slug)}">Claim this listing</a> to add them.</span>`}</div></div>${claimed ? '' : `<div class="panel"><span class="eyebrow">Own this supplier listing?</span><h3 style="margin:14px 0;">Get your profile live</h3><p class="muted">Add your story, catalogue, and store links so shoppers can move from discovery to purchase more easily.</p><div class="inline-actions" style="margin-top:18px;"><a class="btn btn-primary btn-small" href="/list-your-business?type=merchant&claim=${encodeURIComponent(slug)}">Claim this listing</a></div></div>`}</div></section>`;
  bindSaveButtons(app);
}

async function renderSignInPage() {
  const app = $('#app');
  const hash = window.location.hash || '';
  const hashParams = new URLSearchParams(hash.replace('#', ''));
  const queryParams = new URLSearchParams(window.location.search || '');
  const accessToken = hashParams.get('access_token') || queryParams.get('access_token');
  const refreshToken = hashParams.get('refresh_token') || queryParams.get('refresh_token');
  const recoveryType = hashParams.get('type') || queryParams.get('type');
  const authError = hashParams.get('error') || queryParams.get('error');
  const authErrorCode = hashParams.get('error_code') || queryParams.get('error_code');
  const authErrorDesc = hashParams.get('error_description') || queryParams.get('error_description');

  // The reset email's link carries its own one-time token, so it is handled
  // BEFORE the "already signed in" branch: ordered the other way, any browser
  // holding a session renders "Welcome back" and the reset form is unreachable.
  if ((recoveryType === 'recovery' || recoveryType === 'magiclink' || accessToken) && accessToken && refreshToken) {
    app.innerHTML = `
      <section class="hero" style="min-height:52vh;"><div class="hero-media" style="background-image:url('${siteImages.hero}')"></div><div class="container hero-grid"><div class="hero-copy"><span class="kicker">Account</span><h1>Choose a new password.</h1><p class="lead">Enter a new password for your account.</p></div><div class="search-shell"><span class="eyebrow">Reset password</span><form id="recovery-form" class="form-grid" style="margin-top:14px;"><input class="input full" name="password" type="password" placeholder="New password" required minlength="8" /><input class="input full" name="confirm" type="password" placeholder="Confirm new password" required minlength="8" /><button class="btn btn-primary full" type="submit">Update password</button></form><div id="recovery-notice"></div><p class="muted" style="margin-top:16px;"><a class="text-jade" href="/signin">Back to sign in</a></p></div></div></section>`;
    const form = document.getElementById('recovery-form');
    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const password = form.password.value;
        const confirm = form.confirm.value;
        const notice = document.getElementById('recovery-notice');
        if (!notice) return;
        if (!password || password.length < 8) {
          notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Password must be at least 8 characters.</div>';
          return;
        }
        if (password !== confirm) {
          notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Passwords do not match.</div>';
          return;
        }
        notice.innerHTML = '<div class="notice">Updating password...</div>';
        try {
          const { error: sessionError } = await sb.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
          if (sessionError) throw new Error('Session error: ' + sessionError.message);
          const { error: updateError } = await sb.auth.updateUser({ password });
          if (updateError) throw new Error('Update error: ' + updateError.message);
          await sb.auth.signOut();
          window.history.replaceState({}, document.title, location.pathname + location.search);
          notice.innerHTML = '<div class="notice">Password updated. Redirecting to sign in…</div>';
          setTimeout(() => { window.location.href = '/signin'; }, 900);
        } catch (err) {
          notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${err.message || 'Reset failed'}</div>`;
        }
      });
    }
    return;
  }

  // GoTrue redirects a rejected recovery link back here with
  // #error=access_denied&error_code=otp_expired. Nothing read that hash, so the
  // page fell through to a bare sign-in form and a used or scanner-consumed link
  // read as "my password must be wrong".
  let authErrorNotice = '';
  if (authError) {
    const expiredLink = /expired|otp_expired|access_denied/i.test(`${authErrorCode} ${authErrorDesc}`);
    authErrorNotice = expiredLink
      ? '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">That reset link has expired or has already been used. Open the newest email straight away &mdash; some mail scanners consume the link before you do. Still stuck? Press <strong>Forgot password?</strong> for a fresh one.</div>'
      : `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${safe(authErrorDesc || 'That link could not be used. Request a new one with Forgot password?')}</div>`;
    window.history.replaceState({}, document.title, location.pathname + location.search);
  }

  const currentUser = storage.getCurrentUser();
  const hasPending = !!storage.getPendingSave() || new URLSearchParams(window.location.search).get('intent') === 'save';
  if (currentUser) {
    app.innerHTML = `
      <section class="hero" style="min-height:50vh;"><div class="hero-media" style="background-image:url('${siteImages.hero}')"></div><div class="container hero-grid"><div class="hero-copy"><span class="kicker">Already signed in</span><h1>Welcome back, ${currentUser.name || 'friend'}.</h1><p class="lead">Your account is already active in this browser. Head to your dashboard to manage your saved drinks.</p></div><div class="search-shell">${authErrorNotice}<div class="inline-actions"><a class="btn btn-primary btn-block" href="/account">Go to account</a><button id="inline-signout" class="btn btn-ghost btn-block" type="button">Sign out first</button></div></div></div></section>`;
    $('#inline-signout').addEventListener('click', () => { signOutNow(); });
    return;
  }

  app.innerHTML = `
    <section class="hero" style="min-height:56vh;"><div class="hero-media" style="background-image:url('${siteImages.hero}')"></div><div class="container hero-grid"><div class="hero-copy"><span class="kicker">Sign in</span><h1>Access your profile and saved bottle shortlist.</h1><p class="lead">Sign in to save bottles to your account, manage enquiries, and access your business dashboard.</p></div><div class="search-shell"><span class="eyebrow">Account sign in</span>${authErrorNotice}${hasPending ? '<div class="notice">Sign in to finish saving the item you just selected.</div>' : ''}<form id="signin-form" class="form-grid" style="margin-top:14px;"><input class="input full" name="email" type="email" placeholder="Email" required /><input class="input full" name="password" type="password" placeholder="Password" required /><div class="turnstile-mount" style="margin-top:12px;"></div><button class="btn btn-primary full" type="submit">Sign In</button></form><div id="signin-notice"></div><p class="muted" style="margin-top:16px;"><button class="btn btn-ghost btn-small" id="forgot-password-btn" type="button">Forgot password?</button></p><p class="muted">New here? <a class="text-jade" href="/signup">Create an account</a></p></div></div></section>`;
  mountTurnstile(app);
  $('#signin-form').addEventListener('submit', async e => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const notice = $('#signin-notice');
    const captchaToken = getCaptchaToken();
    if (!captchaToken) {
      notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Please complete the security check before signing in.</div>';
      return;
    }
    notice.innerHTML = '<div class="notice">Signing in…</div>';
    let result = await dsAuth.signIn(form.get('email'), form.get('password'), captchaToken);
    if (result.ok) {
      storage.setCurrentUser(result.user);
      notice.innerHTML = '<div class="notice">Signed in successfully. Taking you to your account…</div>';
      setTimeout(() => finishAuthFlow('/account'), 300);
      return;
    }
    if (result.emailNotConfirmed) {
      resetTurnstile();
      notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Email not confirmed. <button class="btn btn-ghost btn-small" style="margin-top:8px;" type="button" id="resend-confirm-signin">Resend confirmation email</button></div><div id="resend-signin-notice"></div>`;
      $('#resend-confirm-signin')?.addEventListener('click', async () => {
        const { error } = await sb.auth.resend({ type: 'signup', email: form.get('email').trim().toLowerCase() });
        const n = $('#resend-signin-notice');
        if (n) n.innerHTML = error ? `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${error.message}</div>` : '<div class="notice">Confirmation email resent.</div>';
      });
      return;
    }
    resetTurnstile();
    notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${safe(result.message || 'Email or password not recognised.')}</div>`;
  });
  $('#forgot-password-btn')?.addEventListener('click', async () => {
    const email = prompt('Enter the email address for your account and we will send a password reset link.');
    if (!email) return;
    const notice = $('#signin-notice');
    if (!notice) return;
    const captchaToken = getCaptchaToken();
    if (!captchaToken) {
      notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Please complete the security check before requesting a reset link.</div>';
      return;
    }
    notice.innerHTML = '<div class="notice">Sending reset link...</div>';
    const { error } = await sb.auth.resetPasswordForEmail(email.trim().toLowerCase(), { redirectTo: `${location.origin}/signin.html`, captchaToken });
    resetTurnstile();
    notice.innerHTML = error
      ? `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${error.message}</div>`
      : '<div class="notice">Reset link sent. Check your inbox and spam folder.</div>';
  });
}

async function renderSignUpPage() {
  const app = $('#app');
  try { await dsAuth.signOut(); } catch {}
  app.innerHTML = `
    <section class="hero" style="min-height:58vh;"><div class="hero-media" style="background-image:url('${siteImages.event}')"></div><div class="container hero-grid"><div class="hero-copy"><span class="kicker">Create account</span><h1>Create your account.</h1><p class="lead">Create an account to save bottles, track enquiries, and manage your supplier profile in one place.</p></div><div class="search-shell"><span class="eyebrow">Sign up</span><form id="signup-form" class="form-grid" style="margin-top:14px;"><input class="input" name="name" placeholder="Full name" required /><input class="input" name="city" placeholder="Preferred district" required /><input class="input full" name="email" type="email" placeholder="Email" required /><input class="input full" name="password" type="password" placeholder="Create password" required /><div class="turnstile-mount" style="margin-top:12px;"></div><button class="btn btn-primary full" type="submit">Create account</button><p class="muted" style="font-size:.76rem;margin:10px 0 0;">By creating an account you agree to our <a href="/terms">Terms of Service</a> and <a href="/privacy">Privacy Policy</a>.</p></form><div id="signup-notice"></div><p class="muted" style="margin-top:16px;">Already have an account? <a class="text-jade" href="/signin">Sign in</a></p></div></div></section>`;
  mountTurnstile(app);
  const form = $('#signup-form');
  const notice = $('#signup-notice');
  if (!form || !notice) return;
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(form);
    const email = String(fd.get('email') || '').trim().toLowerCase();
    const password = String(fd.get('password') || '');
    const name = String(fd.get('name') || '').trim();
    const city = String(fd.get('city') || '').trim();
    if (!email || !name || !password || password.length < 8) {
      notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Please fill in your name, a valid email, and a password of at least 8 characters.</div>';
      return;
    }
    const captchaToken = getCaptchaToken();
    if (!captchaToken) {
      notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Please complete the security check before creating your account.</div>';
      return;
    }
    notice.innerHTML = '<div class="notice">Creating account…</div>';
    const { data: authData, error } = await sb.auth.signUp({ email, password, options: { data: { name, role: 'searcher', city }, captchaToken } });
    if (error) {
      resetTurnstile();
      notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${safe(error.message || 'Sign up failed. Please try again.')}</div>`;
      return;
    }
    const confirmed = !!(authData.user && (authData.user.email_confirmed_at || authData.user.confirmed_at));
    if (!confirmed) {
      const searchShell = $('.search-shell', app);
      if (searchShell) {
        searchShell.innerHTML = `<div class="auth-card"><span class="eyebrow" style="margin-top:24px">Check your inbox</span><h2>Confirm your email to finish.</h2><p class="muted">We sent a confirmation link to <strong>${safe(email)}</strong>. Click it, then sign in to start your shortlist.</p><div class="inline-actions" style="margin-top:22px"><a class="btn btn-primary" href="/signin">Go to sign in</a><button class="btn btn-ghost" id="resend-confirm">Resend email</button></div><div id="signup-notice"></div></div>`;
        $('#resend-confirm')?.addEventListener('click', async () => {
          const { error } = await sb.auth.resend({ type: 'signup', email });
          const n = $('#signup-notice');
          if (n) n.innerHTML = error ? `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${error.message}</div>` : '<div class="notice">Confirmation email resent.</div>';
        });
      }
      return;
    }
    fetch('https://kktlbznmhxaortogqspy.supabase.co/functions/v1/send-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: email, template: 'welcome_consumer', data: { name } })
    }).catch(() => {});
    storage.setCurrentUser({ name, email, role: 'searcher', city });
    notice.innerHTML = '<div class="notice">Account created. Taking you to your account…</div>';
    setTimeout(() => { window.location.href = '/account'; }, 400);
  });
}

async function renderAccountPage() {
  const app = $('#app');
  let user = null;
  try { user = await dsAuth.getCurrentUser(); } catch {}
  storage.setCurrentUser(user);
  if (!user) {
    storage.setPostAuthRedirect('/account');
    window.location.href = '/signin';
    return;
  }
  // Redirect merchant/venue users to their business dashboard
  if (user.role === 'merchant' || user.role === 'venue') {
    window.location.href = '/dashboard?role=' + user.role;
    return;
  }
  app.innerHTML = `
    <section class="hero" style="min-height:48vh;"><div class="hero-media" style="background-image:url('${siteImages.rooftop}')"></div><div class="container hero-grid"><div class="hero-copy"><span class="kicker">My account</span><h1>${user.name || 'Your account'} <span class="text-jade">dashboard</span>.</h1><p class="lead">Manage your profile, keep a shortlist of bottles, and stay on top of your enquiries.</p></div><div class="search-shell"><span class="eyebrow">Profile details</span><form id="account-form" class="form-grid" style="margin-top:14px;"><input class="input" name="name" value="${user.name || ''}" placeholder="Full name" required /><input class="input" name="city" value="${user.city || ''}" placeholder="Preferred district" required /><input class="input full" value="${user.email}" disabled /><button class="btn btn-primary full" type="submit">Update profile</button></form><div id="account-notice"></div></div></div></section>
    <section class="section"><div class="container grid grid-2"><div class="panel"><span class="eyebrow">Saved items</span><h2 style="margin:14px 0;">Your shortlist</h2><div id="saved-items"></div></div><div class="panel"><span class="eyebrow">Account actions</span><h2 style="margin:14px 0;">Keep track of what matters.</h2><div class="muted" style="display:grid; gap:12px;"><span>• Save bottles for later.</span><span>• Review your enquiries and listing requests.</span><span>• Access your business dashboard if you manage a supplier profile.</span></div><div class="inline-actions" style="margin-top:18px;"><a class="btn btn-ghost" href="/drinks">Save more drinks</a><button class="btn btn-secondary" id="account-signout-btn" type="button" data-action="signOutNow">Sign Out</button></div></div></div></section>
    <section class="section-tight"><div class="container"><div class="panel"><span class="eyebrow">My business enquiries</span><h2 style="margin:14px 0;">Submitted lead capture forms</h2><div id="account-leads"></div></div></div></section>`;
  $('#account-form').addEventListener('submit', async e => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    await storage.updateCurrentUserProfile({ name: form.get('name'), city: form.get('city') });
    $('#account-notice').innerHTML = '<div class="notice">Profile updated successfully.</div>';
  });
  renderAccountSaved();
  await renderAccountLeads();
  document.documentElement.dataset.appRendered = 'true';
}

async function renderAccountSaved() {
  const holder = $('#saved-items');
  if (!holder) return;
  let saved = [];
  try { saved = await fetchSavedItems(); } catch { saved = []; }
  holder.innerHTML = saved.length ? `<div class="saved-grid">${saved.map(item => `<div class="panel"><div class="eyebrow">${safe(item.kind)}</div><h3 style="margin:12px 0;">${safe(item.name)}</h3><div class="inline-actions" style="margin-top:16px;">${item.href ? ctaLink('Open', item.href, 'btn btn-ghost btn-small', 'Saved item') : ''}<button class="btn btn-secondary btn-small" data-remove="${safe(item.id)}">Remove</button></div></div>`).join('')}</div>` : '<div class="empty-state">You have not saved any drinks yet.</div>';
  $$('[data-remove]', holder).forEach(btn => btn.addEventListener('click', async () => {
    try { await removeSavedItem(btn.dataset.remove); _savedItemIds.delete(btn.dataset.remove); } catch {}
    renderAccountSaved();
    syncSaveButtons();
  }));
}

async function renderAccountLeads() {
  const holder = $('#account-leads');
  if (!holder) return;
  const user = storage.getCurrentUser();
  if (!user) { holder.innerHTML = '<div class="empty-state">Sign in to view your business enquiries.</div>'; return; }
  let leads = [];
  try { leads = await fetchMyLeads(user.email); } catch (e) { leads = []; }
  holder.innerHTML = leads.length ? `<div class="grid grid-2">${leads.map(lead => `<div class="panel"><div class="eyebrow">${lead.listing_type === 'venue' ? 'Venue enquiry' : 'Merchant enquiry'}</div><h3 style="margin:12px 0;">${safe(lead.business_name)}</h3><p class="muted">${safe(lead.listing_type)} · ${safe(lead.district || '')}</p><div class="muted" style="display:grid; gap:8px; margin-top:14px;"><span>${safe(lead.contact_name)}</span><span>${safe(lead.email)}</span><span>${safe(lead.phone)}</span></div><div class="inline-actions" style="margin-top:16px;"><a class="btn btn-ghost btn-small" href="/list-your-business?type=${safe(lead.listing_type)}">Edit / submit another</a><a class="btn btn-primary btn-small" href="/dashboard?role=${safe(lead.listing_type)}">Open dashboard</a></div></div>`).join('')}</div>` : '<div class="empty-state">No business enquiries yet. Use the lead capture page to submit your first supplier or venue application.</div>';
}


async function removeDashboardItem(idx) {
  var s = storage.getDashboardState();
  if (!s) return;
  var role = s.activeRole || 'merchant';
  var c = s[role];
  if (!c || !Array.isArray(c.items)) return;
  var item = c.items[idx];
  if (!item) return;
  // Real catalogue rows carry a UUID (RLS: "Users can delete own drinks").
  // Anything else is a local-only draft row.
  var isDbRow = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(item.id || ''));
  if (isDbRow) {
    if (!confirm('Remove "' + (item.name || 'this product') + '" from your catalogue?\n\nThis deletes the listing permanently.')) return;
    var res = await sb.from('drinks').delete().eq('id', item.id);
    if (res.error) {
      alert('Could not remove this listing: ' + res.error.message);
      return;
    }
  }
  c.items.splice(idx, 1);
  storage.setDashboardState(s);
  // Re-read from the database so the table always reflects what is really there.
  if (typeof renderBusinessDashboardPage === 'function') renderBusinessDashboardPage();
}

function addDashboardItem() {
  var s = storage.getDashboardState();
  if (!s) return;
  var c = s[s.activeRole || 'merchant'];
  if (!c) return;
  // Listing-limit guard: a disabled button is the UX, this is the backstop for
  // anyone who re-enables it in devtools.
  if ((s.activeRole || 'merchant') === 'merchant' && _listingCap.count >= _listingCap.limit) {
    renderBusinessDashboardPage();
    return;
  }
  c.items.push({ id: s.activeRole + '_' + Date.now(), name: 'New product', price: 'HK$0', status: 'Pending' });
  storage.setDashboardState(s);
  renderBusinessDashboardPage();
}

async function saveDashboardItems() {
  var s = storage.getDashboardState();
  if (!s) return;
  var c = s[s.activeRole || 'merchant'];
  if (!c) return;
  var rows = document.getElementsByClassName('dashboard-row');
  c.items = Array.from(rows).map(function(row, i) {
    var prev = c.items[i] || {};
    // Carry every other field through: rebuilding rows from the DOM alone used
    // to drop status/availability, resetting each badge to "Pending".
    var next = Object.assign({}, prev, {
      id: prev.id || (s.activeRole + '_' + Date.now() + '_' + i),
      name: row.querySelector('[data-item-name]') ? row.querySelector('[data-item-name]').value : '',
      price: row.querySelector('[data-item-price]') ? row.querySelector('[data-item-price]').value : ''
    });
    if (!next.status) next.status = 'Pending';
    return next;
  });
  // Persist the edit. This used to write localStorage only and say nothing, so a
  // corrected price reverted on the next page load — the same class of lie as the
  // import merge.
  var saved = 0, failed = 0, firstErr = '';
  const isUuid = v => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
  for (const it of c.items) {
    if (!it.fromDb || !isUuid(it.id)) continue;
    const { error } = await sb.from('drinks').update({ name: it.name, price: it.price }).eq('id', it.id);
    if (error) { failed++; if (!firstErr) firstErr = error.message; } else saved++;
  }
  storage.setDashboardState(s);
  if (failed) {
    setCatalogueNotice(`<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${saved} listing(s) saved, <strong>${failed} failed</strong> — ${safe(String(firstErr).slice(0, 180))}</div>`);
  } else if (saved) {
    setCatalogueNotice(`<div class="notice">${saved} listing(s) updated.</div>`);
  }
  renderBusinessDashboardPage();
}

// Push rows that only exist in this browser into the database as pending
// submissions. This is the recovery path for an import whose writes failed (and
// for the local-only rows left behind by the old merge).
async function syncLocalItems() {
  var s = storage.getDashboardState();
  if (!s) return;
  var role = s.activeRole || 'merchant';
  var c = s[role];
  if (!c || !Array.isArray(c.unsynced) || !c.unsynced.length) return;
  var notice = document.getElementById('sync-local-notice');
  if (notice) notice.innerHTML = '<div class="notice">Saving ' + c.unsynced.length + ' item(s)…</div>';
  var user = storage.getCurrentUser();
  var userId = null;
  try { userId = (await sb.auth.getUser()).data?.user?.id || null; } catch (e) {}
  if (!userId) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Sign in again before saving — no session was found.</div>';
    return;
  }
  const normKey = v => String(v || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
  const remaining = [];
  var ok = 0, failed = 0, firstErr = '';
  for (const it of c.unsynced.slice()) {
    const base = {
      price: it.price || '',
      availability: it.availability || 'In stock',
      type: it.type || 'Wine',
      varietal: it.varietal || '',
      origin: it.origin || '',
      image: it.image || ''
    };
    if (it.description) base.description = it.description;
    if (it.abv) base.abv = it.abv;
    if (it.buy_url) base.buy_url = it.buy_url;
    const { error } = await sb.from('drinks').insert({
      name: String(it.name || '').trim() || 'Untitled product',
      ...base,
      status: 'pending',
      submitted_by: userId,
      supplier_name: c.listingName || user.name || ''
    });
    if (error) { failed++; remaining.push(Object.assign({}, it, { reason: error.message })); if (!firstErr) firstErr = error.message; }
    else ok++;
  }
  c.unsynced = remaining;
  storage.setDashboardState(s);
  setCatalogueNotice(ok
    ? `<div class="notice">${ok} item(s) sent for approval${failed ? `, <strong style="color:#ffd0e2;">${failed} still failed</strong> — ${safe(String(firstErr).slice(0, 180))}` : ''}.</div>`
    : `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Nothing saved — ${safe(String(firstErr || 'the database refused every row').slice(0, 180))}</div>`);
  renderBusinessDashboardPage();
}

function discardLocalItems() {
  var s = storage.getDashboardState();
  if (!s) return;
  var c = s[s.activeRole || 'merchant'];
  if (!c || !Array.isArray(c.unsynced) || !c.unsynced.length) return;
  if (!confirm('Discard ' + c.unsynced.length + ' unsaved item(s)? They are not on the site, so they cannot be recovered afterwards. Your spreadsheet is the source of truth.')) return;
  c.unsynced = [];
  storage.setDashboardState(s);
  setCatalogueNotice('<div class="notice">Unsaved rows discarded.</div>');
  renderBusinessDashboardPage();
}

function addDashboardEvent() {
  var s = storage.getDashboardState();
  if (!s) return;
  var c = s[s.activeRole || 'merchant'];
  if (!c) return;
  c.events = c.events || [];
  c.events.push({ id: 'evt_' + Date.now(), name: '', date: '', description: '' });
  storage.setDashboardState(s);
  renderBusinessDashboardPage();
}

function removeDashboardEvent(idx) {
  var s = storage.getDashboardState();
  if (!s) return;
  var c = s[s.activeRole || 'merchant'];
  if (!c || !c.events) return;
  c.events.splice(idx, 1);
  storage.setDashboardState(s);
  renderBusinessDashboardPage();
}

function saveDashboardEvents() {
  var s = storage.getDashboardState();
  if (!s) return;
  var c = s[s.activeRole || 'merchant'];
  if (!c) return;
  var rows = document.getElementsByClassName('dashboard-event-row');
  c.events = Array.from(rows).map(function(row, i) {
    return {
      id: c.events && c.events[i] ? c.events[i].id : 'evt_' + Date.now() + '_' + i,
      name: row.querySelector('[data-event-name]') ? row.querySelector('[data-event-name]').value : '',
      date: row.querySelector('[data-event-date]') ? row.querySelector('[data-event-date]').value : '',
      description: row.querySelector('[data-event-desc]') ? row.querySelector('[data-event-desc]').value : ''
    };
  });
  storage.setDashboardState(s);
  renderBusinessDashboardPage();
}

// ── Venue gallery (up to 10 square images) ──────────────────────────────────
// Files are uploaded through the signed upload-image function (slot 'venues'),
// which keeps the Cloudinary secret server-side; the resulting URLs are stored
// on venues.gallery, which the database also caps at 10.
let _venueGallery = [];

async function loadVenueGallery() {
  try {
    const user = await dsAuth.getCurrentUser();
    if (!user || !user.id) { _venueGallery = []; return _venueGallery; }
    const res = await sb.from('venues').select('gallery').eq('user_id', user.id).maybeSingle();
    const g = res && res.data ? res.data.gallery : null;
    _venueGallery = Array.isArray(g) ? g.slice(0, 10) : [];
  } catch (e) { _venueGallery = []; }
  return _venueGallery;
}

async function saveVenueGallery() {
  const user = await dsAuth.getCurrentUser();
  if (!user || !user.id) throw new Error('Please sign in again.');
  const res = await sb.from('venues').update({ gallery: _venueGallery }).eq('user_id', user.id);
  if (res && res.error) throw res.error;
}

async function renderVenueGalleryEditor() {
  const holder = document.getElementById('venue-gallery-editor');
  if (!holder) return;
  await loadVenueGallery();
  holder.innerHTML = _venueGallery.length
    ? _venueGallery.map((src, i) => `<figure class="dash-gallery__item"><img src="${safe(galleryImage(src))}" alt="" /><button type="button" class="dash-gallery__remove" data-action="removeVenueGalleryImage(${i})" aria-label="Remove image">×</button></figure>`).join('')
    : '<p class="muted" style="margin:0;font-size:.88rem;">No images yet — add up to 10 square photos for your gallery.</p>';
}

async function addVenueGalleryImages(files, input) {
  const notice = document.getElementById('venue-gallery-notice');
  const say = (html) => { if (notice) notice.innerHTML = html; };
  const list = Array.from(files || []);
  if (!list.length) return;
  const room = 10 - _venueGallery.length;
  if (room <= 0) { say('<div class="notice">You already have 10 images — remove one first.</div>'); if (input) input.value = ''; return; }
  say('<div class="notice">Uploading…</div>');
  let added = 0, failed = 0;
  for (const file of list.slice(0, room)) {
    try {
      if (!/^image\//.test(file.type)) throw new Error('not an image');
      if (file.size > 10 * 1024 * 1024) throw new Error('too large');
      const dataUri = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const session = await sb.auth.getSession();
      const token = session && session.data && session.data.session ? session.data.session.access_token : '';
      if (!token) throw new Error('not signed in');
      const resp = await fetch(SUPABASE_URL + '/functions/v1/upload-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + token },
        body: JSON.stringify({ slot: 'venues', file: dataUri })
      });
      const out = await resp.json().catch(() => ({}));
      if (!resp.ok || !out.url) throw new Error(out.error || 'upload failed');
      _venueGallery.push(out.url);
      added++;
    } catch (e) { failed++; }
  }
  try { await saveVenueGallery(); }
  catch (e) { say('<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not save gallery: ' + safe(e.message || '') + '</div>'); return; }
  await renderVenueGalleryEditor();
  if (input) input.value = '';
  say('<div class="notice">Added ' + added + ' image' + (added === 1 ? '' : 's') + (failed ? ' — ' + failed + ' failed' : '') + '.</div>');
}

// Explicit button, mirroring the logo/header uploaders. Relying on the file
// input's change event alone proved unreliable, so the upload is an action the
// user presses and can see the result of.
function uploadVenueGalleryImages() {
  const input = document.getElementById('venue-gallery-input');
  const notice = document.getElementById('venue-gallery-notice');
  if (!input || !input.files || !input.files.length) {
    if (notice) notice.innerHTML = '<div class="notice">Choose one or more images first, then press Upload images.</div>';
    return;
  }
  addVenueGalleryImages(input.files, input);
}
window.uploadVenueGalleryImages = uploadVenueGalleryImages;

async function removeVenueGalleryImage(index) {
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= _venueGallery.length) return;
  _venueGallery.splice(i, 1);
  const notice = document.getElementById('venue-gallery-notice');
  try {
    await saveVenueGallery();
    await renderVenueGalleryEditor();
    if (notice) notice.innerHTML = '<div class="notice">Image removed.</div>';
  } catch (e) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not save: ' + safe(e.message || '') + '</div>';
  }
}

// ── Venue menu pages (up to 6, portrait) ────────────────────────────────────
// Menu pages are a Venue Enhanced / Venue Enhanced + Events benefit. The
// database enforces the cap and the tier (migration 088); this editor is the
// friendly layer in front of it. Uploads go through the signed upload-image
// function with slot 'menus', which is the only slot that accepts a PDF.
const VENUE_MENU_MAX = 6;
const VENUE_MENU_PAID_TIERS = ['enhanced', 'featured', 'premium'];
let _venueMenus = [];
let _venueMenuTier = 'standard';

async function loadVenueMenus() {
  try {
    const user = await dsAuth.getCurrentUser();
    if (!user || !user.id) { _venueMenus = []; return _venueMenus; }
    const res = await sb.from('venues').select('menus,tier').eq('user_id', user.id).maybeSingle();
    const d = res && res.data;
    _venueMenus = d && Array.isArray(d.menus) ? d.menus.slice(0, VENUE_MENU_MAX) : [];
    _venueMenuTier = (d && d.tier) || 'standard';
  } catch (e) { _venueMenus = []; }
  return _venueMenus;
}

async function saveVenueMenus() {
  const user = await dsAuth.getCurrentUser();
  if (!user || !user.id) throw new Error('Please sign in again.');
  const res = await sb.from('venues').update({ menus: _venueMenus }).eq('user_id', user.id);
  if (res && res.error) throw res.error;
}

async function renderVenueMenuEditor() {
  const holder = document.getElementById('venue-menu-editor');
  if (!holder) return;
  await loadVenueMenus();
  const paid = VENUE_MENU_PAID_TIERS.includes(String(_venueMenuTier || '').toLowerCase());
  const input = document.getElementById('venue-menu-input');
  const btn = document.querySelector('[data-action="uploadVenueMenuFiles()"]');
  if (!paid) {
    holder.innerHTML = '<p class="muted" style="margin:0;font-size:.88rem;">Menu pages are part of <a href="/pricing">Venue Enhanced</a> and Venue Enhanced + Events. Upgrade to put your menu on your page.</p>';
    if (input) input.disabled = true;
    if (btn) btn.disabled = true;
    return;
  }
  if (input) input.disabled = false;
  if (btn) btn.disabled = false;
  holder.innerHTML = _venueMenus.length
    ? _venueMenus.map((m, i) => {
        const src = menuSrc(m);
        const pdf = menuIsPdf(m);
        const thumb = src
          ? `<img src="${safe(src)}" alt="${safe((m && m.name) || 'Menu page ' + (i + 1))}" />`
          : `<span class="dash-menu__fallback">${pdf ? 'PDF' : 'Page'}</span>`;
        return `<figure class="dash-gallery__item dash-menu__item">${thumb}${pdf ? '<span class="dash-menu__flag">PDF</span>' : ''}<button type="button" class="dash-gallery__remove" data-action="removeVenueMenuItem(${i})" aria-label="Remove menu page">×</button></figure>`;
      }).join('')
    : '<p class="muted" style="margin:0;font-size:.88rem;">No menu pages yet — add up to 6 portrait pages, or a PDF.</p>';
}

async function uploadVenueMenuFiles() {
  const input = document.getElementById('venue-menu-input');
  const notice = document.getElementById('venue-menu-notice');
  const say = (html) => { if (notice) notice.innerHTML = html; };
  if (!VENUE_MENU_PAID_TIERS.includes(String(_venueMenuTier || '').toLowerCase())) {
    say('<div class="notice">Menu pages are part of Venue Enhanced and Venue Enhanced + Events.</div>');
    return;
  }
  if (!input || !input.files || !input.files.length) {
    say('<div class="notice">Choose one or more files first, then press Upload menu pages.</div>');
    return;
  }
  const room = VENUE_MENU_MAX - _venueMenus.length;
  if (room <= 0) {
    say('<div class="notice">You already have ' + VENUE_MENU_MAX + ' menu pages — remove one first.</div>');
    input.value = '';
    return;
  }
  say('<div class="notice">Uploading…</div>');
  const list = Array.from(input.files).slice(0, room);
  let added = 0, failed = 0, lastError = '';
  for (const file of list) {
    try {
      const isPdf = /pdf$/i.test(file.type) || /\.pdf$/i.test(file.name);
      if (!isPdf && !/^image\//.test(file.type)) throw new Error('not an image or PDF');
      if (file.size > 10 * 1024 * 1024) throw new Error('over 10 MB');
      const dataUri = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const session = await sb.auth.getSession();
      const token = session && session.data && session.data.session ? session.data.session.access_token : '';
      if (!token) throw new Error('please sign in again');
      const resp = await fetch(SUPABASE_URL + '/functions/v1/upload-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY, Authorization: 'Bearer ' + token },
        body: JSON.stringify({ slot: 'menus', file: dataUri }),
      });
      const out = await resp.json().catch(() => ({}));
      if (!resp.ok || !out.url) throw new Error(out.error || 'upload failed');
      _venueMenus.push({
        url: out.url,
        type: (out.format === 'pdf' || isPdf) ? 'pdf' : 'image',
        name: String(file.name || 'Menu').replace(/\.[a-z0-9]+$/i, '').slice(0, 80),
      });
      added++;
    } catch (e) { failed++; lastError = String((e && e.message) || e); }
  }
  try { await saveVenueMenus(); }
  catch (e) {
    say('<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not save the menu: ' + safe((e && e.message) || '') + '</div>');
    return;
  }
  await renderVenueMenuEditor();
  if (input) input.value = '';
  say('<div class="notice">Added ' + added + ' menu page' + (added === 1 ? '' : 's') +
    (failed ? ' — ' + failed + ' failed' + (lastError ? ' (' + safe(lastError) + ')' : '') : '') + '.</div>');
}
window.uploadVenueMenuFiles = uploadVenueMenuFiles;

async function removeVenueMenuItem(index) {
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= _venueMenus.length) return;
  _venueMenus.splice(i, 1);
  const notice = document.getElementById('venue-menu-notice');
  try {
    await saveVenueMenus();
    await renderVenueMenuEditor();
    if (notice) notice.innerHTML = '<div class="notice">Menu page removed.</div>';
  } catch (e) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not save: ' + safe((e && e.message) || '') + '</div>';
  }
}
window.removeVenueMenuItem = removeVenueMenuItem;

// Persists the business type (and district) to the business row itself. Before
// this it only wrote to localStorage and announced success, so the directory's
// business type could never be corrected from the dashboard.
async function saveDashboardProfile() {
  var s = storage.getDashboardState();
  if (!s) return;
  var nameEl = document.getElementById('dash-profile-name');
  var cityEl = document.getElementById('dash-profile-city');
  var typeEl = document.getElementById('dash-profile-type');
  if (nameEl) s.profileName = nameEl.value;
  if (cityEl) s.profileCity = cityEl.value;
  storage.setDashboardState(s);

  var notice = document.getElementById('dash-profile-notice');
  var say = function (html) { if (notice) notice.innerHTML = html; };
  say('<div class="notice">Saving…</div>');

  try {
    var user = await dsAuth.getCurrentUser();
    if (!user || !user.id) throw new Error('Please sign in again.');

    var role = s.activeRole === 'venue' ? 'venue' : 'merchant';
    var table = role === 'venue' ? 'venues' : 'suppliers';
    var col = role === 'venue' ? 'cuisine' : 'specialty';

    var patch = {};
    if (typeEl && typeEl.value) patch[col] = typeEl.value;
    if (cityEl && cityEl.value.trim()) patch.area = cityEl.value.trim();
    // Venues publish their own Google Maps listing; the directory falls back to a
    // name search until this is set.
    var mapsEl = document.getElementById('dash-profile-maps');
    if (role === 'venue' && mapsEl && mapsEl.value.trim()) patch.maps_url = mapsEl.value.trim();
    // Booking link drives the "Book now" button in Quick actions.
    var bookEl = document.getElementById('dash-profile-booking');
    if (role === 'venue' && bookEl && bookEl.value.trim()) patch.booking_url = bookEl.value.trim();
    // Food style, shown as the Cuisine block on the venue page.
    var cuiEl = document.getElementById('dash-profile-cuisine');
    if (role === 'venue' && cuiEl && cuiEl.value.trim()) patch.cuisine_type = cuiEl.value.trim();

    if (!Object.keys(patch).length) { say('<div class="notice">Profile updated.</div>'); return; }

    var res = await sb.from(table).update(patch).eq('user_id', user.id);
    if (res && res.error) throw res.error;
    say('<div class="notice">Profile updated.</div>');
  } catch (e) {
    say('<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not save: '
      + safe(e && e.message ? e.message : 'please try again') + '</div>');
  }
}

function fillSampleTemplate() {
  var el = document.getElementById('sheet-import-source');
  if (el) el.value = 'Name,Type,Varietal,Origin,Price,Availability,ABV,Description,Buy URL,Image\n'
    + 'Chardonnay Reserve,White Wine,Chardonnay,Burgundy France,188,In stock,13%,"Elegant white Burgundy: citrus, white peach and a clean mineral finish. Barrel-fermented and aged on lees for texture.",https://example.com/products/chardonnay-reserve,https://example.com/chardonnay.jpg\n'
    + 'Small Batch Gin,Spirit,,London,420,Low stock,44%,"A juniper-forward London dry, distilled in small batches with coriander, angelica and citrus peel.",https://example.com/products/small-batch-gin,https://example.com/gin.jpg\n'
    + 'Barolo Riserva,Red Wine,Nebbiolo,Piedmont Italy,688,In stock,14.5%,"Classic Barolo from Nebbiolo grown on calcareous marl: rose, tar, dried cherry and firm, fine-grained tannins.",https://example.com/products/barolo-riserva,https://example.com/barolo.jpg';
}

// A Google Sheets / Drive / file-host URL cannot be fetched from the browser:
// those hosts send no Access-Control-Allow-Origin header, so the request is
// blocked and all the supplier sees is "Failed to fetch". The import-csv
// function fetches it server-side and returns the text, turning share links
// into the CSV they point at on the way through.
async function fetchCsvText(url) {
  const session = await sb.auth.getSession();
  const token = (session && session.data && session.data.session) ? session.data.session.access_token : '';
  if (!token) throw new Error('Please sign in again, then retry the import.');
  const res = await fetch(`${SUPABASE_URL}/functions/v1/import-csv`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
    body: JSON.stringify({ url })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data || !data.text) {
    const base = (data && data.error) || 'Could not read that sheet. Upload the CSV file instead.';
    throw new Error(data && data.attempted ? base + ' (fetched: ' + data.attempted + ')' : base);
  }
  return data.text;
}
window.fetchCsvText = fetchCsvText;

async function importInventory() {
  const source = document.getElementById('sheet-import-source')?.value?.trim();
  const mode = document.getElementById('sheet-import-mode')?.value || 'append';
  const holder = document.getElementById('sheet-import-notice');
  const setNotice = (html) => { if (holder) holder.innerHTML = html; sessionStorage.setItem('ds_import_notice', html || ''); };
  if (!source) {
    setNotice('<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Add a Google Sheet CSV URL or paste CSV rows first.</div>');
    return;
  }
  setNotice('<div class="notice">Importing…</div>');
  try {
    const text = /^https?:\/\//i.test(source) ? await fetchCsvText(source) : source;
    const items = importItemsFromCSV(text);
    if (!items.length) throw new Error('No inventory rows detected — check the column headers (Name, Price, Image…).');
    const state = storage.getDashboardState();
    const user = storage.getCurrentUser();
    const role = state.activeRole || 'merchant';
    const config = state[role] || (state[role] = { items: [] });
    const userId = (await sb.auth.getUser().catch(() => null))?.data?.user?.id || null;
    const normName = s => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
    const existingByName = {};
    if (userId) {
      const { data: existingRows } = await sb.from('drinks').select('id,name').eq('submitted_by', userId);
      (existingRows || []).forEach(r => { existingByName[normName(r.name)] = r.id; });
    }
    // Listing cap applies to NEW items only (re-imports of existing names update, not add).
    const newItems = items.filter(it => !existingByName[normName(it.name)]);
    const limit = (state.listingLimit != null) ? state.listingLimit : dsFreeListingLimit();
    const used = (state.listingCount != null) ? state.listingCount : (config.items || []).length;
    if (newItems.length > Math.max(0, limit - used)) {
      setNotice(`<div class="notice" style="background:rgba(255,193,7,.08);border-color:rgba(255,193,7,.18);color:#ffd27d;">Your plan allows ${limit} listings (${Math.max(0, limit - used)} left), but this import adds ${newItems.length} new item(s). Re-importing existing products updates them without counting against your limit. <a class="text-gold" href="/pricing">Upgrade</a> to add more items.</div>`);
      return;
    }
    // Upload images first so item.image holds the managed Cloudinary URL before writing.
    let imgOk = 0, imgFail = 0;
    for (const item of items) {
      if (item.image && !/res\.cloudinary\.com/.test(item.image)) {
        try {
          const uploaded = await dsUploadImage(item.image);
          if (uploaded && uploaded !== item.image) imgOk++; else imgFail++;
          item.image = uploaded || item.image;
        } catch (imgErr) {
          // A single unreachable image must never abort the whole import —
          // that is how products silently disappear before they are written.
          imgFail++;
        }
      }
    }
    // Update existing rows by name, insert only new ones. Track failures honestly.
    // Only rows the database ACCEPTED may enter the local cache: merging every CSV
    // row regardless is what made a 22-row import look saved while 20 rows had
    // never been written (Bin 852, 11 Nov).
    let updated = 0, inserted = 0, failed = 0;
    const okItems = [];
    const badItems = [];
    for (const item of items) {
      const existingId = existingByName[normName(item.name)];
      const base = { price: item.price, availability: item.availability || 'In stock', type: item.type || 'Wine', varietal: item.varietal || '', origin: item.origin || '', image: item.image || '' };
      // Only write the content fields when the row actually carried them, so
      // re-importing a spreadsheet that omits a column never erases live copy.
      if (item.description) base.description = item.description;
      if (item.abv) base.abv = item.abv;
      if (item.buy_url) base.buy_url = item.buy_url;
      if (item.description || item.abv || item.buy_url) {
        base.source = 'csv';
        base.enriched_at = new Date().toISOString();
      }
      let error;
      if (existingId) {
        ({ error } = await sb.from('drinks').update(base).eq('id', existingId));
        if (error) { failed++; badItems.push({ item: item, error: error.message }); }
        else { updated++; okItems.push(Object.assign({}, item, { id: existingId })); }
      } else {
        const { error: insErr, data: insData } = await sb.from('drinks')
          .insert({ name: item.name, ...base, status: 'pending', submitted_by: userId, supplier_name: config.listingName || user.name || '' })
          .select('id, status');
        const insRow = Array.isArray(insData) ? insData[0] : insData;
        error = insErr;
        if (error) { failed++; badItems.push({ item: item, error: error.message }); }
        else { inserted++; okItems.push(Object.assign({}, item, { id: insRow && insRow.id, status: (insRow && insRow.status) || 'pending' })); }
      }
    }
    // Merge only what the database accepted, keyed by normalised name.
    const merged = {};
    ((config.items || []).concat(okItems)).forEach(it => { merged[normName(it.name)] = it; });
    config.items = Object.values(merged);
    // Rejected rows are kept, but named for what they are: rows that exist only
    // in this browser. They are shown in their own panel with a retry, instead of
    // silently inflating the catalogue.
    if (badItems.length) {
      const parked = (config.unsynced || []).slice();
      const seen = new Set(parked.map(x => normName(x.name)));
      badItems.forEach(b => {
        if (!seen.has(normName(b.item.name))) { parked.push(Object.assign({}, b.item, { reason: b.error || 'rejected by the database' })); seen.add(normName(b.item.name)); }
      });
      config.unsynced = parked;
    }
    storage.setDashboardState(state);
    const withImg = items.filter(it => it.image).length;
    const imgNote = !withImg ? ' · no image URLs detected (check the Image column)'
      : (imgFail ? ` · ${imgFail} image upload(s) failed` : ` · ${imgOk} image(s) uploaded to Cloudinary`);
    const failNote = failed ? ` · <strong style="color:#ffd0e2;">${failed} write(s) failed</strong>` : '';
    // If nothing landed, say so loudly — a quiet "0 updated, 0 new" is how an
    // import looks successful while the supplier sees an empty catalogue.
    if (failed && !inserted && !updated) {
      setNotice(`<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Nothing was saved — all <strong>${failed}</strong> row(s) were rejected by the database. Your catalogue below is unchanged. Please send us this message so we can check your plan limit.</div>`);
      return;
    }
    const reason = badItems.length ? safe((badItems[0].error || 'rejected').slice(0, 200)) : '';
    setNotice(`<div class="notice">Imported <strong>${items.length}</strong> rows — <strong>${updated}</strong> updated, <strong>${inserted}</strong> new${imgNote}${failNote}.${badItems.length ? `<br><span class="muted">${badItems.length} row(s) were refused by the database and are <strong>not saved</strong>. They are listed under “Not saved yet” below so you can retry them. First error: ${reason}</span>` : ''}</div>`);

    // One email for the whole import, not one per row.
    if (inserted || updated) {
      sendEmail({
        template: 'import_complete',
        data: { total: items.length, inserted, updated, failed, role },
        userId
      });
    }
    setTimeout(() => { if (typeof renderBusinessDashboardPage === 'function') renderBusinessDashboardPage(); }, 600);
  } catch (e) {
    setNotice(`<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${e.message || 'Import failed'}</div>`);
  }
}

async function renderBusinessDashboardPage() {
  const app = $('#app');
  const user = await dsAuth.getCurrentUser();
  storage.setCurrentUser(user);
  if (!user) {
    const role = new URLSearchParams(location.search).get('role') || 'merchant';
    app.innerHTML = `<div class="auth-form" style="min-height:calc(100vh - 72px)"><div class="auth-card"><span class="eyebrow">Business dashboard</span><h2>Sign in to manage your listing.</h2><p class="lead">Your application was submitted. Sign in or create an account to track verification progress and manage your profile.</p><div class="inline-actions" style="margin-top:28px"><a class="btn btn-primary" href="/signin">Sign in</a><a class="btn btn-ghost" href="/signup">Create account</a></div><p class="muted" style="margin-top:18px"><a href="/" class="text-gold">Return to homepage</a></p></div></div>`;
    storage.setPostAuthRedirect(location.pathname + location.search);
    return;
  }
  // A completed Stripe checkout lands here with ?checkout=success — clear any
  // interrupted-checkout flag so a later login never re-opens the payment page.
  if (location.search.indexOf('checkout=success') !== -1) {
    try { localStorage.removeItem('ds_pending_plan'); } catch (e) { /* noop */ }
    try { localStorage.removeItem('ds_post_auth_redirect'); } catch (e) { /* noop */ }
  }
  let state = storage.getDashboardState();
  if (!state) { state = storage.defaultDashboardState(user); }
  const roleQuery = queryParam('role');
  if (roleQuery === 'merchant' || roleQuery === 'venue') state.activeRole = roleQuery;

  // Hydrate profile fields from Supabase (the source of truth) so a
  // supplier/venue sees their real data on any device, not just where they
  // last edited. Priority: live listing (suppliers/venues) > profiles >
  // onboarding lead > local state.
  try {
    const biz = await fetchMyBusiness();
    if (biz) {
      const prof = biz.profile || {};
      const lead = biz.lead || {};
      const leadFor = (lt) => (lead && lead.listing_type === lt ? lead : {});
      // Merchant
      if (biz.supplier) {
        const c = state.merchant;
        c.listingName = biz.supplier.name || c.listingName;
        c.supplierId = biz.supplier.id || c.supplierId;   // scopes the analytics panel
        c.website = biz.supplier.website || c.website;
        c.phone = biz.supplier.phone || c.phone;
        c.district = biz.supplier.area || c.district;
        c.notes = biz.supplier.summary || c.notes;
        c.image = biz.supplier.image || c.image || '';
        c.heroImage = biz.supplier.hero_image || c.heroImage || '';
        c.deliveryTime = biz.supplier.delivery_time || c.deliveryTime || '';
        c.minOrder = biz.supplier.min_order || c.minOrder || '';
        c.contactName = biz.supplier.contact_name || c.contactName || '';
        c.listingStatus = biz.supplier.status || 'published';
      } else {
        const l = leadFor('merchant');
        const c = state.merchant;
        c.listingName = prof.business_name || l.business_name || c.listingName;
        c.website = prof.website || l.website || c.website;
        c.phone = prof.phone || l.phone || c.phone;
        c.district = prof.area || l.district || c.district;
        c.notes = l.notes || c.notes;
      }
      state.hasApplication = !!biz.lead;
      // Venue
      if (biz.venue) {
        const c = state.venue;
        c.listingName = biz.venue.name || c.listingName;
        c.venueId = biz.venue.id || c.venueId;             // scopes the analytics panel
        c.website = biz.venue.website || c.website;
        c.phone = biz.venue.phone || c.phone;
        c.district = biz.venue.area || c.district;
        c.notes = biz.venue.summary || c.notes;
        c.instagram = biz.venue.instagram_handle || c.instagram || '';
        c.image = biz.venue.image || c.image || '';
        c.heroImage = biz.venue.hero_image || c.heroImage || '';
      } else {
        const l = leadFor('venue');
        const c = state.venue;
        c.listingName = prof.business_name || l.business_name || c.listingName;
        c.website = prof.website || l.website || c.website;
        c.phone = prof.phone || l.phone || c.phone;
        c.district = prof.area || l.district || c.district;
        c.notes = l.notes || c.notes;
      }
      storage.setDashboardState(state);
    }
  } catch (e) {
    console.warn('Dashboard hydration skipped:', e && e.message);
  }

  // Entitlement: read the real subscription tier (Supabase) so feature gating
  // reflects the paid plan — not the local "membership" dropdown, which is a
  // placeholder and can't be trusted for access control.
  try {
    const sub = await fetchMySubscription();
    state.directoryTier = (sub && sub.directory_tier) || state.directoryTier || 'standard';
    if (sub && sub.plan) state.plan = sub.plan;
    // A comped plan renews on its own (migration 090). Surface that so a
    // merchant on a comp is not told to "manage billing via Stripe" for a
    // subscription that does not exist there.
    state.gifted = !!(sub && sub.gifted);
    state.compInterval = (sub && sub.comp_interval) || null;
    state.compRenewsAt = (sub && sub.current_period_end) || null;
    // Cancelled via the Stripe portal but still inside the paid month: the tier
    // stays, and the card says when it ends rather than pretending it already has.
    state.cancelAtPeriodEnd = !!(sub && sub.cancel_at_period_end);
    state.periodEnd = (sub && sub.current_period_end) || null;
    // An ended subscription must present as the free plan, even on rows written
    // before the webhook started rewriting `plan` on cancellation.
    if (sub && String(sub.status) === 'cancelled') {
      state.plan = String(role === 'venue' ? 'venue_starter' : 'merchant_starter');
    }
    state.listingLimit = (sub && sub.listing_limit != null) ? sub.listing_limit : dsFreeListingLimit();
    state.listingCount = await countMyListings();
  } catch (e) {
    state.directoryTier = state.directoryTier || 'standard';
    if (state.listingLimit == null) state.listingLimit = dsFreeListingLimit();
    if (state.listingCount == null) state.listingCount = 0;
  }
  // The database is the source of truth for a supplier's own catalogue.
  // localStorage is only a convenience cache: rendered alone, products imported
  // in another browser (or after clearing site data) vanish from the dashboard
  // even though they are live. Supplier rows are readable under the
  // "Users can see their own pending drinks" policy (auth.uid() = submitted_by).
  let catalogueLoadNote = '';
  try {
    const mine = await fetchMyDrinks();
    const merchantCfg = state.merchant || (state.merchant = { items: [] });
    if (!Array.isArray(merchantCfg.items)) merchantCfg.items = [];
    const normKey = s => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
    const dbRows = (mine || []).map(d => ({
      id: d.id,
      name: d.name || '',
      price: d.price || '',
      image: d.image || '',        // product thumbnails in the analytics panel
      availability: d.availability || 'In stock',
      status: d.status || 'pending',
      fromDb: true
    }));
    const dbNames = new Set(dbRows.map(d => normKey(d.name)));
    // A local row the database does not have is NOT a listing. It is a row whose
    // write never landed. The table used to render it anyway, so a supplier saw 22
    // products while the site held 2 (Bin 852, 11 Nov 2026). Park those rows in
    // their own list, shown in their own panel with a retry.
    const localOnly = merchantCfg.items.filter(it => !it.fromDb && !dbNames.has(normKey(it.name)));
    merchantCfg.items = dbRows;
    if (localOnly.length) {
      const parked = (merchantCfg.unsynced || []).slice();
      const seen = new Set(parked.map(x => normKey(x.name)));
      localOnly.forEach(it => {
        if (!seen.has(normKey(it.name))) { parked.push(it); seen.add(normKey(it.name)); }
      });
      merchantCfg.unsynced = parked;
    }
    if (dbNames.size) {
      // Anything that does exist in the database is no longer "not saved".
      merchantCfg.unsynced = (merchantCfg.unsynced || []).filter(x => !dbNames.has(normKey(x.name)));
    }
    if (!(mine || []).length && (state.listingCount || 0) > 0) {
      catalogueLoadNote = `<div class="notice" style="background:rgba(255,193,7,.08);border-color:rgba(255,193,7,.18);color:#ffd27d;">Your plan shows <strong>${state.listingCount}</strong> listing(s) but none were returned for this login. They were most likely submitted under a different account — contact us and we will re-link them to your profile.</div>`;
    }
  } catch (e) {
    console.warn('Could not load your catalogue from the database:', e && e.message);
    catalogueLoadNote = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">We could not load your catalogue from the database. Please reload the page; if it persists, contact us.</div>`;
  }

  // Persist the entitlement-derived fields so other readers (e.g. the sheet
  // import, which re-reads storage.getDashboardState()) see the paid listing
  // limit, not the stale starter default.
  storage.setDashboardState(state);
  _listingCap = { limit: state.listingLimit, count: state.listingCount };

  const roleLocked = !!(roleQuery === 'merchant' || roleQuery === 'venue');
  const renderRole = (role) => {
    const config = state[role] || (state[role] = { items: [] });
    if (!Array.isArray(config.items)) config.items = [];
    const roleTitle = role === 'merchant' ? 'Merchant dashboard' : 'Bar & venue dashboard';
    const roleLabel = role === 'merchant' ? 'Supplier / Merchant' : 'Bar / Venue';
    const listingLabels = role === 'merchant'
      ? ['Product / listing', 'Price', 'Status', '']
      : ['Offer / event / table inventory', 'Price', 'Status', ''];
    const isEnhanced = state.directoryTier === 'enhanced' || state.directoryTier === 'featured' || state.directoryTier === 'premium';
    const planNames = { merchant_starter: 'Merchant Starter', merchant_enhanced: 'Merchant Enhanced', merchant_premium: 'Merchant Premium', venue_starter: 'Venue Starter', venue_enhanced: 'Venue Enhanced', venue_enhanced_events: 'Venue Enhanced + Events' };
    const planName = planNames[state.plan] || (role === 'venue' ? 'Venue Starter' : 'Merchant Starter');
    const listingLimit = (state.listingLimit != null) ? state.listingLimit : dsFreeListingLimit();
    const listingsUsed = (state.listingCount != null) ? state.listingCount : 0;
    const atListingLimit = role === 'merchant' && listingsUsed >= listingLimit;
    const tierRank = { standard: 0, enhanced: 1, featured: 2, premium: 3 };
    const currentRank = tierRank[state.directoryTier] || 0;
    // One ladder per role, and each plan carries the flat list of what it includes
    // so the current plan can show the same list the upgrade cards show. Feature
    // keys (k) let an upgrade card mark an item as already included, improved, or
    // brand new — which is the comparison a supplier is actually trying to make.
    const planLadder = role === 'merchant' ? [
      { key: 'merchant_starter', name: 'Merchant Starter', rank: 0, price: 'Free', was: '', listings: '25 listings', tier: 'Standard', checkout: null,
        features: [
          { k: 'profile', t: 'Supplier profile page' },
          { k: 'listings', t: 'Up to 25 product listings' },
          { k: 'placement', t: 'Standard directory placement' },
          { k: 'import', t: 'Google Sheets + CSV inventory import' }
        ] },
      { key: 'merchant_enhanced', name: 'Merchant Enhanced', rank: 1, price: 'HK$388', was: 'HK$980', listings: '100 listings', tier: 'Enhanced', founding: true, checkout: 'merchant_enhanced',
        features: [
          { k: 'profile', t: 'Supplier profile page' },
          { k: 'listings', t: 'Up to 100 product listings' },
          { k: 'placement', t: 'Enhanced directory placement' },
          { k: 'import', t: 'Google Sheets + CSV inventory import' },
          { k: 'scan', t: 'Website product scan' },
          { k: 'homepage', t: 'Homepage featured eligibility' }
        ] },
      { key: 'merchant_featured', name: 'Merchant Featured', rank: 2, price: 'HK$888', was: 'HK$1,488', listings: '500 listings', tier: 'Featured', founding: true, checkout: 'merchant_featured',
        features: [
          { k: 'profile', t: 'Supplier profile page' },
          { k: 'listings', t: 'Up to 500 product listings' },
          { k: 'placement', t: 'Featured directory placement' },
          { k: 'import', t: 'Google Sheets + CSV inventory import' },
          { k: 'scan', t: 'Website product scan' },
          { k: 'links', t: 'Direct links to your products' },
          { k: 'edm', t: 'Inclusion in marketing EDMs' }
        ] },
      { key: 'merchant_premium', name: 'Merchant Premium', rank: 3, price: 'HK$2,480', was: '', listings: 'Unlimited listings', tier: 'Premium', founding: false, checkout: 'merchant_premium', waitlist: '/list-your-business?type=merchant&plan=merchant-premium',
        features: [
          { k: 'profile', t: 'Supplier profile page' },
          { k: 'listings', t: 'Unlimited product listings' },
          { k: 'placement', t: 'Featured directory placement' },
          { k: 'import', t: 'Google Sheets + CSV inventory import' },
          { k: 'scan', t: 'Website product scan' },
          { k: 'links', t: 'Direct links to your products' },
          { k: 'edm', t: 'Inclusion in marketing EDMs' },
          { k: 'block', t: 'Homepage premium block' }
        ] }
    ] : [
      { key: 'venue_starter', name: 'Venue Starter', rank: 0, price: 'Free', was: '', listings: '', tier: 'Standard', checkout: null,
        features: [
          { k: 'profile', t: 'Venue profile page' },
          { k: 'placement', t: 'Standard directory placement' },
          { k: 'gallery', t: 'Photo gallery' }
        ] },
      { key: 'venue_enhanced', name: 'Venue Enhanced', rank: 1, price: 'HK$388', was: 'HK$980', listings: '', tier: 'Enhanced', founding: true, checkout: 'venue_enhanced',
        features: [
          { k: 'profile', t: 'Venue profile page' },
          { k: 'placement', t: 'Enhanced directory placement' },
          { k: 'gallery', t: 'Photo gallery' },
          { k: 'menu', t: 'Menu carousel (up to 6 pages)' },
          { k: 'booking', t: 'Direct booking link' },
          { k: 'card', t: 'Image-led listing card' }
        ] },
      { key: 'venue_enhanced_events', name: 'Venue Enhanced + Events', rank: 2, price: 'HK$688', was: 'HK$1,480', listings: '', tier: 'Featured', founding: true, checkout: 'venue_enhanced_events',
        features: [
          { k: 'profile', t: 'Venue profile page' },
          { k: 'placement', t: 'Featured directory placement' },
          { k: 'gallery', t: 'Photo gallery' },
          { k: 'menu', t: 'Menu carousel (up to 6 pages)' },
          { k: 'booking', t: 'Direct booking link' },
          { k: 'card', t: 'Image-led listing card' },
          { k: 'events', t: 'Unlimited event listings' },
          { k: 'promo', t: 'Always-on event promotion' }
        ] }
    ];

    // Identify the plan they are on: by key when the subscription row gives one,
    // otherwise the highest plan their directory tier allows.
    const currentPlan = planLadder.find(t => t.key === state.plan)
      || planLadder.reduce((best, t) => (t.rank <= currentRank && t.rank > best.rank ? t : best), planLadder[0]);
    const upgrades = planLadder.filter(t => t.rank > currentPlan.rank);

    // ✓ included on their plan · ↑ same feature, better on this one · + not on their plan
    const compareList = (plan) => plan.features.map(f => {
      const have = currentPlan.features.find(c => c.k === f.k);
      const cls = !have ? 'is-new' : (have.t === f.t ? 'is-have' : 'is-better');
      return `<li class="${cls}">${f.t}</li>`;
    }).join('');
    const ownList = currentPlan.features.map(f => `<li>${f.t}</li>`).join('');
    const upgradeBlock = upgrades.length ? `
          <div class="panel">
            <span class="eyebrow">Upgrade options</span>
            <h2 style="margin:14px 0;">Get more from your listing.</h2>
            <p class="muted" style="margin-bottom:20px;">Compare what each plan unlocks and upgrade in a couple of clicks.</p>
            <div style="display:grid;gap:16px;">
              ${upgrades.map(u => `
              <div class="panel" style="border:1px solid var(--border);">
                <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px;">
                  <h3 style="margin:0;">${u.name}</h3>
                  ${u.founding ? '<span class="badge gold">Founding offer</span>' : '<span class="badge pink">Premium</span>'}
                </div>
                <div style="font-family:var(--serif);font-size:1.5rem;margin:12px 0 2px;">${u.price}<small class="muted" style="font-size:.8rem;">/ month</small></div>
                ${u.was ? `<div class="muted" style="font-size:.82rem;"><s>${u.was}</s> · founding price, locked for life</div>` : ''}
                <div class="muted" style="font-size:.85rem;margin-top:4px;">${u.listings ? u.listings + ' · ' : ''}${u.tier} directory placement</div>
                <ul class="plan-features">
                  ${compareList(u)}
                </ul>
                <div class="small-note" style="margin-top:10px;">✓ already on your plan · ↑ better on this plan · + new</div>
                ${u.checkout
                  ? `<button class="btn btn-primary btn-block" type="button" style="margin-top:18px;" data-action="startCheckout('${u.checkout}')">Upgrade to ${u.name}</button>`
                  : `<a class="btn btn-secondary btn-block" style="margin-top:18px;" href="${u.waitlist}">Join waitlist</a>`}
              </div>`).join('')}
            </div>
          </div>` : '';
    // A new supplier's listing is not public until an admin publishes it. Say so
    // here rather than letting them assume the silence means it is live.
    const listingStatus = (config && config.listingStatus) || '';
    const amberBanner = (title, body) => `<div class="notice" style="margin:0;background:rgba(189,161,111,.10);border:1px solid rgba(189,161,111,.30);border-radius:0;padding:16px clamp(16px,3vw,32px);"><strong>${title}</strong> <span class="muted">${body}</span></div>`;
    let approvalBanner = '';
    if (role === 'merchant') {
      if (listingStatus === 'pending') {
        approvalBanner = amberBanner('Awaiting approval —', 'your listing is saved but not yet visible in the public directory. We review every new supplier before it goes live; you can keep editing in the meantime and we will email you when it is published.');
      } else if (listingStatus === 'rejected') {
        approvalBanner = `<div class="notice" style="margin:0;background:rgba(255,46,126,.10);border:1px solid rgba(255,46,126,.28);border-radius:0;padding:16px clamp(16px,3vw,32px);color:#ffd0e2;"><strong>Not approved —</strong> this listing is hidden from the directory. Reply to our email or contact hello@drinksearcher.net and we will tell you what needs to change.</div>`;
      } else if (!config.listingStatus && !config.supplierId && state.hasApplication) {
        approvalBanner = amberBanner('Application received —', 'we are reviewing your details. Your profile is not public yet; this page fills in as soon as it is approved.');
      }
    }

    const html = `
      <div class="dashboard-shell">
        ${approvalBanner}
        <section class="hero" style="min-height:52vh;">
          <div class="hero-media" style="background-image:url('${role === 'merchant' ? siteImages.shop : siteImages.rooftop}')"></div>
          <div class="container hero-grid">
            <div class="hero-copy">
              <span class="kicker">Business dashboard</span>
              <h1>${roleTitle} for <span class="text-jade">${user.name || 'your account'}</span>.</h1>
              <p class="lead">Manage listings, pricing, availability, featured add-ons, membership position, and account-facing business details from one place.</p>
              <div class="stats-row">
                <div class="stat"><strong>${config.items.length}</strong><span class="muted">active entries</span></div>
                <div class="stat"><strong>${config.membership}</strong><span class="muted">current plan</span></div>
                <div class="stat"><strong>${config.billing}</strong><span class="muted">billing cycle</span></div>
              </div>
            </div>
            <div class="search-shell">
              <span class="eyebrow">Workspace mode</span>
              ${roleLocked ? `
              <div class="notice" style="margin-top:16px;">You are viewing your <strong>${roleQuery} dashboard</strong>. This is your business workspace — only your ${roleQuery} tools and settings are shown here.</div>
              ` : `
              <div class="role-switch" style="margin-top:16px;">
                <button class="toggle-pill ${role === 'merchant' ? 'active' : ''}" data-role-switch="merchant">Merchant view</button>
                <button class="toggle-pill ${role === 'venue' ? 'active' : ''}" data-role-switch="venue">Venue view</button>
              </div>
              <div class="notice">Changes made here stay tied to your signed-in account, so you can manage supplier and venue workflows from one place.</div>
              `}
            </div>
          </div>
        </section>

        <section class="section-tight">
          <div class="container">
            <div class="panel">
              <span class="eyebrow">Listing controls</span>
              <h2 style="margin:14px 0;">${roleLabel} setup</h2>
              <form id="dashboard-profile-form" class="form-grid">
                <input class="input ${role === 'merchant' ? '' : 'full'}" name="listingName" value="${config.listingName}" placeholder="Listing name" />
                ${role === 'merchant' ? `<input class="input" name="contactName" value="${config.contactName || ''}" placeholder="Contact person" />` : ''}
                <input class="input" name="website" value="${config.website}" placeholder="Website or booking URL" />
                <input class="input" name="contactEmail" value="${config.contactEmail}" placeholder="Contact email" />
                <input class="input" name="phone" value="${config.phone}" placeholder="Phone" />
                <select class="select" name="district">${districtOptions(config.district)}</select>
                ${role === 'merchant' ? `<select class="select" name="deliveryTime"><option value="">Delivery time…</option><option value="Same day" ${config.deliveryTime === 'Same day' ? 'selected' : ''}>Same day</option><option value="Next day" ${config.deliveryTime === 'Next day' ? 'selected' : ''}>Next day</option><option value="48 hours" ${config.deliveryTime === '48 hours' ? 'selected' : ''}>48 hours</option><option value="3-5 days" ${config.deliveryTime === '3-5 days' ? 'selected' : ''}>3-5 days</option></select><input class="input" name="minOrder" value="${config.minOrder || ''}" placeholder="MOQ for free delivery (e.g HK$500)" />` : ''}
                ${role === 'venue' ? `<input class="input" name="instagram" value="${config.instagram || ''}" placeholder="Instagram handle (e.g. @quinaryhk)" />` : ''}
                <textarea class="input full" name="notes" rows="4" placeholder="Tell us about your business (max 50 words)">${config.notes}</textarea>
                <div class="dashboard-field full" style="grid-column:1/-1;">
                  <span>Profile image / logo (square)</span>
                  <div style="display:flex;align-items:center;gap:12px;margin-top:8px;">
                    <img id="dashboard-logo-preview" src="${safe(config.image || '')}" alt="Logo preview" style="width:72px;height:72px;object-fit:cover;border-radius:8px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.03);${config.image ? '' : 'display:none;'}" />
                    <div style="display:flex;flex-direction:column;gap:8px;">
                      <button class="btn btn-secondary btn-small" type="button" data-action="dsDashboardImageUpload('${role}','logo')">Upload logo</button>
                      <button class="btn btn-ghost btn-small" type="button" id="dashboard-remove-image" data-action="dsDashboardImageRemove('logo')" ${config.image ? '' : 'style="display:none;"'}>Remove</button>
                    </div>
                  </div>
                  <input type="hidden" name="image" id="dashboard-logo-input" value="${safe(config.image || '')}" />
                  <div class="small-note">Square, e.g. 800 × 800 px. Preferably on a white background. JPG, PNG or WebP, up to 5 MB. Shown as your logo on your profile and in directory cards.</div>
                </div>
                <div class="dashboard-field full" style="grid-column:1/-1;">
                  <span>Header / banner image (wide)</span>
                  <div style="display:flex;align-items:center;gap:12px;margin-top:8px;">
                    <img id="dashboard-header-preview" src="${safe(config.heroImage || '')}" alt="Header preview" style="width:180px;height:56px;object-fit:cover;border-radius:8px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.03);${config.heroImage ? '' : 'display:none;'}" />
                    <div style="display:flex;flex-direction:column;gap:8px;">
                      <button class="btn btn-secondary btn-small" type="button" data-action="dsDashboardImageUpload('${role}','header')">Upload header</button>
                      <button class="btn btn-ghost btn-small" type="button" id="dashboard-remove-header" data-action="dsDashboardImageRemove('header')" ${config.heroImage ? '' : 'style="display:none;"'}>Remove</button>
                    </div>
                  </div>
                  <input type="hidden" name="hero_image" id="dashboard-header-input" value="${safe(config.heroImage || '')}" />
                  <div class="small-note">Wide banner, e.g. 1600 × 500 px (about 3:1). JPG, PNG or WebP, up to 5 MB. Shown as the full-width header across the top of your profile page.</div>
                </div>
                ${role === 'venue' ? `<div class="dashboard-field full" style="grid-column:1/-1;">
                  <span>Gallery — up to 10 square images</span>
                  <input class="input" type="file" id="venue-gallery-input" accept="image/*" multiple style="margin-top:8px;" />
                  <div class="inline-actions" style="margin-top:10px;">
                    <button class="btn btn-secondary btn-small" type="button" data-action="uploadVenueGalleryImages()">Upload images</button>
                  </div>
                  <div id="venue-gallery-editor" class="dash-gallery" style="margin-top:12px;"></div>
                  <div id="venue-gallery-notice"></div>
                  <div class="small-note">Square, e.g. 800 × 800 px. Shows as a carousel on your venue page. Available on Venue Enhanced and above.</div>
                </div>
                <div class="dashboard-field full" style="grid-column:1/-1;">
                  <span>Menu — up to 6 portrait pages</span>
                  <input class="input" type="file" id="venue-menu-input" accept="image/*,application/pdf" multiple style="margin-top:8px;" />
                  <div class="inline-actions" style="margin-top:10px;">
                    <button class="btn btn-secondary btn-small" type="button" data-action="uploadVenueMenuFiles()">Upload menu pages</button>
                  </div>
                  <div id="venue-menu-editor" class="dash-gallery dash-menu" style="margin-top:12px;"></div>
                  <div id="venue-menu-notice"></div>
                  <div class="small-note">Portrait pages, e.g. 800 × 1100 px — or a PDF, which shows its first page in the carousel and opens the full file when tapped. Up to 6 pages. Available on Venue Enhanced and Venue Enhanced + Events.</div>
                </div>` : ''}
                ${role === 'venue' ? `<div class="dashboard-field"><span>Category</span><input class="input" id="dash-v-category" placeholder="e.g. French Café" /></div>
                <div class="dashboard-field"><span>Cuisine</span><input class="input" id="dash-v-cuisine" placeholder="e.g. French" /></div>
                <div class="dashboard-field"><span>Price band</span><input class="input" id="dash-v-price" placeholder="e.g. $$ or HK$200–400" /></div>
                <div class="dashboard-field"><span>Booking link</span><input class="input" id="dash-v-booking" placeholder="https://…" /></div>
                <div class="dashboard-field full" style="grid-column:1/-1;"><span>Google Maps listing</span><input class="input" id="dash-v-maps" placeholder="https://maps.app.goo.gl/…" /></div>` : ''}
                <button class="btn btn-primary full" type="submit">Save listing settings</button>
              </form>
              <div id="dashboard-notice"></div>
            </div>
            <div class="grid grid-2" style="margin-top:24px;align-items:start;">
              <div class="panel">
                <span class="eyebrow">Membership</span>
                <h2 style="margin:14px 0;">Your plan</h2>
                <div class="dashboard-field">
                  <span>Current plan</span>
                  <div style="margin-top:8px;font-family:var(--serif);font-size:1.3rem;">${planName}</div>
                  <div class="muted" style="font-size:.85rem;margin-top:4px;">${currentPlan.listings ? currentPlan.listings + ' · ' : ''}${currentPlan.tier} directory placement</div>
                  ${state.cancelAtPeriodEnd && state.periodEnd ? `<div class="muted" style="font-size:.82rem;margin-top:6px;">Cancels ${new Date(state.periodEnd).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Hong_Kong' })} — full access until then</div>` : ''}
                  ${state.compInterval ? `<div class="muted" style="font-size:.82rem;margin-top:6px;">Comped · renews ${state.compRenewsAt ? new Date(state.compRenewsAt).toLocaleDateString('en-GB', { timeZone: 'Asia/Hong_Kong', day: 'numeric', month: 'short', year: 'numeric' }) : 'monthly'}</div>` : ''}
                </div>
                <div class="dashboard-field" style="margin-top:20px;">
                  <span>What's included</span>
                  <ul class="plan-features">${ownList}</ul>
                </div>
                <div class="small-note" style="margin-top:16px;">${state.compInterval
                  ? 'This plan is comped by DrinkSearcher. It renews automatically — no payment is taken and there is nothing to cancel.'
                  : (isEnhanced ? 'Events and Website scan are included. Manage billing via Stripe.' : 'Your free plan includes your profile and up to 25 product listings. Upgrade to unlock Events, Website scan, and more.')}</div>
                <div class="inline-actions" style="margin-top:18px;">
                  ${isEnhanced && !state.gifted ? `
                    <button class="btn btn-ghost" type="button" data-action="openBillingPortal()">Manage billing</button>
                    ${state.cancelAtPeriodEnd ? '' : `<button class="btn btn-ghost" type="button" data-action="openBillingPortal('cancel')">Cancel plan</button>`}
                  ` : `<a class="btn ${isEnhanced ? 'btn-ghost' : 'btn-primary'}" href="/pricing">${isEnhanced ? 'Manage plan' : 'Upgrade plan'}</a>`}
                </div>
              </div>
              ${upgradeBlock}
            </div>
          </div>
        </section>

        ${role === 'merchant' ? `
        <section class="section-tight">
          <div class="container">
            <div class="section-head"><div><h2>Add Your Inventory</h2></div></div>
            <div class="grid grid-2" style="margin-top:18px;align-items:start;">
            <div class="panel admin-stack">
              <span class="eyebrow">Google Sheets import</span>
              <h2 style="margin:14px 0;">Load inventory from a supplier sheet.</h2>
              <p class="muted">Paste a published CSV URL from Google Sheets or paste CSV rows directly. This is the fastest path for suppliers who already manage stock in a spreadsheet. Columns: <strong>Name, Type, Varietal, Origin, Price, Availability, ABV, Description, Buy URL, Image</strong> — only Name is required. Descriptions are trimmed to about 50 words automatically.</p>
              <label class="dashboard-field"><span>Upload a CSV file</span><input class="input" type="file" id="sheet-import-file" accept=".csv,text/csv,text/plain" style="margin-top:8px;" /><span class="small-note" style="display:block;margin-top:6px;">Exported from Excel, Numbers or your stock system. Nothing leaves your browser until you press Import inventory.</span></label>
              <label class="dashboard-field"><span>…or paste a Google Sheet URL / CSV rows</span><textarea class="input" rows="6" id="sheet-import-source" placeholder="https://docs.google.com/spreadsheets/d/... or pasted CSV rows"></textarea></label>
              <label class="dashboard-field"><span>Import mode</span><select class="select" id="sheet-import-mode"><option value="append">Append to current inventory</option><option value="replace">Replace current inventory</option></select></label>
              <div class="admin-inline"><button class="btn btn-primary" id="sheet-import-btn" type="button" data-action="importInventory()">Import inventory</button><button class="btn btn-ghost" id="sheet-template-btn" type="button" data-action="fillSampleTemplate()">Insert sample template</button></div>
              <div class="small-note">Recommended columns: Name, Price, Availability. You can extend the mapping later for SKU, size, pack, ABV, and product URL.</div>
              <div id="sheet-import-notice">${takeImportNotice()}</div>
            </div>
            <div class="panel admin-stack">
              <span class="eyebrow">Website scan</span>
              <h2 style="margin:14px 0;">Queue an ecommerce scan for mixed platforms.</h2>
              <p class="muted">For mixed supplier websites, the strongest production setup is connector-first and crawler-second: use platform APIs or feeds where available, then fall back to product structured data and page crawling.</p>
              ${!isEnhanced ? `
              <div class="notice" style="background:rgba(200,170,110,.08);border:1px solid rgba(200,170,110,.25);color:#e8d5a8;padding:14px 16px;border-radius:8px;margin:14px 0;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
                <span>🔒 Website scan is available on Enhanced plans.</span>
                <a class="btn btn-primary btn-small" href="/pricing">Upgrade to scan your site</a>
              </div>` : ''}
              <label class="dashboard-field"><span>Supplier ecommerce URL</span><input class="input" id="scan-site-url" placeholder="https://supplier-site.hk" ${isEnhanced ? '' : 'disabled'} /></label>
              <label class="dashboard-field"><span>Platform type</span><select class="select" id="scan-site-platform" ${isEnhanced ? '' : 'disabled'}><option value="Mixed">Mixed</option><option value="Shopify">Shopify</option><option value="WooCommerce">WooCommerce</option><option value="Custom">Custom</option></select></label>
              <label class="dashboard-field"><span>Founder note</span><textarea class="input" rows="4" id="scan-site-notes" placeholder="Optional notes about collections, categories, or important product pages" ${isEnhanced ? '' : 'disabled'}></textarea></label>
              <div class="admin-inline"><button class="btn btn-secondary" id="scan-site-btn" type="button" ${isEnhanced ? '' : 'disabled'}>Queue scan request</button></div>
              <div class="small-note">Scans your Shopify store now (WooCommerce / sitemap connectors to follow). Imported products go live in your catalogue immediately.</div>
              <div id="scan-site-notice"></div>
              <div id="scan-history"></div>
            </div>
            </div>
          </div>
        </section>
        <section class="section-tight">
          <div class="container">
            <div class="panel">
              <span class="eyebrow">Add a product</span>
              <h2 style="margin:14px 0;">Add one bottle by hand.</h2>
              <p class="muted">For anything that isn't in your spreadsheet yet. New products go into moderation and appear on the site once approved.</p>
              <form id="manual-product-form" class="form-grid">
                <label class="dashboard-field full"><span>Product name</span><input class="input" name="name" maxlength="160" placeholder="e.g. Château La Tour de Mons Margaux 2022" /></label>
                <label class="dashboard-field full"><span>Description</span><textarea class="input" name="description" id="manual-description" rows="4" placeholder="A sentence or two on what makes this bottle worth buying…"></textarea><span class="small-note" id="manual-desc-count">0 / 100 words</span></label>
                <label class="dashboard-field"><span>Category</span><select class="select" name="type"><option value="">Select…</option>${['Red Wine','White Wine','Rosé Wine','Champagne','Sparkling','Fortified Wine','Whisky','Tequila','Mezcal','Sake','Gin','Vodka','Rum','Cognac','Brandy','Liqueurs','Soju','Beer','Cider','Non-Alcoholic'].map(t=>`<option>${t}</option>`).join('')}</select></label>
                <label class="dashboard-field"><span>Country</span><select class="select" name="origin"><option value="">Select…</option>${['Hong Kong','France','Italy','Spain','Portugal','Germany','Austria','Australia','New Zealand','USA','Chile','Argentina','South Africa','Scotland','Ireland','England','Japan','Korea','China','Taiwan','Mexico','Caribbean','Denmark','Other'].map(t=>`<option>${t}</option>`).join('')}</select></label>
                <label class="dashboard-field"><span>Variety</span><select class="select" name="varietal"><option value="">Not applicable</option>${['Cabernet Sauvignon','Merlot','Pinot Noir','Syrah / Shiraz','Cabernet Franc','Petit Verdot','Malbec','Tempranillo','Sangiovese','Nebbiolo','Grenache','Mourvèdre','Zinfandel','Chardonnay','Sauvignon Blanc','Riesling','Pinot Grigio','Chenin Blanc','Sémillon','Viognier','Glera','Albariño','Grüner Veltliner','Other'].map(t=>`<option>${t}</option>`).join('')}</select></label>
                <label class="dashboard-field"><span>Availability</span><select class="select" name="availability"><option>In stock</option><option>Pre-order</option></select></label>
                <label class="dashboard-field"><span>Price (HK$)</span><input class="input" name="price" inputmode="decimal" placeholder="480" /></label>
                <label class="dashboard-field"><span>ABV</span><input class="input" name="abv" placeholder="e.g. 13.5%" /></label>
                <label class="dashboard-field full"><span>Image URL</span><input class="input" name="image" placeholder="https://…" /></label>
                <div class="dashboard-field full"><span>…or upload an image</span><input class="input" type="file" id="manual-image-file" accept="image/*" /><div class="small-note">Square works best. A file here overrides the URL above. Max 10 MB.</div></div>
                <label class="dashboard-field full"><span>Product link</span><input class="input" name="buy_url" placeholder="https://yourstore.com/product" /></label>
                <div class="full inline-actions"><button class="btn btn-primary" type="submit">Add product</button></div>
              </form>
              <div id="manual-product-notice"></div>
            </div>
          </div>
        </section>
        <section class="section-tight">
          <div class="container">
            <div class="section-head"><div><span class="eyebrow">Pricing & availability</span><h2>${role === 'merchant' ? 'Manage stock visibility and current pricing.' : 'Manage offers, ticketing, tables, and availability.'}</h2></div></div>
            ${role === 'merchant' ? catalogueLoadNote : ''}
            ${takeCatalogueNotice()}
            ${(config.unsynced && config.unsynced.length) ? `
            <div class="panel" style="margin-bottom:18px;border-color:rgba(255,193,7,.28);">
              <span class="eyebrow">Not saved yet</span>
              <h3 style="margin:10px 0;">${config.unsynced.length} item(s) exist only in this browser</h3>
              <p class="muted" style="margin-bottom:12px;">These rows never reached the database, so they are not on the site and nobody can approve them. They are the shortfall from an import whose writes were refused — press <strong>Save these to database</strong> to send them into moderation now.</p>
              <div class="muted" style="display:grid;gap:6px;font-size:.85rem;margin-bottom:14px;">${config.unsynced.slice(0, 25).map(x => `<span>• ${safe(x.name || '(no name)')}${x.price ? ` — ${safe(x.price)}` : ''}${x.reason ? ` <span style="color:#ffd27d;">(${safe(String(x.reason).slice(0, 90))})</span>` : ''}</span>`).join('')}${config.unsynced.length > 25 ? `<span class="muted">…and ${config.unsynced.length - 25} more</span>` : ''}</div>
              <div class="inline-actions">
                <button class="btn btn-primary" type="button" data-action="syncLocalItems()">Save these to database</button>
                <button class="btn btn-ghost" type="button" data-action="discardLocalItems()">Discard them</button>
              </div>
              <div id="sync-local-notice"></div>
            </div>` : ''}
            <div class="dashboard-table-wrap">
              <div class="dashboard-table-head"><div>${listingLabels[0]}</div><div>${listingLabels[1]}</div><div>${listingLabels[2]}</div><div>${listingLabels[3]}</div></div>
              <div id="dashboard-items">${config.items.length ? config.items.map((item, index) => `
                <div class="dashboard-row">
                  <input class="input" data-item-name="${index}" value="${safe(item.name)}" />
                  <input class="input" data-item-price="${index}" value="${safe(item.price)}" />
                  <span class="status-badge status-${(item.status || 'pending').toLowerCase()}">${safe(item.status || 'Pending')}</span>
                  <button class="btn btn-ghost btn-small" type="button" title="Delete this listing" style="color:#ff6b9d;padding:3px 6px;font-size:1rem;" data-action="removeDashboardItem(${index})">✕</button>
                </div>`).join('') : `
                <div class="muted" style="padding:22px 20px;">No products listed yet. Import a sheet above or run a website scan to build your catalogue.</div>`}</div>
              <div class="inline-actions" style="padding:20px; border-top:1px solid rgba(255,255,255,.06);">
                <button class="btn btn-primary" type="button" data-action="saveDashboardItems()">Save pricing & availability</button>
                ${role === 'merchant' ? `<span class="muted" style="font-size:.82rem;">${listingsUsed} of ${listingLimit} listings used</span>` : ''}
                ${atListingLimit
                  ? `<button class="btn btn-ghost" type="button" disabled style="opacity:.55;cursor:not-allowed;">🔒 Add another row</button><div class="notice" style="margin-top:12px;background:rgba(255,193,7,.08);border-color:rgba(255,193,7,.18);color:#ffd27d;">You've reached your ${listingLimit}-item limit. <a class="text-gold" href="/pricing">Upgrade</a> to add more items.</div>`
                  : `<button class="btn btn-ghost" type="button" data-action="addDashboardItem()">Add another row</button>`}
              </div>
            </div>
          </div>
        </section>
        ` : ''}

        ${role === 'merchant' ? `
        <section class="section-tight">
          <div class="container" id="analytics-panel"></div>
        </section>` : ''}

        ${isEnhanced ? `
        <section class="section-tight">
          <div class="container">
            <div class="section-head"><div><span class="eyebrow">Events</span><h2>Promote tastings, launches and guest shifts.</h2><p class="lead" style="margin-top:14px;">Events you add are reviewed by our team before they go live on the public events directory.</p></div></div>
            <div class="dashboard-table-wrap">
              <div class="dashboard-table-head dashboard-events-head"><div>Event name</div><div>Date</div><div>Time</div><div>Price</div><div>Venue</div><div>Status</div><div></div></div>
              <div id="dashboard-events-list" data-venue="${config.listingName || user.name || ''}"><div class="muted" style="padding:16px;">Loading your events…</div></div>
              <div class="inline-actions" style="padding:20px; border-top:1px solid rgba(255,255,255,.06);">
                <button class="btn btn-primary" type="button" data-action="addDashboardEventRow()">+ Add event</button>
              </div>
            </div>
            <div id="dashboard-events-notice"></div>
          </div>
        </section>` : `
        <section class="section-tight">
          <div class="container">
            <div class="panel" style="text-align:center;padding:36px;">
              <span class="eyebrow">Events</span>
              <h2 style="margin:14px 0;">Events are an Enhanced feature.</h2>
              <p class="muted">Promote tastings, launches and guest shifts by upgrading from your Starter plan.</p>
              <a class="btn btn-primary" href="/pricing" style="margin-top:18px;">View plans</a>
            </div>
          </div>
        </section>`}

        <section class="section-tight">
          <div class="container">
            <div class="inline-actions" style="justify-content:center; gap:16px;">
              <a class="btn btn-ghost" href="/account">Back to account</a>
              <button class="btn btn-secondary" id="dashboard-signout-btn" type="button" data-action="signOutNow">Sign Out</button>
            </div>
          </div>
        </section>
      </div>`;
    app.innerHTML = html;

    // Analytics panel. Merchant-scoped: reads analytics_daily only (RLS limits
    // rows to this account), never the raw event log.
    const anHost = document.getElementById('analytics-panel');
    if (anHost && window.dsAnalyticsPanel) {
      const anId = role === 'merchant' ? (config.supplierId || null) : (config.venueId || null);
      if (anId) {
        dsAnalyticsPanel.render(anHost, {
          kind: role === 'venue' ? 'venue' : 'supplier',
          entityId: anId,
          tier: state.directoryTier || 'standard',
          products: (config.items || [])
            .filter(i => i.id)
            .map(i => ({ id: i.id, name: i.name, image: i.image || '', price: i.price || '' }))
        });
      } else {
        anHost.innerHTML = '<div class="panel"><span class="eyebrow">Analytics</span>' +
          '<h2 style="margin:14px 0;">Analytics unlock once your listing is linked.</h2>' +
          '<p class="muted">We could not match this account to a directory listing, so there is nothing to attribute yet. Contact us and we will link it.</p></div>';
      }
    }

    // Ecommerce scan: queue a scan, run it, and show this supplier's history
    const scanBtn = $('#scan-site-btn', app);
    const loadScanHistory = async () => {
      const holder = $('#scan-history', app);
      if (!holder) return;
      try {
        const jobs = await fetchScanJobs();
        const mine = jobs.filter(j => (j.supplier_name || '').toLowerCase() === (config.listingName || '').toLowerCase());
        holder.innerHTML = mine.length
          ? `<div class="muted" style="display:grid; gap:8px; margin-top:16px; font-size:.85rem;">${mine.map(j => `<span>${j.site_url} — <strong style="color:var(--gold)">${j.status}</strong>${j.items_imported ? ` · ${j.items_imported} imported` : ''}${j.error ? ` · ${j.error}` : ''}</span>`).join('')}</div>`
          : '';
      } catch { /* scan history is best-effort */ }
    };
    if (scanBtn) scanBtn.addEventListener('click', async () => {
      const url = ($('#scan-site-url', app).value || '').trim();
      const platform = $('#scan-site-platform', app).value;
      const notes = ($('#scan-site-notes', app).value || '').trim();
      const notice = $('#scan-site-notice', app);
      if (!url) {
        notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Enter your shop URL first.</div>';
        return;
      }
      scanBtn.disabled = true;
      scanBtn.textContent = 'Scanning…';
      try {
        const job = await queueScan({ siteUrl: url, platform, notes });
        const result = await invokeScan(job.job_id);
        const n = (result && result.imported) || 0;
        notice.innerHTML = n > 0
          ? `<div class="notice">Scan complete — ${n} product${n === 1 ? '' : 's'} imported and sent for admin review. They'll go live once approved.</div>`
          : '<div class="notice">Scan complete — no new products (everything is already in your catalogue).</div>';
      } catch (err) {
        notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Scan failed: ${err.message || err}</div>`;
      } finally {
        scanBtn.disabled = false;
        scanBtn.textContent = 'Queue scan request';
        loadScanHistory();
      }
    });
    loadScanHistory();

    // Sync item statuses from Supabase
    if (user.email) {
      sb.from('drinks').select('name,status').eq('supplier_name', config.listingName).then(({ data: remoteItems }) => {
        if (remoteItems && remoteItems.length) {
          remoteItems.forEach(ri => {
            const match = config.items.find(i => i.name === ri.name);
            if (match) match.status = ri.status;
          });
          persist();
          // Update badges in DOM
          $$('.status-badge', app).forEach((badge, i) => {
            const item = config.items[i];
            if (item) {
              badge.textContent = item.status || 'Pending';
              badge.className = 'status-badge status-' + (item.status || 'pending').toLowerCase();
            }
          });
        }
      });
    }

    const profileForm = $('#dashboard-profile-form', app);
    const notice = $('#dashboard-notice', app);
    const persist = () => storage.setDashboardState(state);
    profileForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = new FormData(profileForm);
      config.listingName = form.get('listingName');
      config.website = form.get('website');
      config.contactEmail = form.get('contactEmail');
      config.phone = form.get('phone');
      config.district = form.get('district');
      config.instagram = form.get('instagram') || '';
      config.notes = form.get('notes');
      config.image = form.get('image') || '';
      config.heroImage = form.get('hero_image') || '';
      config.deliveryTime = form.get('deliveryTime') || '';
      config.minOrder = form.get('minOrder') || '';
      config.contactName = form.get('contactName') || '';
      persist();
      // Sync to Supabase so the profile survives device changes and feeds the
      // public directory listing (server-side source of truth).
      try {
        await saveBusinessProfile({
          listingType: role,
          businessName: config.listingName,
          phone: config.phone,
          area: config.district,
          website: config.website,
          notes: config.notes,
          instagram: config.instagram,
          image: config.image,
          heroImage: config.heroImage,
          deliveryTime: config.deliveryTime,
          minOrder: config.minOrder,
          contactName: config.contactName
        });
        // The RPC above doesn't carry the venue display fields, so they are written
        // straight to the row under the owner's own RLS policy.
        if (role === 'venue') {
          const val = (id) => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
          const patch = {};
          if (val('dash-v-category')) patch.cuisine = val('dash-v-category');
          if (val('dash-v-cuisine')) patch.cuisine_type = val('dash-v-cuisine');
          if (val('dash-v-price')) patch.price = val('dash-v-price');
          if (val('dash-v-booking')) patch.booking_url = val('dash-v-booking');
          if (val('dash-v-maps')) patch.maps_url = val('dash-v-maps');
          if (Object.keys(patch).length) {
            const cu = await dsAuth.getCurrentUser();
            if (cu && cu.id) {
              const res = await sb.from('venues').update(patch).eq('user_id', cu.id);
              if (res && res.error) throw res.error;
            }
          }
        }
        notice.innerHTML = '<div class="notice">Listing settings saved to your profile.</div>';
      } catch (err) {
        notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Saved locally, but server sync failed: ${err.message || err}</div>`;
      }
    });
    // save items now uses inline onclick: saveDashboardItems()
    $$('.delete-item-btn', app).forEach(btn => btn.addEventListener('click', () => {
      const idx = parseInt(btn.dataset.deleteIndex);
      const activeRole = state.activeRole || 'merchant';
      const c = state[activeRole];
      if (!c) return;
      c.items.splice(idx, 1);
      renderBusinessDashboardPage();
    }));
    // Legacy binding: the pricing table renders "Add another row" with
    // data-action="addDashboardItem()", so #add-item-btn no longer exists in any
    // template. The unguarded call threw a TypeError here, which aborted the rest
    // of this async function — silently disabling everything bound after it: the
    // CSV file picker, the venue menu and gallery uploads, the venue field
    // prefill, and the manual "Add one bottle by hand" form (whose submit fell
    // through to a native GET reload, so the row was never saved and no error was
    // ever shown). Guarded, with the handler kept for a re-added button.
    const addItemBtn = $('#add-item-btn', app);
    if (addItemBtn) addItemBtn.addEventListener('click', () => {
      const activeRole = state.activeRole || 'merchant';
      const c = state[activeRole];
      if (!c) return;
      if (activeRole === 'merchant' && _listingCap.count >= _listingCap.limit) { renderBusinessDashboardPage(); return; }
      c.items.push({ id: `${activeRole}_${Date.now()}`, name: activeRole === 'merchant' ? 'New product' : 'New venue offer', price: 'HK$0', status: 'Approved' });
      renderBusinessDashboardPage();
    });
    if (false && $('#sheet-template-btn', app)) {
      $('#sheet-template-btn', app).addEventListener('click', () => {
        $('#sheet-import-source', app).value = 'Name,Price,Availability\nChardonnay Reserve,188,In stock\nSmall Batch Gin,420,Low stock\nZero-Proof Spritz,98,Pre-order';
      });
      $('#sheet-import-btn', app).addEventListener('click', async () => {
        const source = $('#sheet-import-source', app).value.trim();
        const mode = $('#sheet-import-mode', app).value;
        const holder = $('#sheet-import-notice', app);
        if (!source) {
          holder.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Add a Google Sheet CSV URL or paste CSV rows first.</div>';
          return;
        }
        try {
          const text = await loadImportSourceText(source);
          const imported = importItemsFromCSV(text);
          if (!imported.length) throw new Error('No inventory rows were detected.');
          const userIdNow = (await sb.auth.getUser())?.data?.user?.id || null;
          const normName = s => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
          const { data: existingRows } = userIdNow ? await sb.from('drinks').select('id,name').eq('submitted_by', userIdNow) : { data: [] };
          const existingByName = {};
          (existingRows || []).forEach(r => { existingByName[normName(r.name)] = r.id; });
          const newItems = imported.filter(it => !existingByName[normName(it.name)]);
          const remaining = Math.max(0, _listingCap.limit - _listingCap.count);
          if (newItems.length > remaining) {
            holder.innerHTML = `<div class="notice" style="background:rgba(255,193,7,.08);border-color:rgba(255,193,7,.18);color:#ffd27d;">Your plan allows ${_listingCap.limit} listings (${remaining} left), but this import adds ${newItems.length} new item(s). Re-importing existing products updates them without counting against your limit. <a class="text-gold" href="/pricing">Upgrade</a> to add more items.</div>`;
            return;
          }
          config.items = mode === 'replace' ? imported : [...config.items, ...imported];
          persist();
          
          // Submit to Supabase: update existing items by name, insert only new ones.
          let insertedCount = 0, updatedCount = 0, imgOk = 0, imgFail = 0;
          for (const item of imported) {
            if (item.image && !/res\.cloudinary\.com/.test(item.image)) {
              const uploaded = await dsUploadImage(item.image);
              if (uploaded && uploaded !== item.image) imgOk++;
              else imgFail++;
              item.image = uploaded;
            }
            const existingId = existingByName[normName(item.name)];
            const base = {
              price: item.price,
              availability: item.availability || 'In stock',
              type: item.type || (role === 'venue' ? 'Venue offer' : 'Wine'),
              varietal: item.varietal || '',
              origin: item.origin || '',
              image: item.image || ''
            };
            let error;
            if (existingId) {
              ({ error } = await sb.from('drinks').update(base).eq('id', existingId));
              if (!error) updatedCount++;
            } else {
              ({ error } = await sb.from('drinks').insert({
                name: item.name,
                ...base,
                status: 'pending',
                submitted_by: userIdNow,
                supplier_name: config.listingName || user.name || ''
              }));
              if (!error) insertedCount++;
            }
          }
          
          const withImg = imported.filter(it => it.image).length;
          const imgNote = !withImg ? ' · no image URLs detected (check the Image column header & cells)'
            : (imgFail ? ` · ${imgFail}/${withImg} image upload(s) failed` : ` · ${imgOk}/${withImg} image(s) uploaded to Cloudinary`);
          holder.innerHTML = `<div class="notice">Imported <strong>${imported.length}</strong> rows — <strong>${updatedCount}</strong> updated, <strong>${insertedCount}</strong> new${imgNote}.</div>`;
          sessionStorage.setItem('ds_import_notice', holder.innerHTML);
          setTimeout(() => renderBusinessDashboardPage(), 300);
        } catch (error) {
          holder.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${error.message || 'Import failed. Try using pasted CSV rows or a public CSV URL.'}</div>`;
        }
      });
    }
    $$('[data-role-switch]', app).forEach(btn => btn.addEventListener('click', () => {
      state.activeRole = btn.dataset.roleSwitch;
      persist();
      renderBusinessDashboardPage();
    }));
  return html;
  };
  renderRole(state.activeRole || 'merchant');
  renderDashboardEvents();
  // Venue gallery: thumbnails + file picker. Gate on the elements existing rather
  // than on state.activeRole — the form can be rendered from ?role=venue while
  // activeRole is still 'merchant', which silently skipped this whole block and
  // left the file picker with no handler.
  if (document.getElementById('sheet-import-file')) {
    // A file the supplier picks on disk needs no network at all — read it into
    // the same textarea the URL path uses, so Import inventory has one input.
    const fi = document.getElementById('sheet-import-file');
    fi.addEventListener('change', async () => {
      const file = fi.files && fi.files[0];
      if (!file) return;
      const holder = document.getElementById('sheet-import-notice');
      try {
        const text = await file.text();
        const ta = document.getElementById('sheet-import-source');
        if (ta) ta.value = text;
        const rows = Math.max(0, text.split(/\r?\n/).filter(l => l.trim()).length - 1);
        if (holder) holder.innerHTML = '<div class="notice">Loaded <strong>' + safe(file.name) + '</strong> — ' + rows + ' row' + (rows === 1 ? '' : 's') + ' detected. Press Import inventory to save.</div>';
      } catch (e) {
        if (holder) holder.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not read that file: ' + safe((e && e.message) || '') + '</div>';
      }
    });
  }
  if (document.getElementById('venue-menu-input')) {
    try {
      renderVenueMenuEditor();
      const mi = document.getElementById('venue-menu-input');
      if (mi) mi.addEventListener('change', () => uploadVenueMenuFiles());
    } catch (e) { console.error('Menu editor failed', e); }
  }
  if (document.getElementById('venue-gallery-input')) {
    try {
      renderVenueGalleryEditor();
      const gi = document.getElementById('venue-gallery-input');
      if (gi) gi.addEventListener('change', () => addVenueGalleryImages(gi.files, gi));
      // The venue display fields live on the venues row, not in the local
      // dashboard state, so they have to be pulled in after render.
      (async () => {
        try {
          const u = await dsAuth.getCurrentUser();
          if (!u || !u.id) return;
          const res = await sb.from('venues').select('cuisine,cuisine_type,price,booking_url,maps_url').eq('user_id', u.id).maybeSingle();
          const d = res && res.data;
          if (!d) return;
          const set = (id, v) => { const el = document.getElementById(id); if (el && v) el.value = v; };
          set('dash-v-category', d.cuisine);
          set('dash-v-cuisine', d.cuisine_type);
          set('dash-v-price', d.price);
          set('dash-v-booking', d.booking_url);
          set('dash-v-maps', d.maps_url);
        } catch (e) { /* prefill is best-effort */ }
      })();
    } catch (e) { /* the gallery editor is optional */ }
  }
  // Manual product entry: one bottle at a time. Inserts straight into the
  // moderation queue (status 'pending', submitted_by = owner), so it behaves
  // exactly like a sheet import row — it appears on the site once approved.
  (function initManualProductForm(){
    const form = document.getElementById('manual-product-form');
    if (!form) return;
    const notice = document.getElementById('manual-product-notice');
    const say = (html) => { if (notice) notice.innerHTML = html; };
    // `config` only exists inside renderRole(); this initialiser is declared
    // outside it, so both references below threw "config is not defined" on
    // submit (the second only once the listing count was unknown).
    const cfgOf = () => state[state.activeRole || 'merchant'] || {};
    let added = 0; // this session, against the plan cap
    // Description is capped at 50 words. Count on input so the supplier sees it
    // before submitting; the cap is enforced again on submit.
    const descEl = document.getElementById('manual-description');
    const descCount = document.getElementById('manual-desc-count');
    const countWords = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;
    if (descEl) descEl.addEventListener('input', () => {
      const n = countWords(descEl.value);
      if (descCount) {
        descCount.textContent = n + ' / 50 words' + (n > 50 ? ' — will be trimmed' : '');
        descCount.style.color = n > 50 ? '#ffd0e2' : '';
      }
    });
    const fileEl = document.getElementById('manual-image-file');
    const submitBtn = form.querySelector('button[type="submit"]');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const val = (k) => String(fd.get(k) || '').trim();
      const name = val('name');
      if (!name) { say('<div class="notice">Give the product a name first.</div>'); return; }
      const rawDesc = String(fd.get('description') || '').trim();
      const descWasWords = countWords(rawDesc);
      // House standard: the same normaliser the CSV import and scan-catalog use
      // (strips HTML/award lines, ends on a sentence, caps at 50 words) so a
      // hand-added bottle reads the same as an imported one.
      const description = dsNormalizeDescription(rawDesc, 50);
      const descTrimmed = descWasWords > 50;
      // Same plan cap the sheet import enforces — otherwise this form is a way
      // around a paid listing limit.
      const limit = (state.listingLimit != null) ? state.listingLimit : dsFreeListingLimit();
      const used = (state.listingCount != null) ? state.listingCount : (cfgOf().items || []).length;
      if (used + added >= limit) {
        say('<div class="notice" style="background:rgba(255,193,7,.08);border-color:rgba(255,193,7,.18);color:#ffd27d;">Your plan allows ' + limit + ' listings. <a class="text-gold" href="/pricing">Upgrade</a> to add more items.</div>');
        return;
      }
      const original = submitBtn ? submitBtn.textContent : '';
      if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Adding…'; }
      say('<div class="notice">Adding product…</div>');
      try {
        let image = val('image');
        const file = fileEl && fileEl.files && fileEl.files[0];
        if (file) {
          if (!/^image\//.test(file.type)) throw new Error('That file is not an image.');
          if (file.size > 10 * 1024 * 1024) throw new Error('Image is over 10 MB.');
          const dataUri = await new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(r.result);
            r.onerror = reject;
            r.readAsDataURL(file);
          });
          const session = await sb.auth.getSession();
          const token = session && session.data && session.data.session ? session.data.session.access_token : '';
          if (!token) throw new Error('Please sign in again.');
          const resp = await fetch(SUPABASE_URL + '/functions/v1/upload-image', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + token },
            body: JSON.stringify({ slot: 'products', file: dataUri })
          });
          const out = await resp.json().catch(() => ({}));
          if (!resp.ok || !out.url) throw new Error(out.error || 'Image upload failed.');
          image = out.url;
        }
        const user = await dsAuth.getCurrentUser();
        if (!user || !user.id) throw new Error('Please sign in again.');
        const row = {
          name,
          description,
          type: val('type'),
          origin: val('origin'),
          varietal: val('varietal'),
          price: val('price'),
          abv: val('abv'),
          availability: val('availability') || 'In stock',
          buy_url: val('buy_url'),
          image,
          status: 'pending',
          submitted_by: user.id,
          supplier_name: cfgOf().listingName || user.name || user.business_name || ''
        };
        const res = await sb.from('drinks').insert(row);
        if (res && res.error) throw res.error;
        added++;
        form.reset();
        if (descCount) { descCount.textContent = '0 / 50 words'; descCount.style.color = ''; }
        say('<div class="notice">Added <strong>' + safe(name) + '</strong> — it goes live once approved.' + (descTrimmed ? ' <span class="muted">Description trimmed to 50 words.</span>' : '') + '</div>');
      } catch (err) {
        say('<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not add product: ' + safe((err && err.message) || 'unknown error') + '</div>');
      } finally {
        if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = original || 'Add product'; }
      }
    });
  })();
  document.documentElement.dataset.appRendered = 'true';
}

function eventRowHTML(e) {
  const id = e.id || 'new';
  const date = e.date ? String(e.date).slice(0, 10) : '';
  return `<div class="dashboard-row dashboard-events-row" data-event-id="${id}">
    <input class="input" data-event-name value="${String(e.name || '').replace(/"/g, '&quot;')}" placeholder="Event name" />
    <input class="input" type="date" data-event-date value="${date}" />
    <input class="input" data-event-time value="${String(e.time || '').replace(/"/g, '&quot;')}" placeholder="7:30 PM" />
    <input class="input" data-event-price value="${String(e.price || '').replace(/"/g, '&quot;')}" placeholder="HK$380 or Free" />
    <input class="input" data-event-venue value="${String(e.venue || '').replace(/"/g, '&quot;')}" placeholder="Venue" />
    <span class="status-badge status-${(e.status || 'pending').toLowerCase()}">${e.status || 'Pending'}</span>
    <div class="inline-actions" style="gap:6px;">
      <button class="btn btn-primary btn-small" type="button" data-action="saveDashboardEventRow('${id}')">Save</button>
      <button class="btn btn-ghost btn-small" type="button" title="Remove" style="color:#ff6b9d;" data-action="removeDashboardEventRow('${id}')">✕</button>
    </div>
  </div>`;
}

async function renderDashboardEvents() {
  const list = document.getElementById('dashboard-events-list');
  if (!list) return;
  let events = [];
  try { events = await fetchMyEvents(); } catch (e) { events = []; }
  if (!events.length) {
    list.innerHTML = '<div class="muted" style="padding:16px;">No events yet. Add your first tasting, launch, or guest shift.</div>';
    return;
  }
  list.innerHTML = events.map(eventRowHTML).join('');
}

function addDashboardEventRow() {
  const list = document.getElementById('dashboard-events-list');
  if (!list) return;
  // Remove any unsaved blank row first
  const blank = list.querySelector('[data-event-id="new"]');
  if (blank) return;
  const defaultVenue = list.dataset.venue || '';
  list.insertAdjacentHTML('beforeend', eventRowHTML({ id: 'new', name: '', date: '', time: '', price: '', venue: defaultVenue, status: 'pending' }));
}

async function saveDashboardEventRow(id) {
  const row = document.querySelector(`[data-event-id="${id}"]`);
  const notice = document.getElementById('dashboard-events-notice');
  if (!row) return;
  const name = (row.querySelector('[data-event-name]')?.value || '').trim();
  const date = (row.querySelector('[data-event-date]')?.value || '').trim();
  const time = (row.querySelector('[data-event-time]')?.value || '').trim();
  const price = (row.querySelector('[data-event-price]')?.value || '').trim();
  const venue = (row.querySelector('[data-event-venue]')?.value || '').trim();
  if (!name) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Event name is required.</div>';
    return;
  }
  if (!date) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Event date is required.</div>';
    return;
  }
  try {
    if (id === 'new') {
      await submitEvent({ name, date, time, price, venue });
    } else {
      await updateEvent(id, { name, date, time, price, venue });
    }
    if (notice) notice.innerHTML = '<div class="notice">Event saved — pending review by our team.</div>';
    await renderDashboardEvents();
  } catch (e) {
    if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${e.message || 'Could not save event.'}</div>`;
  }
}

async function removeDashboardEventRow(id) {
  if (id === 'new') { await renderDashboardEvents(); return; }
  try { await deleteEvent(id); } catch (e) { console.warn('deleteEvent failed:', e); }
  await renderDashboardEvents();
}

function adminPlanCatalog() {
  return {
    merchant: {
      'merchant-starter': { name: 'Merchant Starter', dbPlan: 'merchant_starter', monthly: 'HK$0', annual: 'HK$0', listings: 25, directoryTier: 'standard', founding: false },
      'merchant-enhanced': { name: 'Merchant Enhanced', dbPlan: 'merchant_enhanced', monthly: 'HK$380', annual: 'HK$3,800', listings: 100, directoryTier: 'enhanced', founding: true },
      'merchant-premium': { name: 'Merchant Premium', dbPlan: 'merchant_premium', monthly: 'HK$2,480', annual: 'HK$24,720', listings: null, directoryTier: 'premium', founding: false }
    },
    venue: {
      'venue-starter': { name: 'Venue Starter', dbPlan: 'venue_starter', monthly: 'HK$0', annual: 'HK$0', listings: 0, directoryTier: 'standard', founding: false },
      'venue-enhanced': { name: 'Venue Enhanced', dbPlan: 'venue_enhanced', monthly: 'HK$300', annual: 'HK$3,000', listings: 0, directoryTier: 'enhanced', founding: true },
      'venue-enhanced-events': { name: 'Venue Enhanced + Events', dbPlan: 'venue_enhanced_events', monthly: 'HK$480', annual: 'HK$4,800', listings: 0, directoryTier: 'featured', founding: true }
    }
  };
}

function adminPlanMeta(planValue, listingType = 'merchant') {
  const catalog = adminPlanCatalog();
  const type = listingType === 'venue' ? 'venue' : 'merchant';
  const group = catalog[type];
  const slugMatch = Object.entries(group).find(([slug]) => slug === planValue);
  if (slugMatch) return { slug: slugMatch[0], ...slugMatch[1] };
  const nameMatch = Object.entries(group).find(([, meta]) => meta.name === planValue);
  if (nameMatch) return { slug: nameMatch[0], ...nameMatch[1] };
  const fallback = Object.entries(group)[0];
  return { slug: fallback[0], ...fallback[1] };
}

function adminMoneyLabel(planValue, listingType, billing) {
  const meta = adminPlanMeta(planValue, listingType);
  return billing === 'Annual' ? `${meta.annual} / year` : `${meta.monthly} / month`;
}

function adminStatusChip(status) {
  const tone = String(status || '').toLowerCase().replace(/[^a-z]+/g, '-');
  return `<span class="status-chip ${tone}">${status}</span>`;
}

function parseCSVRows(text) {
  const rows = [];
  let row = [];
  let value = '';
  let inQuotes = false;
  const source = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    const next = source[i + 1];
    if (char === '"') {
      if (inQuotes && next === '"') {
        value += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      row.push(value.trim());
      value = '';
    } else if ((char === '\n' || char === '\r') && !inQuotes) {
      if (char === '\r' && next === '\n') i += 1;
      row.push(value.trim());
      if (row.some(cell => cell !== '')) rows.push(row);
      row = [];
      value = '';
    } else {
      value += char;
    }
  }
  if (value.length || row.length) {
    row.push(value.trim());
    if (row.some(cell => cell !== '')) rows.push(row);
  }
  return rows;
}

function inventoryColumnIndex(headers, aliases) {
  return headers.findIndex(header => aliases.includes(header));
}

function normalizeImportPrice(value) {
  const text = String(value || '').trim();
  if (!text) return 'HK$0';
  return /^hk\$/i.test(text) ? text : (/^\d/.test(text) ? `HK$${text}` : text);
}

function normalizeImportAvailability(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return 'In stock';
  if (text.includes('pre')) return 'Pre-order';
  if (text.includes('low')) return 'Low stock';
  if (text.includes('sold') || text.includes('out')) return 'Sold out';
  return 'In stock';
}

// ---------------------------------------------------------------
// Description house standard (40-50 words, always ending on a sentence)
//
// Supplier copy arrives as raw HTML, award lines, ALL-CAPS headings and
// trailing metadata blocks. Everything that lands in drinks.description goes
// through here so a CSV row and a scanned row read the same.
//
// NOTE: this is mirrored in supabase/functions/scan-catalog/index.ts (the edge
// function is Deno and cannot import from assets/). Keep the two in sync.
// ---------------------------------------------------------------
const DS_DESC_MAX_WORDS = 48;

function dsStripHtml(input) {
  return String(input == null ? '' : input)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;|&ldquo;|&rdquo;/gi, '"')
    .replace(/&#39;|&rsquo;|&lsquo;|&apos;/gi, "'")
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Split into sentences, also breaking after a trailing year so an award line
// ("... Awards 2024 The wine is ...") separates from the copy that follows.
function dsSentences(text) {
  const parts = [];
  let buf = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    buf += ch;
    const atStop = (ch === '.' || ch === '!' || ch === '?') && /\s/.test(text[i + 1] || '');
    const atYear = /(?:19|20)\d{2}$/.test(buf) && /\s/.test(text[i + 1] || '') && /[A-Z]/.test(text[i + 2] || '');
    if (atStop || atYear) { const s = buf.trim(); if (s) parts.push(s); buf = ''; }
  }
  const tail = buf.trim();
  if (tail) parts.push(tail);
  return parts;
}

const DS_AWARD_RE = /^(\d{2,3}\s*(?:points|pts)|best\b|gold\b|silver\b|bronze\b|double gold|trophy\b|highly recommended|international\b|decanter\b|wine spectator\b|vinous\b|[a-z&' ]*award[a-z' ]*)/i;
const DS_LABEL_RE = /^(about the|the winemaker|winemaker|tasting note|vintage note|technical|food pairing|serving|winery|region|hint|note)\b/i;
const DS_META_RE = /^(abv|alcohol|country of origin|origin|grape varieties|tasting notes|region)\b/i;

function dsIsNoiseSentence(s) {
  const words = s.split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 18) return false;
  return DS_AWARD_RE.test(s) || DS_LABEL_RE.test(s) || s === s.toUpperCase();
}

// Cut to maxWords without ever ending mid-phrase.
function dsTrimWords(text, maxWords) {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return text.trim();
  const clipped = words.slice(0, maxWords).join(' ');
  const ends = [];
  const re = /[.!?](?=\s|$)/g;
  let m;
  while ((m = re.exec(clipped)) !== null) ends.push(m.index);
  const last = ends.length ? ends[ends.length - 1] : -1;
  if (last + 1 > clipped.length * 0.5) return clipped.slice(0, last + 1).trim();
  return clipped.replace(/\s+\S*$/, '').replace(/[,;:]+$/, '') + '\u2026';
}

function dsNormalizeDescription(raw, maxWords) {
  let text = dsStripHtml(raw);
  if (!text) return '';
  let sents = dsSentences(text);
  // Leading award lines, ALL-CAPS headings and labels are not copy.
  while (sents.length > 1 && dsIsNoiseSentence(sents[0])) sents.shift();
  // An opening quoted review is the critic's words, not the supplier's.
  if (sents.length > 1 && /["\u201c\u201d]/.test(sents[0]) && sents.slice(1).join(' ').split(/\s+/).length >= 8) sents.shift();
  // Trailing metadata that starts its own sentence ("ABV 13%", "Country of Origin: ...").
  while (sents.length > 1 && DS_META_RE.test(sents[sents.length - 1])) sents.pop();
  text = sents.join(' ').replace(/\*?ALL wines personally hand-picked[\s\S]*$/i, '').trim();
  // A leading ALL-CAPS run can be glued to the next word: "ABOUT THE WINEMAKERThis is...".
  text = text.replace(/^(?:[A-Z][A-Z0-9&'\-]{1,30}\s*)+(?=[A-Z][a-z])/, '').trim();
  text = text.replace(/^["\u201c\u201d'].*?["\u201c\u201d']\s*/, '').trim();
  if (!text) return '';
  return dsTrimWords(text, maxWords || DS_DESC_MAX_WORDS).slice(0, 1200);
}

// "14" / "14 %" / "14.0%" / "alc 13,5" all land on the same shape.
function normalizeImportAbv(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return '';
  const m = text.match(/(\d{1,2}(?:[.,]\d)?)/);
  return m ? m[1].replace(',', '.') + '%' : text.slice(0, 12);
}

function normalizeImportBuyUrl(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return '';
  return /^https?:\/\//i.test(text) ? text : 'https://' + text.replace(/^\/+/, '');
}

function importItemsFromCSV(text) {
  const rows = parseCSVRows(text);
  if (rows.length < 2) return [];
  const headers = rows[0].map(cell => String(cell || '').trim().toLowerCase());
  const nameIndex = inventoryColumnIndex(headers, ['name', 'title', 'product', 'product name', 'item']);
  const priceIndex = inventoryColumnIndex(headers, ['price', 'unit price', 'sale price']);
  const availabilityIndex = inventoryColumnIndex(headers, ['availability', 'stock status', 'stock', 'inventory', 'status']);
  const typeIndex = inventoryColumnIndex(headers, ['type', 'category', 'style', 'wine type']);
  const varietalIndex = inventoryColumnIndex(headers, ['varietal', 'grape', 'grapes', 'grape variety']);
  const originIndex = inventoryColumnIndex(headers, ['origin', 'region', 'country', 'appellation']);
  // Copy + product facts. These are what make a listing worth reading, so the
  // fast path has to be able to carry them.
  const descriptionIndex = inventoryColumnIndex(headers, ['description', 'desc', 'product description', 'notes', 'tasting notes', 'tasting note', 'about', 'copy']);
  const abvIndex = inventoryColumnIndex(headers, ['abv', 'alcohol', 'alc', 'alcohol %', 'alcohol by volume', 'alc/vol', 'alcohol by vol']);
  const buyUrlIndex = inventoryColumnIndex(headers, ['buy url', 'buy_url', 'buy link', 'product url', 'product link', 'shop url', 'url', 'link', 'website']);
  let imageIndex = inventoryColumnIndex(headers, ['image', 'image url', 'photo', 'img', 'image_url']);
  if (imageIndex === -1) imageIndex = headers.findIndex(h => /image|photo|img|picture|thumbnail/.test(h));
  const items = rows.slice(1).map((row, index) => {
    const name = row[nameIndex] || row[0];
    if (!name) return null;
    return {
      id: `import_${Date.now()}_${index}`,
      name: name.trim(),
      price: normalizeImportPrice(row[priceIndex]),
      availability: normalizeImportAvailability(row[availabilityIndex]),
      type: (row[typeIndex] || '').trim(),
      varietal: (row[varietalIndex] || '').trim(),
      origin: (row[originIndex] || '').trim(),
      description: dsNormalizeDescription(row[descriptionIndex]),
      abv: normalizeImportAbv(row[abvIndex]),
      buy_url: normalizeImportBuyUrl(row[buyUrlIndex]),
      image: (row[imageIndex] || '').trim(),
      status: 'Pending'
    };
  }).filter(Boolean);
  return items;
}

async function loadImportSourceText(source) {
  const text = String(source || '').trim();
  if (!text) return '';
  if (!/^https?:\/\//i.test(text)) return text;
  const response = await fetch(text);
  if (!response.ok) throw new Error('Could not fetch the source URL.');
  return response.text();
}

async function loadPendingItems() {
  const holder = $('#admin-pending-items');
  if (!holder) return;
  try {
    const { data: items, error } = await sb.from('drinks').select('*').eq('status', 'pending').order('created_at', { ascending: false });
    if (error) throw error;
    if (!items || !items.length) {
      holder.innerHTML = '<div class="notice">No pending items to review.</div>';
      return;
    }
    holder.innerHTML = items.map((item, index) => `
      <div class="admin-table-row admin-pending-row" id="pending-row-${index}">
        <div><strong>${safe(item.name)}</strong>${(item.type || item.varietal) ? `<div class="muted" style="font-size:.78rem;">${[item.type, item.varietal].filter(Boolean).map(safe).join(' · ')}</div>` : ''}</div>
        <div>${safe(item.supplier_name || 'Unknown')}</div>
        <div><input class="input" id="pending-img-${index}" placeholder="Image URL" value="${safe(item.image || '')}" style="width:100%;font-size:.78rem;" /></div>
        <div>${safe(item.price || 'N/A')}</div>
        <div><span class="status-badge status-pending">Pending</span></div>
        <div><button class="btn btn-primary btn-small" type="button" data-moderate="approved" data-moderate-id="${safe(item.id)}" data-moderate-index="${index}">Approve</button> <button class="btn btn-ghost btn-small" type="button" data-moderate="rejected" data-moderate-id="${safe(item.id)}" data-moderate-index="${index}">Reject</button></div>
      </div>`).join('');
    // Bind moderation buttons (replaces inline onclick with DB-derived args).
    $$('[data-moderate]', holder).forEach(btn => btn.addEventListener('click', () => {
      moderateItem(btn.dataset.moderateId, btn.dataset.moderate, Number(btn.dataset.moderateIndex));
    }));
  } catch (e) {
    holder.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not load pending items: ${e.message}</div>`;
  }
}

async function moderateItem(id, status, index) {
  const notice = $('#admin-pending-notice');
  try {
    // Get the image URL from the input if provided
    let imageUrl = null;
    const imgInput = document.getElementById(`pending-img-${index}`);
    if (imgInput && imgInput.value.trim()) imageUrl = imgInput.value.trim();

    const updates = { status };
    if (imageUrl) updates.image = imageUrl;
    // Check for existing approved product with same name before approving
    if (status === 'approved') {
      const { data: existing } = await sb.from('drinks').select('id,name,supplier_name').eq('status','approved').eq('name', (updates.name||'')).limit(1);
      if (existing && existing.length > 0) {
        if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Warning: "' + existing[0].name + '" already exists (supplier: ' + existing[0].supplier_name + '). Approve anyway or reject.</div>';
        return;
      }
    }
    const { error } = await sb.from('drinks').update(updates).eq('id', id);
    if (error) throw error;

    sendDrinkStatusEmail(id, status);

    // If approving with a new image, propagate to all rows with the same drink name
    if (status === 'approved' && imageUrl) {
      const { data: row } = await sb.from('drinks').select('name').eq('id', id).single();
      if (row) {
        await sb.from('drinks').update({ image: imageUrl }).eq('name', row.name).neq('id', id);
      }
    }

    const row = $(`#pending-row-${index}`);
    if (row) row.style.opacity = '0.3';
    if (notice) notice.innerHTML = `<div class="notice">Item ${status === 'approved' ? 'approved ✓' : 'rejected'}.${imageUrl ? ' Image updated.' : ''}</div>`;
    setTimeout(() => loadPendingItems(), 500);
  } catch (e) {
    if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Failed: ${e.message}</div>`;
  }
}

const PM_DRINK_TYPES = ['Red Wine','White Wine','Rosé Wine','Champagne','Sparkling','Fortified Wine','Whisky','Tequila','Mezcal','Sake','Spirit','Gin','Vodka','Rum','Cognac','Beer','No & low'];

async function loadProductManager(keepScroll) {
  const holder = $('#admin-product-manager');
  if (!holder) return;
  const y = keepScroll ? window.scrollY : null;
  const filter = queryParam('pm') || 'all';
  try {
    const { data: items, error } = await sb.from('drinks').select('*').order('name');
    if (error) throw error;
    const all = items || [];
    const counts = { all: all.length, approved: 0, pending: 0, rejected: 0, noimage: 0 };
    all.forEach(r => {
      counts[r.status] = (counts[r.status] || 0) + 1;
      if (!r.image) counts.noimage++;
    });
    const missing = all.filter(r => !r.image && r.buy_url);
    const filtered = filter === 'all' ? all
      : filter === 'noimage' ? all.filter(r => !r.image)
      : all.filter(r => r.status === filter);

    holder.innerHTML = `
      <div class="admin-toolbar" style="margin-bottom:14px;flex-wrap:wrap;">
        ${[['all','All'],['approved','Approved'],['pending','Pending'],['rejected','Rejected'],['noimage','No image']].map(([k, label]) =>
          `<button class="toggle-pill ${filter===k?'active':''}" type="button" data-action="setPmFilter('${k}')">${label} (${counts[k] || 0})</button>`).join('')}
        ${missing.length ? `<button class="btn btn-primary btn-small" style="margin-left:auto;" data-action="fetchMissingImages()">Fetch images (${missing.length})</button>` : ''}
      </div>
      ${filter === 'noimage' ? `<p class="muted" style="margin:-4px 0 16px;font-size:.85rem;">Paste an image URL and press Save, or press Upload to send a file to Cloudinary. Each save drops the row from this list, so you can work straight down it. <strong>${counts.noimage}</strong> product(s) have no image.</p>` : ''}
      ${!filtered.length ? '<div class="notice">No products match this filter.</div>' : filter === 'noimage' ? `
      <div class="admin-table">
        <div class="admin-table-head" style="grid-template-columns:56px 2fr 1fr 1.6fr 170px;"><div></div><div>Product</div><div>Supplier</div><div>Image URL</div><div></div></div>
        ${filtered.map(item => `
          <div class="admin-table-row" style="grid-template-columns:56px 2fr 1fr 1.6fr 170px;align-items:center;">
            <div>${item.image ? `<img src="${safe(dsImage(item.image))}" alt="" style="width:44px;height:44px;object-fit:cover;border-radius:6px;" />` : '<div style="width:44px;height:44px;border:1px dashed var(--border-strong);border-radius:6px;"></div>'}</div>
            <div><strong>${safe(item.name)}</strong>
              <div class="muted" style="font-size:.75rem;">
                <a href="https://www.google.com/search?tbm=isch&q=${encodeURIComponent((item.name || '') + ' ' + (item.supplier_name || ''))}" target="_blank" rel="noopener">find image</a>${(item.type || item.varietal) ? ' · ' + [item.type, item.varietal].filter(Boolean).map(safe).join(' · ') : ''}
              </div>
            </div>
            <div class="muted" style="font-size:.82rem;">${safe(item.supplier_name || '—')}</div>
            <div><input class="input" data-pm-imginput="${safe(item.id)}" placeholder="https://…" style="width:100%;font-size:.78rem;" /></div>
            <div style="display:flex;gap:6px;">
              <button class="btn btn-secondary btn-small" type="button" data-pm-upload="${safe(item.id)}">Upload</button>
              <button class="btn btn-primary btn-small" type="button" data-pm-saveimg="${safe(item.id)}">Save</button>
            </div>
          </div>`).join('')}
      </div>` : `
      <div class="admin-table">
        <div class="admin-table-head" style="grid-template-columns:2fr 1fr 110px 90px 96px;"><div>Product</div><div>Supplier</div><div>Price</div><div>Status</div><div></div></div>
        ${filtered.map(item => `
          <div class="admin-table-row" style="grid-template-columns:2fr 1fr 110px 90px 96px;">
            <div><strong>${safe(item.name)}</strong>${(!item.image) ? ' <span class="status-badge status-pending" style="font-size:.66rem;">no image</span>' : ''}${(item.type || item.varietal) ? `<div class="muted" style="font-size:.78rem;">${[item.type, item.varietal].filter(Boolean).map(safe).join(' · ')}</div>` : ''}</div>
            <div>${safe(item.supplier_name || '—')}</div>
            <div>${safe(item.price || '—')}</div>
            <div><span class="status-badge status-${(item.status||'pending').toLowerCase()}">${item.status||'Pending'}</span></div>
            <div>
              <select class="select" data-pm-id="${safe(item.id)}" style="font-size:.72rem;padding:5px 6px;width:100%;">
                <option value="">⋯</option>
                <option value="approve">Approve</option>
                <option value="reject">Reject</option>
                <option value="edit">Edit details</option>
                ${(!item.image && item.buy_url) ? '<option value="fetchimage">Fetch image</option>' : ''}
                <option value="delete">Delete</option>
              </select>
            </div>
          </div>`).join('')}
      </div>`}
    `;
    // The row dropdown used an inline onchange, which the CSP (script-src 'self')
    // blocks outright, so every action in the product manager was dead. Bind it
    // from script instead, and drive the image workbench from data attributes.
    holder.onchange = (ev) => {
      const sel = ev.target.closest('select[data-pm-id]');
      if (!sel) return;
      const action = sel.value;
      sel.value = '';
      if (action) productManagerAction(sel.dataset.pmId, action);
    };
    holder.onclick = (ev) => {
      const saveBtn = ev.target.closest('[data-pm-saveimg]');
      if (saveBtn) {
        ev.preventDefault();
        const id = saveBtn.dataset.pmSaveimg;
        const input = holder.querySelector(`[data-pm-imginput="${id}"]`);
        saveProductImage(id, input ? input.value.trim() : '');
        return;
      }
      const upBtn = ev.target.closest('[data-pm-upload]');
      if (upBtn) {
        ev.preventDefault();
        pickProductImageFile(upBtn.dataset.pmUpload, upBtn);
      }
    };
  } catch (e) {
    holder.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not load products: ${safe(e.message)}</div>`;
  }
  if (y != null) window.scrollTo(0, y);
}

// Filters used to be data-action="location.search='?pm=noimage'" — not a function
// name, so the allowlist rejected it and no tab did anything.
function setPmFilter(filter) {
  const url = new URL(window.location.href);
  const f = String(filter || 'all');
  if (f === 'all') url.searchParams.delete('pm'); else url.searchParams.set('pm', f);
  window.history.replaceState({}, '', url.pathname + url.search + url.hash);
  loadProductManager();
}

async function saveProductImage(id, url) {
  const notice = $('#admin-pm-notice');
  const clean = String(url || '').trim();
  if (!clean) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,193,7,.08);border-color:rgba(255,193,7,.18);color:#ffd27d;">Paste an image URL or press Upload first.</div>';
    return;
  }
  if (!/^https?:\/\//i.test(clean)) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,193,7,.08);border-color:rgba(255,193,7,.18);color:#ffd27d;">That is not a URL — it needs to start with https://</div>';
    return;
  }
  if (notice) notice.innerHTML = '<div class="notice">Saving image…</div>';
  const { error } = await sb.from('drinks').update({ image: clean }).eq('id', id);
  if (error) {
    if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Failed: ${safe(error.message)}</div>`;
    return;
  }
  if (notice) notice.innerHTML = '<div class="notice">Image saved.</div>';
  loadProductManager(true);
}

// Upload through the same signed Edge Function the rest of the admin uses. A
// pasted third-party URL renders only because dsImage() proxies it through
// Cloudinary's fetch API, so an uploaded Cloudinary file is the reliable path.
async function dsAdminUploadImage(file) {
  const dataUri = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  const session = await sb.auth.getSession();
  const token = (session && session.data && session.data.session && session.data.session.access_token) || '';
  if (!token) throw new Error('Please sign in again.');
  const res = await fetch(`${SUPABASE_URL}/functions/v1/upload-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + token },
    body: JSON.stringify({ slot: 'drinks', file: dataUri })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body && body.error) || 'Upload failed');
  return body.url;
}

function pickProductImageFile(id, btn) {
  const notice = $('#admin-pm-notice');
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
  fileInput.style.display = 'none';
  fileInput.onchange = async () => {
    const file = fileInput.files && fileInput.files[0];
    if (fileInput.parentNode) fileInput.parentNode.removeChild(fileInput);
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Image too large (max 10MB).</div>';
      return;
    }
    const label = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Uploading…'; }
    try {
      const url = await dsAdminUploadImage(file);
      if (btn) { btn.disabled = false; btn.textContent = label; }
      await saveProductImage(id, url);
    } catch (err) {
      if (btn) { btn.disabled = false; btn.textContent = label; }
      if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Upload failed: ${safe(err.message)}</div>`;
    }
  };
  document.body.appendChild(fileInput);
  fileInput.click();
}

async function productManagerAction(id, action) {
  if (!storage.isAdmin()) {
    const notice = $('#admin-pm-notice');
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Admin access required.</div>';
    return;
  }
  if (action === 'fetchimage') { fetchProductImageForRow(id); return; }
  if (action === 'edit') { openProductEdit(id); return; }
  const notice = $('#admin-pm-notice');
  try {
    if (action === 'delete') {
      if (!confirm('Delete this product permanently? This cannot be undone.')) return;
      const { error } = await sb.from('drinks').delete().eq('id', id);
      if (error) throw error;
      if (notice) notice.innerHTML = '<div class="notice">Product deleted.</div>';
    } else if (action === 'approve' || action === 'reject') {
      const { error } = await sb.from('drinks').update({ status: action === 'approve' ? 'approved' : 'rejected' }).eq('id', id);
      if (error) throw error;
      sendDrinkStatusEmail(id, action === 'approve' ? 'approved' : 'rejected');
      if (notice) notice.innerHTML = '<div class="notice">Status updated.</div>';
    }
    loadProductManager();
  } catch (e) {
    if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Failed: ${safe(e.message)}</div>`;
  }
}

async function fetchProductImageForRow(id) {
  const notice = $('#admin-pm-notice');
  if (!storage.isAdmin()) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Admin access required.</div>';
    return;
  }
  if (notice) notice.innerHTML = '<div class="notice">Fetching image…</div>';
  try {
    const { data: item, error } = await sb.from('drinks').select('*').eq('id', id).single();
    if (error) throw error;
    if (!item.buy_url) throw new Error('This product has no Buy URL to fetch from.');
    const result = await fetchProductImage(item.buy_url);
    if (!result || !result.image) throw new Error('No image returned.');
    const { error: upErr } = await sb.from('drinks').update({ image: result.image }).eq('id', id);
    if (upErr) throw upErr;
    if (notice) notice.innerHTML = '<div class="notice">Image fetched and saved.</div>';
    loadProductManager();
  } catch (e) {
    if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Failed: ${safe(e.message)}</div>`;
  }
}

async function fetchMissingImages() {
  const notice = $('#admin-pm-notice');
  if (!storage.isAdmin()) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Admin access required.</div>';
    return;
  }
  const { data: items, error } = await sb.from('drinks').select('*');
  if (error) { if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${safe(error.message)}</div>`; return; }
  const missing = (items || []).filter(r => !r.image && r.buy_url);
  if (!missing.length) {
    if (notice) notice.innerHTML = '<div class="notice">No products are missing images (with a Buy URL).</div>';
    return;
  }
  if (!confirm(`Fetch images for ${missing.length} product(s)? This may take a moment.`)) return;
  let ok = 0, failed = 0;
  for (const item of missing) {
    try {
      const result = await fetchProductImage(item.buy_url);
      if (result && result.image) {
        await sb.from('drinks').update({ image: result.image }).eq('id', item.id);
        ok++;
      } else { failed++; }
    } catch { failed++; }
    if (notice) notice.innerHTML = `<div class="notice">Fetching images… ${ok + failed}/${missing.length}</div>`;
  }
  if (notice) notice.innerHTML = `<div class="notice">Done: ${ok} image(s) fetched, ${failed} failed.</div>`;
  loadProductManager();
}

async function openProductEdit(id) {
  const { data: item, error } = await sb.from('drinks').select('*').eq('id', id).single();
  const notice = $('#admin-pm-notice');
  if (error || !item) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not load product for editing.</div>';
    return;
  }
  closeProductEdit();
  const cur = item.type || '';
  const typeOpts = [...new Set([...PM_DRINK_TYPES, cur].filter(Boolean))].map(t => `<option value="${safe(t)}" ${t === cur ? 'selected' : ''}>${safe(t)}</option>`).join('');
  const avail = item.availability || 'In stock';
  const overlay = document.createElement('div');
  overlay.id = 'pm-edit-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.62);display:flex;align-items:center;justify-content:center;z-index:9999;padding:24px;';
  overlay.innerHTML = `
    <div style="background:var(--card);border:1px solid var(--border);border-radius:14px;width:100%;max-width:680px;max-height:90vh;overflow:auto;padding:24px;">
      <div style="display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:18px;">
        <div><span class="eyebrow">Edit product</span><h3 style="margin:6px 0 0;">${safe(item.name)}</h3></div>
        <button type="button" style="background:none;border:none;font-size:1.6rem;line-height:1;cursor:pointer;color:var(--muted-foreground);" data-action="closeProductEdit()">×</button>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;">
        <label class="dashboard-field"><span>Name</span><input class="input" id="pm-e-name" value="${safe(item.name)}" /></label>
        <label class="dashboard-field"><span>Type</span><select class="select" id="pm-e-type">${typeOpts}</select></label>
        <label class="dashboard-field"><span>Varietal</span><input class="input" id="pm-e-varietal" value="${safe(item.varietal || '')}" placeholder="e.g. Pinot Noir" /></label>
        <label class="dashboard-field"><span>Origin</span><input class="input" id="pm-e-origin" value="${safe(item.origin || '')}" placeholder="e.g. Burgundy, France" /></label>
        <label class="dashboard-field"><span>ABV</span><input class="input" id="pm-e-abv" value="${safe(item.abv || '')}" placeholder="e.g. 13%" /></label>
        <label class="dashboard-field"><span>Price</span><input class="input" id="pm-e-price" value="${safe(item.price || '')}" placeholder="HK$188" /></label>
        <label class="dashboard-field" style="grid-column:1/-1;"><span>Availability</span><select class="select" id="pm-e-availability">${['In stock','Low stock','Pre-order','Out of stock'].map(a => `<option ${a === avail ? 'selected' : ''}>${a}</option>`).join('')}</select></label>
        <label class="dashboard-field" style="grid-column:1/-1;"><span>Image URL</span><input class="input" id="pm-e-image" value="${safe(item.image || '')}" placeholder="https://res.cloudinary.com/..." /></label>
        <label class="dashboard-field" style="grid-column:1/-1;"><span>Buy URL</span><input class="input" id="pm-e-buy" value="${safe(item.buy_url || '')}" placeholder="https://..." /></label>
        <label class="dashboard-field" style="grid-column:1/-1;"><span>Description</span><textarea class="input" id="pm-e-desc" rows="3">${safe(item.description || '')}</textarea></label>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:20px;">
        <button class="btn btn-ghost" type="button" data-action="closeProductEdit()">Cancel</button>
        <button class="btn btn-primary" type="button" data-action="saveProductEdit('${id}')">Save changes</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
}

function closeProductEdit() {
  document.getElementById('pm-edit-overlay')?.remove();
}

async function saveProductEdit(id) {
  const notice = $('#admin-pm-notice');
  const get = (sel) => document.getElementById(sel)?.value ?? '';
  const updates = {
    name: get('pm-e-name').trim(),
    type: get('pm-e-type'),
    varietal: get('pm-e-varietal').trim(),
    origin: get('pm-e-origin').trim(),
    abv: get('pm-e-abv').trim(),
    price: get('pm-e-price').trim(),
    availability: get('pm-e-availability'),
    image: get('pm-e-image').trim(),
    buy_url: get('pm-e-buy').trim(),
    description: get('pm-e-desc').trim(),
    updated_at: new Date().toISOString()
  };
  if (!updates.name) { if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Name is required.</div>'; return; }
  try {
    const { error } = await sb.from('drinks').update(updates).eq('id', id);
    if (error) throw error;
    closeProductEdit();
    if (notice) notice.innerHTML = '<div class="notice">Product updated.</div>';
    loadProductManager();
  } catch (e) {
    if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Failed: ${safe(e.message)}</div>`;
  }
}

async function loadPendingEvents() {
  const holder = $('#admin-pending-events');
  if (!holder) return;
  try {
    const events = await fetchAllEvents();
    const pending = (events || []).filter(e => e.status !== 'approved' && e.status !== 'rejected');
    if (!pending.length) {
      holder.innerHTML = '<div class="notice">No pending events to review.</div>';
      return;
    }
    holder.innerHTML = pending.map(e => `
      <div class="admin-table-row" style="grid-template-columns:2fr 1fr 1fr 1fr 120px;" id="pending-event-row-${e.id}">
        <div><strong>${e.name}</strong></div>
        <div>${e.venue || '—'}</div>
        <div>${e.date ? String(e.date).slice(0, 10) : (e.event_date || '—')}${e.time ? ' · ' + e.time : ''}</div>
        <div><span class="status-badge status-${(e.status || 'pending').toLowerCase()}">${e.status || 'Pending'}</span></div>
        <div style="display:flex;gap:4px;flex-wrap:wrap;">
          <button class="btn btn-primary btn-small" type="button" data-action="moderateEvent('${e.id}','approved')">Approve</button>
          <button class="btn btn-ghost btn-small" type="button" data-action="moderateEvent('${e.id}','rejected')">Reject</button>
        </div>
      </div>`).join('');
  } catch (e) {
    holder.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not load events: ${e.message}</div>`;
  }
}

async function adminAddEventFromForm() {
  const notice = document.getElementById('admin-add-event-notice');
  const name = (document.getElementById('admin-ev-name')?.value || '').trim();
  const date = (document.getElementById('admin-ev-date')?.value || '').trim();
  if (!name) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Event name is required.</div>';
    return;
  }
  if (!date) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Event date is required.</div>';
    return;
  }
  try {
    await adminAddEvent({
      name,
      venue: document.getElementById('admin-ev-venue')?.value || '',
      area: document.getElementById('admin-ev-area')?.value || '',
      type: document.getElementById('admin-ev-type')?.value || '',
      date: date || null,
      time: document.getElementById('admin-ev-time')?.value || '',
      price: document.getElementById('admin-ev-price')?.value || '',
      url: document.getElementById('admin-ev-url')?.value || ''
    });
    if (notice) notice.innerHTML = '<div class="notice">Event added — now live on the events page.</div>';
    ['admin-ev-name','admin-ev-venue','admin-ev-area','admin-ev-type','admin-ev-date','admin-ev-time','admin-ev-price','admin-ev-url'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  } catch (e) {
    if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">${e.message || 'Could not add event.'}</div>`;
  }
}

function parseEventDate(s) {
  s = (s || '').trim();
  if (!s) return '';
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})\s+([A-Za-z]{3,9})(?:\s+(\d{4}))?$/);
  if (m) {
    const MO = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
    const mon = MO[m[2].toLowerCase().slice(0, 3)];
    if (!mon) return '';
    const day = +m[1];
    if (m[3]) return `${m[3]}-${String(mon).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const now = new Date();
    let year = now.getFullYear();
    if (new Date(year, mon - 1, day) < new Date(year, now.getMonth(), now.getDate())) year += 1;
    return `${year}-${String(mon).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  return '';
}

async function bulkImportEvents() {
  const ta = document.getElementById('admin-bulk-events');
  const notice = document.getElementById('admin-bulk-notice');
  if (!ta) return;
  const lines = ta.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) {
    if (notice) notice.innerHTML = '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Paste at least one event line.</div>';
    return;
  }
  let ok = 0, failed = 0;
  const failures = [];
  for (const line of lines) {
    const f = line.split('|').map(x => (x || '').trim());
    const name = f[0] || '';
    const date = parseEventDate(f[4] || '');
    if (!name || !date) { failed++; failures.push(line.slice(0, 60)); continue; }
    try {
      await submitEvent({ name, venue: f[1] || '', area: f[2] || '', type: f[3] || '', date, time: f[5] || '', price: f[6] || '', url: f[7] || '' });
      ok++;
    } catch (e) { failed++; failures.push(name + ': ' + (e.message || 'error')); }
  }
  if (notice) notice.innerHTML = `<div class="notice">Imported <strong>${ok}</strong> event${ok === 1 ? '' : 's'} for review.${failed ? ' Skipped ' + failed + ': ' + failures.join('; ') : ''}</div>`;
  if (ok) ta.value = '';
}

async function moderateEvent(id, status) {
  const notice = $('#admin-events-notice');
  try {
    if (status === 'approved') await approveEvent(id);
    else await rejectEvent(id);
    sendEventStatusEmail(id, status);
    if (notice) notice.innerHTML = `<div class="notice">Event ${status === 'approved' ? 'approved ✓' : 'rejected'}.</div>`;
    setTimeout(() => loadPendingEvents(), 400);
  } catch (e) {
    if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Failed: ${e.message}</div>`;
  }
}

async function loadAdminLeads() {
  const holder = $('#admin-leads');
  if (!holder) return;
  try {
    const leads = await fetchAllLeads();
    if (!leads.length) {
      holder.innerHTML = '<div class="notice">No leads yet.</div>';
      return;
    }
    const claimFlagsHTML = (lead) => {
      const labels = {
        'name-match': ['jade', '✓ name matches'],
        'name-mismatch': ['pink', '✗ name differs'],
        'phone-match': ['jade', '✓ phone matches'],
        'phone-mismatch': ['pink', '✗ phone differs'],
        'email-domain-match': ['jade', '✓ email domain matches'],
        'email-domain-mismatch': ['pink', '✗ email domain differs'],
        'target-not-found': ['pink', '⚠ listing not found']
      };
      const flags = lead.claim_flags || [];
      if (!flags.length) return '';
      const chips = flags.map(f => {
        const [tone, label] = labels[f] || ['', f];
        const color = tone === 'jade' ? 'var(--jade)' : tone === 'pink' ? '#ff6b9d' : 'var(--muted)';
        return `<span class="info-pill" style="color:${color};border-color:${color};">${safe(label)}</span>`;
      }).join('');
      return `<br><span style="display:inline-flex;gap:4px;flex-wrap:wrap;margin-top:6px;">${chips}</span>`;
    };
    holder.innerHTML = leads.map(lead => `
      <div class="admin-table-row" style="grid-template-columns:1.5fr 0.8fr 1fr 1.2fr 1fr 1fr;" id="admin-lead-row-${safe(lead.id)}">
        <div><strong>${safe(lead.business_name || '—')}</strong>${lead.claimed_slug ? `<br><span class="status-badge" style="background:rgba(200,170,110,.12);color:#e8d5a8;border-color:rgba(200,170,110,.3);">Claim → ${safe(lead.claimed_name || lead.claimed_slug)}</span>` : ''}${claimFlagsHTML(lead)}</div>
        <div>${lead.listing_type === 'venue' ? 'Venue' : 'Supplier'}</div>
        <div>${safe(lead.district || '—')}</div>
        <div>${safe(lead.contact_name || '—')}<br><span class="small-note">${safe(lead.email || '')}</span></div>
        <div><span class="status-badge status-${(lead.status || 'new').toLowerCase()}">${safe(lead.status || 'New')}</span>
          <select class="select admin-select" data-lead-status="${safe(lead.id)}" style="margin-top:6px;width:100%;">
            ${['new','reviewing','approved','rejected'].map(s => `<option value="${s}" ${lead.status === s ? 'selected' : ''}>${s}</option>`).join('')}
          </select>
        </div>
        <div style="display:flex;gap:4px;flex-wrap:wrap;">
          <button class="btn btn-primary btn-small" type="button" data-lead-action="save" data-lead-id="${safe(lead.id)}">Save</button>
          <button class="btn btn-ghost btn-small" type="button" data-lead-action="provision" data-lead-id="${safe(lead.id)}" title="Create profile + starter plan + mark approved">Go live</button>
        </div>
      </div>`).join('');
    // Bind lead action buttons (replaces inline onclick with DB-derived ids).
    $$('[data-lead-action]', holder).forEach(btn => btn.addEventListener('click', () => {
      if (btn.dataset.leadAction === 'save') setLeadStatus(btn.dataset.leadId);
      else provisionLead(btn.dataset.leadId);
    }));
  } catch (e) {
    holder.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not load leads: ${e.message}</div>`;
  }
}

async function setLeadStatus(id) {
  const notice = $('#admin-leads-notice');
  const select = document.querySelector(`[data-lead-status="${id}"]`);
  if (!select) return;
  const status = select.value;
  try {
    await updateLeadStatus(id, status);
    if (notice) notice.innerHTML = '<div class="notice">Lead status updated.</div>';
    if (status === 'rejected') {
      const { data: lead } = await sb.from('leads').select('email, account_email, business_name, listing_type').eq('id', id).maybeSingle();
      if (lead && (lead.account_email || lead.email)) {
        sendEmail({ to: lead.account_email || lead.email, template: 'application_rejected', data: { businessName: lead.business_name || '', listingType: lead.listing_type || 'merchant' } });
      }
    }
    setTimeout(() => loadAdminLeads(), 400);
  } catch (e) {
    if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Failed: ${e.message}</div>`;
  }
}

async function provisionLead(id) {
  const notice = $('#admin-leads-notice');
  try {
    const { data: lead } = await sb.from('leads').select('email, account_email, business_name, listing_type').eq('id', id).maybeSingle();
    const result = await provisionBusiness(id);
    const verb = result.matched_existing ? 'Linked to existing listing' : 'Created new listing';
    if (notice) notice.innerHTML = `<div class="notice">${verb}: <strong>${result.business_name || 'business'}</strong> (${result.plan}). ✓</div>`;
    if (lead && (lead.account_email || lead.email)) {
      sendEmail({ to: lead.account_email || lead.email, template: 'application_approved', data: { businessName: result.business_name || lead.business_name || '', listingType: lead.listing_type || 'merchant', matched_existing: !!result.matched_existing } });
    }
    setTimeout(() => { loadAdminLeads(); }, 500);
  } catch (e) {
    if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Provision failed: ${e.message}</div>`;
  }
}

// Every panel on the admin page collapses to its heading. The fold lives in the
// DOM (a wrapper around everything after the h2) rather than in the templates, so
// a new panel gets the behaviour without touching its markup. Which panels are
// folded is remembered per heading in localStorage, so the worklist a founder
// keeps open stays open across reloads.
function initAdminCollapsibles() {
  const STORE_KEY = 'ds_admin_folded';
  let folded = {};
  try { folded = JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {}; } catch (e) { folded = {}; }
  const saveFolded = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(folded)); } catch (e) {} };

  const foldOne = (panel) => {
    if (panel.dataset.foldable === 'ready') return;
    const heading = panel.querySelector('h2');
    if (!heading) return;
    const key = (heading.textContent || '').trim().slice(0, 70) || 'panel';

    // The heading is normally a direct child of the panel; walk up in case it is
    // wrapped (e.g. in a .section-head) so the fold still starts at the right
    // place and the toggle is positioned against the panel itself.
    let boundary = heading;
    while (boundary.parentElement && boundary.parentElement !== panel) boundary = boundary.parentElement;

    const body = document.createElement('div');
    body.className = 'admin-fold-body';
    let node = boundary.nextElementSibling;
    while (node) {
      const next = node.nextElementSibling;
      body.appendChild(node);
      node = next;
    }
    panel.appendChild(body);

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'admin-fold-toggle';
    toggle.setAttribute('aria-label', 'Show or hide this section');

    const apply = (isFolded) => {
      panel.classList.toggle('is-folded', isFolded);
      toggle.setAttribute('aria-expanded', String(!isFolded));
      toggle.title = isFolded ? 'Show section' : 'Hide section';
    };

    toggle.addEventListener('click', () => {
      const next = !panel.classList.contains('is-folded');
      apply(next);
      folded[key] = next;
      saveFolded();
    });

    panel.classList.add('admin-fold-head');
    panel.insertBefore(toggle, panel.firstChild);
    panel.dataset.foldable = 'ready';
    apply(!!folded[key]);
  };

  const foldAll = () => document.querySelectorAll('#app .section-tight > .container > .panel').forEach(foldOne);
  foldAll();

  // The venue and supplier photo editors are appended after first paint by
  // admin-images.js, so those panels arrived without a fold. Watch for new
  // panels instead of guessing at a delay.
  let queued = false;
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; foldAll(); });
  });
  observer.observe(document.getElementById('app') || document.body, { childList: true, subtree: true });
}

async function renderAdminDashboardPage() {
  const app = $('#app');
  const user = await dsAuth.getCurrentUser();
  if (!user || user.role !== 'admin') {
    storage.setPostAuthRedirect('/admin');
    window.location.href = '/signin';
    return;
  }
  const counts = { suppliers: 0, venues: 0, activeSubs: 0, imports: 0 };
  app.innerHTML = `
    <section class="hero" style="min-height:44vh;">
      <div class="hero-media" style="background-image:url('${siteImages.hero}')"></div>
      <div class="container hero-grid">
        <div class="hero-copy">
          <span class="kicker">Founder admin</span>
          <h1>Site management <span class="text-jade">dashboard</span>.</h1>
          <p class="lead">Review applications, manage subscriptions, moderate content, and approve inventory from one workspace.</p>
        </div>
        <div class="search-shell">
          <span class="eyebrow">Snapshot</span>
          <div class="metric-grid" style="margin-top:16px;">
            <div class="metric-card"><strong id="snap-leads">—</strong><span class="muted">business enquiries</span></div>
            <div class="metric-card"><strong id="snap-subs">—</strong><span class="muted">active subscriptions</span></div>
            <div class="metric-card"><strong id="snap-drinks">—</strong><span class="muted">pending drinks</span></div>
            <div class="metric-card"><strong id="snap-scans">—</strong><span class="muted">scan jobs</span></div>
          </div>
        </div>
      </div>
    </section>

    <section class="section-tight">
      <div class="container">
        <div class="panel">
          <span class="eyebrow">Listing health</span>
          <h2 style="margin:14px 0;">Is every listing still real?</h2>
          <p class="muted" style="margin-bottom:16px;">Dead links are hidden from the site the moment a check finds one. This panel is the 24-hour worklist: fix or replace what is dead, re-confirm what has gone stale.</p>
          <div class="admin-health-toolbar">
            <button class="btn btn-primary btn-small" type="button" data-action="runLinkCheck()">Run check now</button>
            <button class="btn btn-ghost btn-small" type="button" data-action="sendSupplierConfirmations()">Send confirmation requests</button>
            <button class="btn btn-ghost btn-small" type="button" data-action="sendListingDigest()">Email me the digest</button>
            <span id="admin-health-notice" class="muted" style="font-size:.8rem;"></span>
          </div>
          <div id="admin-health"><div class="notice">Loading…</div></div>
          <div id="admin-supplier-contacts" style="margin-top:26px;"></div>
        </div>
      </div>
    </section>

    <section class="section-tight">
      <div class="container">
        <div class="panel">
          <span class="eyebrow">Subscriptions</span>
          <h2 style="margin:14px 0;">Plan management</h2>
          <div id="admin-subscriptions"><div class="notice">Loading…</div></div>
        </div>
      </div>
    </section>

    <section class="section-tight">
      <div class="container">
        <div class="panel">
          <span class="eyebrow">Pending inventory</span>
          <h2 style="margin:14px 0;">Awaiting approval</h2>
          <div class="admin-table">
            <div class="admin-table-head admin-pending-head"><div>Product</div><div>Supplier</div><div>Image</div><div>Price</div><div>Status</div><div></div></div>
            <div id="admin-pending-items"><div class="notice">Loading…</div></div>
          </div>
          <div id="admin-pending-notice"></div>
        </div>
      </div>
    </section>

    <section class="section-tight">
      <div class="container">
        <div class="panel">
          <span class="eyebrow">Queue</span>
          <h2 style="margin:14px 0;">Supplier listings waiting for approval</h2>
          <p class="muted" style="margin-bottom:16px;">A supplier who signs up and saves a profile is not visible in the public directory until you publish them here. Their own dashboard still shows the listing while it is pending.</p>
          <div id="admin-pending-suppliers"><div class="notice">Loading…</div></div>
        </div>
      </div>
    </section>

    <section class="section-tight">
      <div class="container">
        <div class="panel">
          <span class="eyebrow">Supplier submissions</span>
          <h2 style="margin:14px 0;">What each supplier has actually sent</h2>
          <p class="muted" style="margin-bottom:16px;">Every inventory row grouped by supplier with its moderation state. If a supplier's dashboard shows more items than this table, those extra rows never reached the database — they are sitting in that supplier's browser and the dashboard now shows them under “Not saved yet”.</p>
          <div class="admin-table">
            <div class="admin-table-head" style="grid-template-columns:2fr 90px 100px 100px 90px 1fr;"><div>Supplier</div><div>Pending</div><div>Approved</div><div>Rejected</div><div>Total</div><div>Last submission</div></div>
            <div id="admin-supplier-submissions"><div class="notice">Loading…</div></div>
          </div>
        </div>
      </div>
    </section>

    <section class="section-tight">
      <div class="container">
        <div class="panel">
          <span class="eyebrow">Curate an event</span>
          <h2 style="margin:14px 0;">Add an event to the site</h2>
          <p class="muted" style="margin-bottom:16px;">Events you add here go live immediately — no approval step.</p>
          <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:12px;">
            <label class="dashboard-field" style="grid-column:1/-1;"><span>Event name</span><input class="input" id="admin-ev-name" placeholder="e.g. Burgundy Grand Cru Masterclass" /></label>
            <label class="dashboard-field"><span>Venue</span><input class="input" id="admin-ev-venue" placeholder="Venue" /></label>
            <label class="dashboard-field"><span>District</span><select class="select" id="admin-ev-area">${districtOptions('')}</select></label>
            <label class="dashboard-field"><span>Type</span><input class="input" id="admin-ev-type" placeholder="Tasting / Whisky / Wine…" /></label>
            <label class="dashboard-field"><span>Date</span><input class="input" id="admin-ev-date" type="date" /></label>
            <label class="dashboard-field"><span>Time</span><input class="input" id="admin-ev-time" placeholder="7:30 PM" /></label>
            <label class="dashboard-field"><span>Price</span><input class="input" id="admin-ev-price" placeholder="HK$380 or Free" /></label>
            <label class="dashboard-field" style="grid-column:1/-1;"><span>Booking / RSVP link</span><input class="input" id="admin-ev-url" placeholder="https://…" /></label>
          </div>
          <div style="margin-top:14px;display:flex;align-items:center;gap:12px;">
            <button class="btn btn-primary" type="button" data-action="adminAddEventFromForm()">Add event</button>
            <span id="admin-add-event-notice"></span>
          </div>
        </div>
      </div>
    </section>

    <section class="section-tight">
      <div class="container">
        <div class="panel">
          <span class="eyebrow">Bulk import events</span>
          <h2 style="margin:14px 0;">Paste a list of events</h2>
          <p class="muted" style="margin-bottom:16px;">One event per line, fields separated by <code>|</code>. Imported events land in <strong>Pending</strong> for you to approve.</p>
          <div style="background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.08);border-radius:8px;padding:10px 14px;font-size:.78rem;line-height:1.5;color:rgba(241,238,230,.55);overflow:auto;">Event name | Venue | District | Type | Date | Time | Price | Booking URL</div>
          <textarea class="input" id="admin-bulk-events" rows="8" style="margin-top:12px;font-family:ui-monospace,monospace;font-size:.8rem;" placeholder="Burgundy Masterclass | Mandarin Oriental | Central | Tasting | 18 Nov | 7:30 PM | HK$1,200 | https://…&#10;Whisky Flight Night | Quinary | Central | Whisky | 2026-11-22 | 8:00 PM | HK$680 | "></textarea>
          <div style="margin-top:12px;display:flex;align-items:center;gap:12px;">
            <button class="btn btn-primary" type="button" data-action="bulkImportEvents()">Import for review</button>
            <span id="admin-bulk-notice"></span>
          </div>
          <p class="muted" style="margin-top:10px;font-size:.78rem;">Date accepts <code>YYYY-MM-DD</code> or <code>18 Nov</code> (assumes the next occurrence). Leave a field empty with <code>||</code>.</p>
        </div>
      </div>
    </section>

    <section class="section-tight">
      <div class="container">
        <div class="panel">
          <span class="eyebrow">Pending events</span>
          <h2 style="margin:14px 0;">Awaiting approval</h2>
          <div class="admin-table">
            <div class="admin-table-head" style="grid-template-columns:2fr 1fr 1fr 1fr 120px;"><div>Event</div><div>Venue</div><div>Date</div><div>Status</div><div></div></div>
            <div id="admin-pending-events"><div class="notice">Loading…</div></div>
          </div>
          <div id="admin-events-notice"></div>
        </div>
      </div>
    </section>

    <section class="section-tight">
      <div class="container">
        <div class="panel">
          <span class="eyebrow">Leads</span>
          <h2 style="margin:14px 0;">Business enquiries</h2>
          <p class="muted" style="margin-bottom:16px;">New supplier and venue applications from the lead capture form.</p>
          <div class="admin-table">
            <div class="admin-table-head" style="grid-template-columns:1.5fr 0.8fr 1fr 1.2fr 1fr 1fr;"><div>Business</div><div>Type</div><div>District</div><div>Contact</div><div>Status</div><div></div></div>
            <div id="admin-leads"><div class="notice">Loading…</div></div>
          </div>
          <div id="admin-leads-notice"></div>
        </div>
      </div>
    </section>

    <section class="section-tight">
      <div class="container">
        <div class="panel">
          <span class="eyebrow">Forum moderation</span>
          <h2 style="margin:14px 0;">Posts flagged by AI</h2>
          <p class="muted" style="margin-bottom:16px;">AI moderation holds anything it thinks may be unsuitable. Approve to publish, or reject to remove.</p>
          <div id="admin-forum"><div class="notice">Loading…</div></div>
          <div id="admin-forum-notice"></div>
        </div>
      </div>
    </section>

    <section class="section-tight">
      <div class="container">
        <div class="panel">
          <span class="eyebrow">Product manager</span>
          <h2 style="margin:14px 0;">Manage all products</h2>
          <p class="muted" style="margin-bottom:16px;">The single source of truth for every product on the site. Edit details, change status, or delete — use the ⋯ dropdown on each row.</p>
          <div id="admin-product-manager"><div class="notice">Loading…</div></div>
          <div id="admin-pm-notice"></div>
        </div>
      </div>
    </section>

    <section class="section-tight">
      <div class="container">
        <div class="panel">
          <span class="eyebrow">Content</span>
          <h2 style="margin:14px 0;">Guides</h2>
          <p class="muted" style="margin-bottom:16px;">Create and manage editorial guides (rooftop bars, whisky collections, etc.). Each guide is a list of venues with descriptions and images.</p>
          <div id="admin-guides-notice"></div>
          <div id="admin-guides">
            <div style="display:flex;gap:8px;margin-bottom:14px;">
              <button class="btn btn-primary btn-small" data-action="adminGuides.showGuideForm()">+ New guide</button>
              <button class="btn btn-ghost btn-small" data-action="adminGuides.loadGuidesList()">Refresh</button>
            </div>
            <div id="admin-guides-list"><div class="notice">Loading guides...</div></div>
            <div id="admin-guides-form" style="display:none;">
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px;">
                <label class="dashboard-field"><span>Title</span><input class="input" id="guide-form-title" placeholder="e.g. 10 rooftop bars worth crossing the harbour for" /></label>
                <label class="dashboard-field"><span>Slug (URL)</span><input class="input" id="guide-form-slug" placeholder="rooftop-bars-hong-kong" /></label>
                <label class="dashboard-field" style="grid-column:1/-1;"><span>Excerpt</span><textarea class="input" id="guide-form-excerpt" rows="2" placeholder="Short description for the guide card"></textarea></label>
                <label class="dashboard-field"><span>Topic</span><select class="select" id="guide-form-topic"><option>Night out</option><option>Collectors</option><option>Neighbourhood</option><option>General</option></select></label>
                <label class="dashboard-field"><span>Cover image URL</span><input class="input" id="guide-form-cover" placeholder="https://res.cloudinary.com/..." /></label>
              </div>
              <h3 style="margin-bottom:10px;">Venues in this guide</h3>
              <div id="guide-entries-list"></div>
              <div style="display:flex;gap:8px;margin-top:10px;">
                <button class="btn btn-ghost btn-small" data-action="adminGuides.addEntry()">+ Add venue</button>
              </div>
              <div style="display:flex;gap:8px;margin-top:16px;border-top:1px solid var(--border);padding-top:16px;">
                <button class="btn btn-primary" data-action="adminGuides.saveGuide()">Save guide</button>
                <button class="btn btn-ghost" data-action="adminGuides.cancelForm()">Cancel</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
`;

  // Twelve long panels stacked on one page is a lot of scrolling; each one folds
  // away under its own heading. Wrapped before the loaders run so every id they
  // look up is already in its final place.
  initAdminCollapsibles();

  // Load pending inventory, pending events, leads, and product manager
  loadPendingItems();
  loadAdminSupplierSubmissions();
  loadAdminPendingSuppliers();
  loadPendingEvents();
  loadAdminLeads();
  loadProductManager();
  loadAdminSubscriptions();
  loadAdminScanJobs();
  loadAdminSnapshot();
  loadAdminHealth();
  loadAdminForum();
}

// ── Listing health panel ────────────────────────────────────────────────────
// Reads public.admin_listing_health() (migration 081): dead rows first, then
// oldest confirmation. This is the 24-hour worklist, so it sorts by what is
// most broken rather than by name.
// Per-supplier view of what actually exists in the database. The pending queue
// only shows rows that made it in; this is how an admin sees the difference
// between "waiting for approval" and "never arrived".
async function loadAdminForum() {
  const holder = document.getElementById('admin-forum');
  if (!holder) return;
  const notice = document.getElementById('admin-forum-notice');
  try {
    const { threads, replies } = await forumPendingItems();
    const items = [
      ...threads.map(t => ({ kind: 'thread', id: t.id, title: t.title, body: t.body, author: t.author_name, created: t.created_at, moderation: t.moderation })),
      ...replies.map(r => ({ kind: 'reply', id: r.id, title: '(reply)', body: r.body, author: r.author_name, created: r.created_at, moderation: r.moderation })),
    ];
    if (!items.length) {
      holder.innerHTML = '<div class="notice">Nothing waiting — the forum is clean.</div>';
      return;
    }
    holder.innerHTML = items.map(it => {
      const cats = (it.moderation && Array.isArray(it.moderation.categories) ? it.moderation.categories.join(', ') : '') || '';
      const reason = (it.moderation && it.moderation.reason) || '';
      return `<div class="admin-row forum-mod-row" data-forum-kind="${safe(it.kind)}" data-forum-id="${safe(it.id)}">
        <div style="flex:1;min-width:0;">
          <strong>${it.kind === 'thread' ? safe(it.title) : 'Reply'}</strong>
          <span class="muted" style="margin-left:8px">by ${safe(it.author)} · ${formatDate(it.created)}</span>
          ${cats ? `<span class="badge badge-warn" style="margin-left:8px">${safe(cats)}</span>` : ''}
          <div class="muted" style="font-size:.8rem;margin-top:4px;white-space:pre-wrap">${safe(it.body)}</div>
          ${reason ? `<div class="muted" style="font-size:.78rem;margin-top:2px">${safe(reason)}</div>` : ''}
        </div>
        <div class="inline-actions">
          <button class="btn btn-primary btn-small" type="button" data-forum-approve>Approve</button>
          <button class="btn btn-ghost btn-small" type="button" data-forum-reject>Reject</button>
        </div>
      </div>`;
    }).join('');

    holder.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-forum-approve],[data-forum-reject]');
      if (!btn) return;
      const rowEl = e.target.closest('.forum-mod-row');
      if (!rowEl) return;
      const decision = btn.hasAttribute('data-forum-approve') ? 'approve' : 'reject';
      const res = await forumModerate(rowEl.dataset.forumKind, rowEl.dataset.forumId, decision);
      if (!res.ok) { notice.textContent = 'Could not moderate: ' + (res.error || 'error'); return; }
      notice.textContent = decision === 'approve' ? 'Approved ✓' : 'Rejected';
      rowEl.remove();
      if (!holder.querySelector('.forum-mod-row')) holder.innerHTML = '<div class="notice">Nothing waiting — the forum is clean.</div>';
    });
  } catch (err) {
    holder.innerHTML = '<div class="notice">Could not load the moderation queue.</div>';
  }
}

async function loadAdminPendingSuppliers() {
  const holder = document.getElementById('admin-pending-suppliers');
  if (!holder) return;
  try {
    const { data, error } = await sb.from('suppliers')
      .select('id,name,slug,area,website,phone,image,status,created_at')
      .in('status', ['pending', 'rejected'])
      .order('created_at', { ascending: false });
    if (error) { holder.innerHTML = '<div class="notice">Could not load the queue: ' + safe(error.message) + '</div>'; return; }
    if (!data || !data.length) { holder.innerHTML = '<div class="notice">Nothing waiting. New supplier sign-ups appear here before they go live.</div>'; return; }
    holder.innerHTML = data.map(r => {
      const when = r.created_at ? new Date(r.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '—';
      const badge = r.status === 'pending' ? '<span class="status-badge status-pending">Pending</span>' : '<span class="status-badge">Rejected</span>';
      return `<div class="admin-table-row" style="grid-template-columns:2fr 1fr 1.4fr 120px 190px;align-items:center;">
        <div><strong>${safe(r.name)}</strong><div class="muted" style="font-size:.78rem;">${safe(r.area || 'No area')} · ${when}</div></div>
        <div>${safe(r.phone || '—')}</div>
        <div class="muted" style="overflow:hidden;text-overflow:ellipsis;">${r.website ? `<a href="${safe(r.website)}" target="_blank" rel="noreferrer">${safe(r.website.replace(/^https?:\/\//, ''))}</a>` : '—'}</div>
        <div>${badge}</div>
        <div style="display:flex;gap:8px;">
          <a class="btn btn-ghost btn-small" href="/supplier-template?slug=${safe(r.slug)}" target="_blank" rel="noreferrer">Preview</a>
          <button class="btn btn-primary btn-small" type="button" data-supplier-status="published" data-supplier-id="${safe(r.id)}">Publish</button>
          ${r.status === 'pending' ? `<button class="btn btn-ghost btn-small" type="button" data-supplier-status="rejected" data-supplier-id="${safe(r.id)}">Reject</button>` : ''}
        </div>
      </div>`;
    }).join('');
    holder.querySelectorAll('[data-supplier-status]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-supplier-id');
        const status = btn.getAttribute('data-supplier-status');
        btn.disabled = true;
        const { error: upErr } = await sb.from('suppliers').update({ status }).eq('id', id);
        if (upErr) { btn.disabled = false; holder.insertAdjacentHTML('afterbegin', '<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">' + safe(upErr.message) + '</div>'); return; }
        loadAdminPendingSuppliers();
      });
    });
  } catch (e) {
    holder.innerHTML = '<div class="notice">Could not load the queue: ' + safe(e.message) + '</div>';
  }
}

async function loadAdminSupplierSubmissions() {
  const holder = document.getElementById('admin-supplier-submissions');
  if (!holder) return;
  try {
    const { data, error } = await sb.from('drinks').select('supplier_name,status,created_at').order('created_at', { ascending: false }).limit(5000);
    if (error) { holder.innerHTML = '<div class="notice">Could not load submissions: ' + safe(error.message) + '</div>'; return; }
    const groups = {};
    (data || []).forEach(r => {
      const raw = String(r.supplier_name || '').trim();
      const key = raw ? raw.toLowerCase() : '(no supplier name)';
      const g = groups[key] || (groups[key] = { label: raw || '(no supplier name)', pending: 0, approved: 0, rejected: 0, total: 0, last: null });
      g.total++;
      if (r.status === 'approved') g.approved++;
      else if (r.status === 'rejected') g.rejected++;
      else g.pending++;
      // Keep the most common spelling, and the newest timestamp.
      if (raw && raw.length > (g.label || '').length && g.label.toLowerCase() === key) g.label = raw;
      if (r.created_at && (!g.last || r.created_at > g.last)) g.last = r.created_at;
    });
    const rows = Object.values(groups).sort((a, b) => b.pending - a.pending || b.total - a.total);
    if (!rows.length) { holder.innerHTML = '<div class="notice">No inventory rows yet.</div>'; return; }
    const totals = rows.reduce((t, r) => ({ p: t.p + r.pending, a: t.a + r.approved, j: t.j + r.rejected, n: t.n + r.total }), { p: 0, a: 0, j: 0, n: 0 });
    holder.innerHTML = rows.map(r => {
      const when = r.last ? new Date(r.last).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '—';
      const style = 'grid-template-columns:2fr 90px 100px 100px 90px 1fr;' + (r.pending ? '' : 'opacity:.72;');
      return `<div class="admin-table-row" style="${style}">
        <div><strong>${safe(r.label)}</strong></div>
        <div>${r.pending ? `<span class="status-badge status-pending">${r.pending}</span>` : '0'}</div>
        <div>${r.approved}</div>
        <div>${r.rejected}</div>
        <div>${r.total}</div>
        <div class="muted">${when}</div>
      </div>`;
    }).join('') + `<div class="admin-table-row" style="grid-template-columns:2fr 90px 100px 100px 90px 1fr;font-weight:600;border-top:1px solid var(--border-strong);">
        <div>All suppliers</div><div>${totals.p}</div><div>${totals.a}</div><div>${totals.j}</div><div>${totals.n}</div><div></div>
      </div>`;
  } catch (e) {
    holder.innerHTML = '<div class="notice">Could not load submissions: ' + safe(e.message) + '</div>';
  }
}

async function loadAdminHealth() {
  const box = $('#admin-health');
  if (!box) return;
  try {
    const { data, error } = await sb.rpc('admin_listing_health', { p_limit: 300 });
    if (error) { box.innerHTML = '<div class="notice">Could not load listing health: ' + safe(error.message) + '</div>'; return; }
    const rows = data || [];
    if (!rows.length) { box.innerHTML = '<div class="notice">No approved listings yet.</div>'; return; }
    const dead = rows.filter(r => r.check_status === 'dead');
    const stale = rows.filter(r => r.freshness === 'stale' && r.check_status !== 'dead');
    const never = rows.filter(r => r.freshness === 'never');
    const fresh = rows.filter(r => r.freshness === 'fresh');

    const head = '<div class="metric-grid" style="margin-bottom:16px;">' +
      '<div class="metric-card"><strong>' + dead.length + '</strong><span class="muted">dead links (hidden)</span></div>' +
      '<div class="metric-card"><strong>' + stale.length + '</strong><span class="muted">stale &gt; 14 days</span></div>' +
      '<div class="metric-card"><strong>' + never.length + '</strong><span class="muted">never confirmed</span></div>' +
      '<div class="metric-card"><strong>' + fresh.length + '</strong><span class="muted">confirmed this week</span></div>' +
      '</div>';

    const list = rows.slice(0, 120).map(r => {
      const isDead = r.check_status === 'dead';
      const days = r.age_days === null || r.age_days === undefined ? '—' : r.age_days;
      return '<div class="admin-health-row' + (isDead ? ' is-dead' : '') + '">' +
        '<div><strong>' + safe(String(r.name || '').slice(0, 60)) + '</strong>' +
          '<div class="muted" style="font-size:.72rem;">' + safe(r.supplier_name || 'no supplier') + '</div></div>' +
        '<div>' + safe(r.price || '—') + '</div>' +
        '<div>' + safe(days) + 'd</div>' +
        '<div>' + (isDead
          ? '<span class="fresh-badge stale">' + safe(r.check_status) + '</span>'
          : dsHealthBadge(r)) +
          (r.buy_url ? ' <a class="supplier-row__report" href="' + safe(r.buy_url) + '" target="_blank" rel="noreferrer">open</a>' : '') +
        '</div>' +
      '</div>';
    }).join('');

    box.innerHTML = head +
      '<div class="admin-health-row" style="font-size:.7rem;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);border-bottom:1px solid var(--border-strong);">' +
        '<div>Listing</div><div>Price</div><div>Age</div><div>Status</div></div>' +
      list;
    loadSupplierContacts();
  } catch (e) {
    box.innerHTML = '<div class="notice">Listing health failed: ' + safe(String(e.message || e)) + '</div>';
  }
}

async function runLinkCheck() {
  const out = $('#admin-health-notice');
  if (out) out.textContent = 'Checking listings — up to a minute…';
  try {
    const { data: sess } = await sb.auth.getSession();
    const token = (sess && sess.session && sess.session.access_token) || SUPABASE_ANON_KEY;
    const res = await fetch(SUPABASE_URL + '/functions/v1/check-links?limit=40', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY, Authorization: 'Bearer ' + token },
    });
    const j = await res.json();
    if (out) {
      out.textContent = j.skipped
        ? j.reason
        : 'Checked ' + j.checked + ' — ' + j.dead + ' dead, ' + j.price_changed + ' price changes, ' +
          j.out_of_stock + ' out of stock, ' + j.blocked + ' blocked, ' + j.error + ' errors.';
    }
    await loadAdminHealth();
  } catch (e) {
    if (out) out.textContent = 'Check failed: ' + String(e.message || e);
  }
}
window.runLinkCheck = runLinkCheck;

// ── Supplier confirmation requests ──────────────────────────────────────────
// One email per supplier with one-tap links per bottle. The token in the link is
// the credential, so nothing here needs the supplier to have an account.
async function dsFunctionCall(name, query, body) {
  const { data: sess } = await sb.auth.getSession();
  const token = (sess && sess.session && sess.session.access_token) || SUPABASE_ANON_KEY;
  const res = await fetch(`${SUPABASE_URL}/functions/v1/${name}${query || ''}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: 'Bearer ' + token,
    },
    body: JSON.stringify(body || {}),
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch (e) { return { ok: false, error: text.slice(0, 300) }; }
}

async function sendSupplierConfirmations() {
  const out = $('#admin-health-notice');
  if (out) out.textContent = 'Sending confirmation requests…';
  try {
    const j = await dsFunctionCall('supplier-confirm', '?action=send', { limit: 25 });
    if (j.error) { if (out) out.textContent = 'Failed: ' + j.error; return; }
    const sent = (j.results || []).filter(r => r.sent).length;
    const skipped = (j.results || []).filter(r => r.skipped).length;
    if (out) {
      out.textContent = sent
        ? `Sent ${sent} request${sent === 1 ? '' : 's'}${skipped ? `, ${skipped} skipped` : ''}.`
        : (j.note || `Nothing sent${skipped ? ` — ${skipped} skipped` : ''}.`);
    }
    await loadAdminHealth();
  } catch (e) {
    if (out) out.textContent = 'Failed: ' + String(e.message || e);
  }
}
window.sendSupplierConfirmations = sendSupplierConfirmations;

async function sendListingDigest() {
  const out = $('#admin-health-notice');
  if (out) out.textContent = 'Sending the digest…';
  try {
    const j = await dsFunctionCall('listing-digest', '?action=digest', {});
    if (out) {
      out.textContent = j.sent
        ? `Digest sent to ${j.to} — ${j.totals.dead} dead, ${j.totals.stale} stale, ${j.totals.review} awaiting approval.`
        : (j.skipped ? j.reason : ('Digest failed: ' + (j.error || 'unknown error')));
    }
  } catch (e) {
    if (out) out.textContent = 'Failed: ' + String(e.message || e);
  }
}
window.sendListingDigest = sendListingDigest;

async function saveSupplierEmail(supplierId, inputId) {
  const input = document.getElementById(inputId);
  const value = (input && input.value || '').trim();
  const out = $('#admin-health-notice');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
    if (out) out.textContent = 'That does not look like an email address.';
    return;
  }
  const { error } = await sb.from('suppliers').update({ contact_email: value }).eq('id', supplierId);
  if (error) { if (out) out.textContent = 'Could not save: ' + error.message; return; }
  if (out) out.textContent = 'Contact saved — that supplier can be asked now.';
  await loadAdminHealth();
}
window.saveSupplierEmail = saveSupplierEmail;

// Suppliers we cannot reach: without an address the one-tap channel is dead for
// them, so collecting one is the whole job of this block.
async function loadSupplierContacts() {
  const box = $('#admin-supplier-contacts');
  if (!box) return;
  try {
    const { data, error } = await sb.rpc('admin_suppliers_missing_contact', { p_limit: 40 });
    if (error) { box.innerHTML = '<div class="notice">Could not load supplier contacts: ' + safe(error.message) + '</div>'; return; }
    const rows = data || [];
    if (!rows.length) {
      box.innerHTML = '<span class="eyebrow">Supplier contacts</span><p class="muted" style="margin-top:8px;font-size:.82rem;">Every supplier with unconfirmed listings has an address. Nothing to collect.</p>';
      return;
    }
    box.innerHTML = '<span class="eyebrow">Supplier contacts</span>' +
      '<p class="muted" style="margin:8px 0 12px;font-size:.82rem;">' +
        rows.length + ' supplier' + (rows.length === 1 ? '' : 's') +
        ' cannot be asked for a confirmation until an email is on file.</p>' +
      rows.map(r => {
        const inputId = 'sup-email-' + String(r.supplier_id).slice(0, 8);
        return '<div class="admin-health-row" style="grid-template-columns:1.4fr 90px 1.6fr auto;">' +
          '<div><strong>' + safe(r.name) + '</strong></div>' +
          '<div class="muted">' + (r.listings || 0) + ' listing' + (r.listings === 1 ? '' : 's') + '</div>' +
          '<div><input class="input" id="' + inputId + '" type="email" placeholder="orders@supplier.hk" style="padding:8px 10px;font-size:.82rem;"></div>' +
          '<div><button class="btn btn-ghost btn-small" type="button" data-action="saveSupplierEmail(\'' +
            String(r.supplier_id) + "','" + inputId + "')\">Save</button></div>" +
        '</div>';
      }).join('');
  } catch (e) {
    box.innerHTML = '<div class="notice">Supplier contacts failed: ' + safe(String(e.message || e)) + '</div>';
  }
}

async function loadAdminSubscriptions() {
  const holder = $('#admin-subscriptions');
  if (!holder) return;
  try {
    const subs = await fetchSubscriptions();
    if (!subs.length) { holder.innerHTML = '<div class="notice">No subscriptions yet.</div>'; return; }
    holder.innerHTML = subs.map(s => {
      const name = (s.profiles && (s.profiles.business_name || s.profiles.name)) || 'Unknown';
      return `<div class="admin-stack" style="border-top:1px solid rgba(255,255,255,.06);padding-top:16px;margin-top:12px;">
        <div style="display:flex;justify-content:space-between;align-items:center;"><div><strong>${safe(name)}</strong><div class="small-note">${safe(s.plan)} · ${safe((s.profiles && s.profiles.name) || '')}</div></div><span class="status-badge status-${(s.status || 'active').toLowerCase()}">${safe(s.status || 'active')}</span></div>
        <div class="muted" style="margin-top:8px;font-size:.85rem;">Tier: <strong>${safe(s.directory_tier)}</strong> · Listings: ${s.listing_limit == null ? 'unlimited' : s.listing_limit}</div>
      </div>`;
    }).join('');
  } catch (e) {
    holder.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not load subscriptions: ${e.message}</div>`;
  }
}

async function loadAdminScanJobs() {
  const holder = $('#admin-scan-jobs');
  if (!holder) return;
  try {
    const jobs = await fetchScanJobs();
    if (!jobs.length) { holder.innerHTML = '<div class="notice">No scan jobs yet.</div>'; return; }
    holder.innerHTML = jobs.map(j => `<div class="admin-stack" style="border-top:1px solid rgba(255,255,255,.06);padding-top:16px;margin-top:12px;">
      <div style="display:flex;justify-content:space-between;align-items:center;"><div><strong>${safe(j.supplier_name)}</strong><div class="small-note">${safe(j.site_url)}</div></div><span class="status-badge status-${j.status}">${safe(j.status)}</span></div>
      <div class="muted" style="margin-top:8px;font-size:.85rem;">${j.items_imported} imported${j.error ? ' · ' + safe(j.error) : ''}</div>
    </div>`).join('');
  } catch (e) {
    holder.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2;">Could not load scan jobs: ${e.message}</div>`;
  }
}

async function loadAdminSnapshot() {
  try {
    const [leads, subs, drinksRes, scans] = await Promise.all([
      fetchAllLeads(),
      fetchSubscriptions(),
      sb.from('drinks').select('id').eq('status', 'pending'),
      fetchScanJobs()
    ]);
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    set('snap-leads', (leads || []).length);
    set('snap-subs', (subs || []).filter(s => s.status === 'active' || s.status === 'trialing').length);
    set('snap-drinks', (drinksRes.data || []).length);
    set('snap-scans', (scans || []).filter(j => j.status === 'queued' || j.status === 'running').length);
  } catch (e) { console.warn('Snapshot failed:', e); }
}

function setupAnchorSpy() {
  const anchors = $$('.anchor-link');
  if (!anchors.length) return;
  const sections = anchors.map(a => $(a.getAttribute('href'))).filter(Boolean);
  const update = () => {
    let current = sections[0]?.id;
    sections.forEach(section => {
      if (window.scrollY + 130 >= section.offsetTop) current = section.id;
    });
    anchors.forEach(a => a.classList.toggle('active', a.getAttribute('href') === `#${current}`));
  };
  window.addEventListener('scroll', update);
  update();
}

async function renderBlogPage() {
  const app = $('#app');
  const { data: posts, error } = await sb
    .from('blog_posts')
    .select('*')
    .eq('published', true)
    .order('published_at', { ascending: false });

  const list = (error || !posts || !posts.length)
    ? '<div class="empty-state"><h3>No posts yet.</h3><p>Check back soon for stories from Hong Kong’s drinks scene.</p></div>'
    : posts.map(post => `
        <article class="card blog-card">
          ${post.cover_image ? `<a href="/blog-post?slug=${safe(post.slug || '')}" style="display:block;"><div class="card-media"><img src="${safe(post.cover_image)}" alt="${safe(post.title)}" loading="lazy" onerror="this.style.display='none'"></div></a>` : ''}
          <div class="card-body">
            <span class="card-kicker">${formatDate(post.published_at)}</span>
            <h3><a href="/blog-post?slug=${safe(post.slug || '')}">${safe(post.title)}</a></h3>
            ${post.excerpt ? `<p class="muted">${safe(post.excerpt)}</p>` : ''}
          </div>
          <div class="card-foot"><a class="btn btn-ghost btn-small" href="/blog-post?slug=${safe(post.slug || '')}">Read →</a></div>
        </article>
      `).join('');

  app.innerHTML = `
    <section class="section" style="padding-top:48px">
      <div class="container">
        <div class="section-head">
          <div><span class="eyebrow">From the cellar</span><h1>Blog</h1></div>
        </div>
        <p class="lead" style="margin-bottom:28px">Guides, neighbourhood notes, and tasting dispatches from Hong Kong.</p>
        <div class="grid grid-3">${list}</div>
      </div>
    </section>
  `;
}

async function renderBlogPostPage() {
  const app = $('#app');
  const slug = queryParam('slug') || '';
  let post = null;
  try {
    const { data, error } = await sb.from('blog_posts').select('*').eq('slug', slug).eq('published', true).limit(1);
    if (!error && data && data.length) post = data[0];
  } catch (e) { post = null; }

  if (!post) {
    app.innerHTML = '<section class="section"><div class="container"><div class="empty-state"><h3>Post not found.</h3><p class="muted">That story may have moved or been unpublished.</p><a class="btn btn-ghost" href="/blog" style="margin-top:16px;">← All posts</a></div></div></section>';
    return;
  }

  app.innerHTML = `
    <section class="section" style="padding-top:64px">
      <div class="container" style="max-width:760px;">
        <a class="btn btn-ghost btn-small" href="/blog">← All posts</a>
        <div style="margin-top:32px;">
          <span class="eyebrow">${formatDate(post.published_at)}</span>
          <h1 style="margin:14px 0 20px;">${safe(post.title)}</h1>
        </div>
        ${post.cover_image ? `<img src="${safe(post.cover_image)}" alt="${safe(post.title)}" style="width:100%;border-radius:8px;margin-bottom:28px;border:1px solid var(--border);">` : ''}
        <div class="blog-prose">${post.body}</div>
      </div>
    </section>
  `;
  // Blog bodies are admin-authored HTML by design (rich text), rendered as-is.
}

// ── Forum ─────────────────────────────────────────────────────────────────
// A board, not a blog: categories across the top, one dense row per thread with
// replies and the last responder, then a thread page of numbered posts.
function forumInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}
function forumAvatarTone(name) {
  const s = String(name || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 997;
  return ['a', 'b', 'c'][h % 3];
}
function forumCatLabel(key) {
  return { whisky: 'Whisky', wine: 'Wine', champagne: 'Champagne', sake: 'Sake', beer: 'Beer', general: 'Other' }[key] || 'Other';
}
function formatRelative(iso) {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (!t) return '';
  const mins = Math.floor(Math.max(0, Date.now() - t) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return mins + 'm ago';
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + 'h ago';
  const days = Math.floor(hrs / 24);
  if (days < 7) return days + 'd ago';
  return formatDate(iso);
}
const FORUM_CATEGORIES = [['all', 'All'], ['whisky', 'Whisky'], ['wine', 'Wine'], ['champagne', 'Champagne'], ['sake', 'Sake'], ['beer', 'Beer'], ['general', 'Other']];

async function renderForumPage() {
  const app = $('#app');
  const user = await dsAuth.getCurrentUser();
  const requested = (queryParam('category') || 'all').toLowerCase();
  const active = FORUM_CATEGORIES.some(c => c[0] === requested) ? requested : 'all';
  const threads = await forumListThreads(active);

  const tabs = FORUM_CATEGORIES.map(([key, label]) =>
    `<a class="forum-tab${key === active ? ' is-on' : ''}" href="/forum?category=${key}">${label}</a>`).join('');

  const rows = threads.map(t => {
    const last = t.reply_count ? (t.last_reply_by || t.author_name) : '';
    return `<a class="forum-trow" href="/forum-thread?id=${safe(t.id)}">
      <div class="forum-topic">
        <span class="forum-av ${forumAvatarTone(t.author_name)}">${safe(forumInitials(t.author_name))}</span>
        <div class="forum-topic-main">
          <div class="forum-ttitle">${t.pinned ? '<span class="forum-pin">Pinned</span>' : ''}<span class="forum-ttitle-text">${safe(t.title)}</span><span class="forum-tag">${safe(forumCatLabel(t.category))}</span></div>
          <div class="forum-sub">${safe(t.author_name)} · ${formatRelative(t.created_at)}</div>
        </div>
      </div>
      <div class="forum-replies"><strong>${t.reply_count}</strong><span>repl${t.reply_count === 1 ? 'y' : 'ies'}</span></div>
      <div class="forum-last">${last ? safe(last) : '<span class="muted">No replies yet</span>'}<em>${formatRelative(t.updated_at)}</em></div>
    </a>`;
  }).join('');

  app.innerHTML = `
    <section class="section" style="padding-top:56px">
      <div class="container" style="max-width:900px">
        <div class="section-head" style="align-items:flex-end">
          <div><span class="eyebrow">Community</span><h1>Forum</h1><p class="muted">Questions from the community, answered by suppliers and searchers.</p></div>
          ${user
            ? `<button class="btn btn-primary" type="button" id="forum-ask-toggle">Ask a question</button>`
            : `<a class="btn btn-ghost" href="/signin">Sign in to post</a>`}
        </div>

        <form id="forum-new-thread" class="panel forum-composer" style="display:none">
          <div class="forum-composer-row">
            <input class="input" id="forum-title" maxlength="160" placeholder="Ask a question (e.g. Who stocks Suntory Hakushu 12 in Hong Kong?)">
            <select class="select" id="forum-category">
              ${FORUM_CATEGORIES.filter(c => c[0] !== 'all').map(([k, l]) => `<option value="${k}"${k === 'general' ? ' selected' : ''}>${l}</option>`).join('')}
            </select>
          </div>
          <textarea class="input" id="forum-body" rows="4" maxlength="4000" placeholder="Details — what are you looking for, any budget or delivery constraints?"></textarea>
          <div class="forum-composer-foot">
            <button class="btn btn-primary" type="submit">Post question</button>
            <span id="forum-post-notice" class="muted"></span>
          </div>
        </form>

        <div class="forum-tabs">${tabs}</div>

        <div class="forum-table">
          <div class="forum-thead"><div>Topic</div><div>Replies</div><div>Last activity</div></div>
          ${rows || `<div class="forum-empty-row">${active === 'all' ? 'No questions yet — be the first to ask.' : 'Nothing in ' + safe(forumCatLabel(active)) + ' yet.'}</div>`}
        </div>
      </div>
    </section>`;

  if (!user) return;
  const composer = $('#forum-new-thread');
  const toggle = $('#forum-ask-toggle');
  // forum.html#ask arrives from the homepage "Ask a question" card: open the
  // composer straight away instead of making them find the button.
  const openComposer = () => {
    composer.style.display = 'block';
    if (toggle) toggle.textContent = 'Close';
    $('#forum-title').focus();
  };
  if (location.hash === '#ask') openComposer();
  if (toggle) {
    toggle.addEventListener('click', () => {
      const open = composer.style.display !== 'none';
      composer.style.display = open ? 'none' : 'block';
      toggle.textContent = open ? 'Ask a question' : 'Close';
      if (!open) $('#forum-title').focus();
    });
  }
  composer.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('#forum-title').value.trim();
    const body = $('#forum-body').value.trim();
    const category = $('#forum-category').value;
    const notice = $('#forum-post-notice');
    if (!title || !body) { notice.textContent = 'Please add a title and some detail.'; return; }
    const btn = composer.querySelector('button[type=submit]');
    btn.disabled = true;
    const res = await forumPost('create_thread', { title, body, category });
    btn.disabled = false;
    if (!res.ok) { notice.textContent = res.error || 'Could not post.'; return; }
    if (res.status === 'published' && res.item) { window.location.href = '/forum-thread?id=' + res.item.id; }
    else { notice.textContent = res.message || 'Submitted for review.'; composer.reset(); }
  });
}

async function renderForumThreadPage() {
  const app = $('#app');
  const id = queryParam('id') || '';
  const data = id ? await forumGetThread(id) : null;

  if (!data) {
    app.innerHTML = '<section class="section"><div class="container"><div class="empty-state"><h3>Question not found.</h3><p class="muted">It may have been removed.</p><a class="btn btn-ghost" href="/forum" style="margin-top:16px">← All questions</a></div></div></section>';
    return;
  }

  const { thread, replies } = data;
  const user = await dsAuth.getCurrentUser();
  const canRespond = user ? await forumCanRespond() : false;
  const isBusiness = user && (user.role === 'merchant' || user.role === 'venue');
  const lockedOut = isBusiness && !canRespond;
  const catLabel = forumCatLabel(thread.category);

  const posts = [
    { n: 1, name: thread.author_name, role: thread.author_role, at: thread.created_at, body: thread.body },
    ...replies.map((r, i) => ({ n: i + 2, name: r.author_name, role: r.author_role, at: r.created_at, body: r.body })),
  ].map(p => `
    <div class="forum-post">
      <span class="forum-av ${forumAvatarTone(p.name)}">${safe(forumInitials(p.name))}</span>
      <div class="forum-post-main">
        <div class="forum-post-head">
          <strong>${safe(p.name)}</strong>
          ${(p.role === 'merchant' || p.role === 'venue') ? '<span class="badge">Supplier</span>' : ''}
          <span class="forum-post-n">#${p.n} · ${formatRelative(p.at)}</span>
        </div>
        <p class="forum-post-body">${safe(p.body)}</p>
      </div>
    </div>`).join('');

  app.innerHTML = `
    <section class="section" style="padding-top:48px">
      <div class="container" style="max-width:900px">
        <div class="forum-crumb"><a href="/forum">Forum</a> / <a href="/forum?category=${safe(thread.category || 'general')}">${safe(catLabel)}</a></div>
        <h1 class="forum-thread-title">${safe(thread.title)}</h1>

        <div class="forum-posts">${posts}</div>

        <div class="panel forum-composer" style="margin-top:26px">
          ${!user
            ? `<div class="notice"><a href="/signin">Sign in</a> to reply.</div>`
            : lockedOut
              ? `<div class="notice"><strong>Replying is available on a paid plan.</strong> Starter listings can read the forum but can't respond. <a href="/pricing">Upgrade to reply →</a></div>`
              : `<form id="forum-reply-form">
                  <textarea class="input" id="forum-reply-body" rows="3" maxlength="4000" placeholder="Write a reply…"></textarea>
                  <div class="forum-composer-foot">
                    <button class="btn btn-primary" type="submit">Reply</button>
                    <span id="forum-reply-notice" class="muted"></span>
                  </div>
                </form>`}
        </div>
      </div>
    </section>`;

  if (user && canRespond) {
    $('#forum-reply-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = $('#forum-reply-body').value.trim();
      if (!body) return;
      const notice = $('#forum-reply-notice');
      const btn = $('#forum-reply-form button[type=submit]');
      btn.disabled = true;
      const res = await forumPost('create_reply', { threadId: id, body });
      btn.disabled = false;
      if (!res.ok) { notice.textContent = res.error || 'Could not reply.'; return; }
      if (res.status === 'published') { window.location.reload(); }
      else { notice.textContent = res.message || 'Submitted for review.'; $('#forum-reply-body').value = ''; }
    });
  }
}

async function renderBlogAdminPage() {
  const app = $('#app');
  const user = await dsAuth.getCurrentUser();
  if (!user) { window.location.href = '/signin'; return; }

  const { data: posts, error } = await sb
    .from('blog_posts')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(200);

  const rows = (posts || []).map(post => `
    <div class="admin-row">
      <div>
        <strong>${post.title}</strong>
        <span class="muted" style="margin-left:10px">${post.published ? '✓ Published' : 'Draft'}</span>
      </div>
      <div class="inline-actions">
        <button class="btn btn-ghost btn-small" type="button" data-blog-edit="${post.id}">Edit</button>
        <button class="btn btn-ghost btn-small" type="button" data-blog-toggle-status="${post.id}">${post.published ? 'Unpublish' : 'Publish'}</button>
        <button class="btn btn-ghost btn-small" type="button" data-blog-delete="${post.id}">Delete</button>
      </div>
    </div>
  `).join('');

  app.innerHTML = `
    <section class="section" style="padding-top:48px">
      <div class="container">
        <div class="section-head">
          <div><span class="eyebrow">Content</span><h1>Blog admin</h1></div>
        </div>
        <div class="panel" style="margin-bottom:24px">
          <h3 style="margin-bottom:12px">New post</h3>
          <div class="grid grid-2">
            <input class="input" id="blog-title" placeholder="Title">
            <input class="input" id="blog-excerpt" placeholder="Short excerpt">
          </div>
          <textarea class="input" id="blog-body" rows="6" placeholder="Full post body (plain text or basic HTML)" style="margin-top:12px"></textarea>
          <div class="inline-actions" style="margin-top:12px">
            <button class="btn btn-primary btn-small" type="button" id="blog-create">Create draft</button>
          </div>
          <p class="muted" style="margin-top:10px" id="blog-admin-notice"></p>
        </div>
        <div class="list-panel">
          <div class="table-head"><div>Post</div><div style="text-align:right">Actions</div></div>
          <div id="blog-admin-list">${rows || '<div class="empty-state"><h3>No posts yet.</h3></div>'}</div>
        </div>
      </div>
    </section>
  `;

  const rowAction = async (id, action) => {
    const notice = $('#blog-admin-notice', app);
    try {
      if (action === 'delete') {
        await sb.from('blog_posts').delete().eq('id', id);
      } else if (action === 'publish' || action === 'unpublish') {
        const published = action === 'publish';
        const { error } = await sb.from('blog_posts').update({
          published,
          published_at: published ? new Date().toISOString() : null
        }).eq('id', id);
        if (error) throw error;
      }
      renderBlogAdminPage();
    } catch (e) {
      if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2">Failed: ${e.message}</div>`;
    }
  };

  $('#blog-create')?.addEventListener('click', async () => {
    const title = ($('#blog-title')?.value || '').trim();
    const excerpt = ($('#blog-excerpt')?.value || '').trim();
    const body = ($('#blog-body')?.value || '').trim();
    const notice = $('#blog-admin-notice', app);
    if (!title || !body) { if (notice) notice.innerHTML = '<div class="notice">Title and body are required.</div>'; return; }
    try {
      const { error } = await sb.from('blog_posts').insert({
        title,
        slug: slugify(title),
        excerpt,
        body,
        published: false
      });
      if (error) throw error;
      renderBlogAdminPage();
    } catch (e) {
      if (notice) notice.innerHTML = `<div class="notice" style="background:rgba(255,46,126,.08);border-color:rgba(255,46,126,.18);color:#ffd0e2">Failed: ${e.message}</div>`;
    }
  });

  $$('[data-blog-delete]', app).forEach(btn => btn.addEventListener('click', () => rowAction(btn.dataset.blogDelete, 'delete')));
  $$('[data-blog-toggle-status]', app).forEach(btn => btn.addEventListener('click', () => rowAction(btn.dataset.blogToggleStatus, btn.dataset.blogToggleStatus === 'true' ? 'unpublish' : 'publish')));
}

// ── 404 ─────────────────────────────────────────────────────────────────────
// Vercel's built-in 404 was an unbranded white page that leaked an internal
// request id ("hkg1::qhhl2-…", different on every request) and offered visitors
// "View documentation" and "Copy debug prompt". This is the site's own page.
// Vercel serves /404.html with a 404 status for any unmatched path, so the
// status code stays honest while the page belongs to the brand.
function renderNotFoundPage() {
  const app = $('#app');
  const priorQuery = queryParam('q') || '';
  app.innerHTML = `
    <section class="section">
      <div class="container">
        <div class="section-head section-head-single">
          <div>
            <span class="eyebrow">404 · Page not found</span>
            <h1>That page isn’t here.</h1>
            <p class="lead">The link may be out of date, or the listing may have been removed. Everything worth finding is one tap away.</p>
          </div>
        </div>

        <div class="panel" style="margin-bottom:24px;">
          <span class="eyebrow">Search instead</span>
          <div class="search-box" style="margin-top:14px;">
            <input class="input" id="notfound-query" type="search" placeholder="Search Nikka From The Barrel, Pommery Brut, Château Margaux..." value="${safe(priorQuery)}" aria-label="Search DrinkSearcher" />
            <button class="btn btn-primary" id="notfound-search" type="button">Search</button>
          </div>
        </div>

        <div class="grid grid-3">
          <a class="panel" href="/drinks"><span class="eyebrow">Browse</span><h3 style="margin:10px 0 6px;">Drinks</h3><p class="muted" style="margin:0;">Compare bottles in stock across Hong Kong.</p></a>
          ${dsFeature('venues') ? `<a class="panel" href="/bars-restaurants"><span class="eyebrow">Browse</span><h3 style="margin:10px 0 6px;">Bars &amp; restaurants</h3><p class="muted" style="margin:0;">Find somewhere worth going tonight.</p></a>` : ''}
          ${dsFeature('events') ? `<a class="panel" href="/events"><span class="eyebrow">Browse</span><h3 style="margin:10px 0 6px;">Events</h3><p class="muted" style="margin:0;">Tastings, guest shifts and launches.</p></a>` : ''}
        </div>

        <div class="inline-actions" style="margin-top:28px;">
          <a class="btn btn-primary" href="/">Back to home</a>
          <a class="btn btn-ghost" href="/pricing">Pricing</a>
          <a class="btn btn-ghost" href="/suppliers">Suppliers</a>
        </div>
      </div>
    </section>`;

  const input = $('#notfound-query');
  const searchBtn = $('#notfound-search');
  const go = () => {
    const term = (input && input.value ? input.value : '').trim();
    location.href = '/drinks.html' + (term ? '?q=' + encodeURIComponent(term) : '');
  };
  if (searchBtn) searchBtn.addEventListener('click', go);
  if (input) input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
}

// Pages whose content comes from the query string (?slug=, ?name=, ?id=) share
// one HTML file, so they cannot carry a static canonical. Point each of them at
// its own identifying parameters and drop everything else, so tracking tags and
// filter combinations do not turn one product or supplier into several URLs.
function applyRuntimeCanonical() {
  const KEEP = ['slug', 'name', 'id'];
  const params = new URLSearchParams(window.location.search);
  const kept = new URLSearchParams();
  KEEP.forEach(key => {
    const value = params.get(key);
    if (value) kept.set(key, value);
  });
  const path = window.location.pathname.replace(/\.html$/, '') || '/';
  const query = kept.toString();
  const href = `https://drinksearcher.net${path}${query ? '?' + query : ''}`;
  let link = document.head.querySelector('link[rel="canonical"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'canonical';
    document.head.appendChild(link);
  }
  link.setAttribute('href', href);
}

document.addEventListener('DOMContentLoaded', async () => {
  applyRuntimeCanonical();
  await hydrateCurrentUser();
  await hydrateSavedItems();
  const page = document.body.dataset.page;
  const activeMap = {
    home: 'Home',
    venues: 'Bars & Restaurants',
    suppliers: 'Suppliers',
    drinks: 'Drinks',
    blog: 'Blog',
    events: 'Events',
    pricing: 'Pricing',
    lead: '',
    dashboard: '',
    admin: '',
    signin: '',
    signup: '',
    account: '',
    'venue-profile': 'Bars & Restaurants',
    'supplier-profile': 'Suppliers'
  };
  // Venues and events are switched off while the site is drinks-first
  // (assets/js/features.js). Redirect before any chrome renders, so a stale
  // bookmark never paints an empty page. vercel.json 301s the same URLs.
  if ((page === 'venues' && !dsFeature('venues'))
      || (page === 'events' && !dsFeature('events'))
      || (page === 'venue-profile' && !dsFeature('venues'))) {
    location.replace('/drinks');
    return;
  }
  setupChrome(activeMap[page] || '');
  const premiumMainPages = ['home', 'venues', 'suppliers', 'drinks', 'events'];
  if (premiumMainPages.includes(page) && window.DrinkSearcherPremium) {
    window.DrinkSearcherPremium.renderMain(page);
  } else {
    if (page === 'home') await renderHomepage();
    if (page === 'venues') await renderVenueDirectory();
    if (page === 'suppliers') await renderSupplierDirectory();
    if (page === 'drinks') await renderDrinksPage();
    if (page === 'events') await renderEventsPage();
  }
  if (page === 'product') await renderBottleDetail();
  if (page === 'pricing') renderPricingPage();
  // Lead/business-onboarding page MUST use the Supabase-backed flow. premium.js
  // previously "handled" it with a localStorage-only wizard that never created
  // an auth account — leaving suppliers unable to sign in. Always render the
  // real lead-capture form (creates account + submits lead to Supabase).
  if (page === 'lead') renderLeadCapturePage();
  if (page === 'dashboard') await renderBusinessDashboardPage();
  if (page === 'admin') await renderAdminDashboardPage();
  if (page === 'venue-profile') await renderVenueProfile();
  if (page === 'supplier-profile') await renderSupplierProfile();
  if (page === 'signin') await renderSignInPage();
  if (page === 'signup') await renderSignUpPage();
  if (page === 'blog') await renderBlogPage();
  if (page === 'notfound') renderNotFoundPage();
  if (page === 'searcher-account') await renderAccountPage();
  if (page === 'blog-post') await renderBlogPostPage();
  if (page === 'account') await renderAccountPage();
  if (page === 'forum') await renderForumPage();
  if (page === 'forum-thread') await renderForumThreadPage();
  setupAnchorSpy();
  syncSaveButtons();
});