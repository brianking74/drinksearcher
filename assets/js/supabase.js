// supabase.js — drinksearcher.net Supabase client
const SUPABASE_URL = 'https://kktlbznmhxaortogqspy.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtrdGxiem5taHhhb3J0b2dxc3B5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODEwMjYxMjMsImV4cCI6MjA5NjYwMjEyM30.D3YsBSQFYZApG2EC7iYBWFHeDqaJx_fz6mfeuzngOFM';

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { detectSessionInUrl: false } });

// ============================================================
// TURNSTILE CAPTCHA — bot protection for the auth forms
// ============================================================
const TURNSTILE_SITEKEY = '0x4AAAAAAEdYgcSUBRj7PFdK';
function onTurnstileVerify(token) { window.__dsCaptchaToken = token; }
function getCaptchaToken() {
  try {
    if (window.turnstile && typeof window.turnstile.getResponse === 'function') {
      const t = window.turnstile.getResponse();
      if (t) return t;
    }
  } catch (e) { /* noop */ }
  return window.__dsCaptchaToken || '';
}
function mountTurnstile(scope) {
  const el = (scope && typeof scope.querySelector === 'function') ? scope.querySelector('.turnstile-mount') : null;
  if (!el || el.dataset.tsRendered) return;
  if (window.turnstile && typeof window.turnstile.render === 'function') {
    el.dataset.tsRendered = '1';
    window.turnstile.render(el, {
      sitekey: TURNSTILE_SITEKEY,
      callback: onTurnstileVerify,
      'expired-callback': function () { window.__dsCaptchaToken = ''; },
      'error-callback': function () { window.__dsCaptchaToken = ''; }
    });
  } else {
    setTimeout(function () { mountTurnstile(scope); }, 250);
  }
}

// Turnstile tokens are single-use and short-lived. After a submit attempt —
// success or failure — the token is consumed/expired, so the widget must be
// reset to mint a fresh token. Without this, a retry reuses the old token and
// Supabase rejects it with "timeout-or-duplicate".
function resetTurnstile() {
  window.__dsCaptchaToken = '';
  try {
    if (window.turnstile && typeof window.turnstile.reset === 'function') {
      window.turnstile.reset();
    }
  } catch (e) { /* noop */ }
}

// ============================================================
// AUTH HELPERS
// ============================================================

async function getSession() {
  const { data } = await sb.auth.getSession();
  return data.session;
}

async function getCurrentUser() {
  const session = await getSession();
  return session ? session.user : null;
}

async function getUserProfile() {
  const user = await getCurrentUser();
  if (!user) return null;
  const { data } = await sb.from('profiles').select('*').eq('id', user.id).single();
  return data;
}

function onAuthChange(callback) {
  sb.auth.onAuthStateChange((event, session) => {
    callback(event, session ? session.user : null);
  });
}

// --- Utility ---
function slugify(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// ============================================================
// DATA HELPERS
// ============================================================

// --- Drinks ---
// Reads the approved catalogue straight from Supabase so admin edits are
// reflected on the public site immediately. Falls back to the bundled
// drinksInventory only if Supabase returns nothing.
async function fetchDrinks(filters = {}) {
  try {
    const [{ data, error }, { data: supRows }] = await Promise.all([
      sb.from('drinks').select('*').eq('status', 'approved').order('name').limit(2000),
      sb.from('suppliers').select('name, area')
    ]);
    const areaByName = new Map((supRows || []).map(s => [s.name, s.area || '']));
    if (!error && Array.isArray(data) && data.length) {
      // Dead links never reach the UI (migration 081). Filtering here rather
      // than in .neq() on purpose: check_status is NULL on every unverified
      // row, and PostgREST's neq drops NULLs, which would empty the catalogue.
      const live = data.filter(r => r.check_status !== 'dead');
      // Dedupe by name — prefer the row with a Cloudinary image.
      const byName = new Map();
      live.forEach(r => {
        if (!r.name) return;
        const prev = byName.get(r.name);
        const isCloud = (r.image || '').includes('res.cloudinary.com');
        const prevCloud = prev && (prev.image || '').includes('res.cloudinary.com');
        if (!prev || (isCloud && !prevCloud)) byName.set(r.name, r);
      });
      let rows = Array.from(byName.values()).map(r => ({
        name: r.name,
        slug: r.slug || slugify(r.name),
        supplier: r.supplier_name || '',
        supplierSlug: slugify(r.supplier_name || ''),
        area: areaByName.get(r.supplier_name) || '',
        type: r.type || '',
        price: r.price || '—',
        image: r.image || '',
        tier: r.tier || 'standard',
        buy: r.buy_url || '',
        description: r.description || '',
        origin: r.origin || '',
        abv: r.abv || '',
        varietal: r.varietal || ''
      }));
      if (filters.search) {
        const q = String(filters.search).toLowerCase();
        rows = rows.filter(d => [d.name, d.supplier, d.type].some(v => String(v || '').toLowerCase().includes(q)));
      }
      if (filters.area && filters.area !== 'all') rows = rows.filter(d => d.area === filters.area);
      return rows;
    }
  } catch { /* fall through to empty result */ }

  return [];
}

// --- Suppliers ---
async function fetchSuppliers() {
  try {
    const { data, error } = await sb.from('suppliers').select('*').order('name').limit(1000);
    if (!error && Array.isArray(data) && data.length) {
      const mapRow = s => ({ slug: s.slug, name: s.name, area: s.area || '', phone: s.phone || '', specialty: s.specialty || '', tier: s.tier, image: s.image || '', website: s.website || '', summary: s.summary || '', claimed: !!s.user_id, deliveryTime: s.delivery_time || '', minOrder: s.min_order || '' });
      return {
        enhanced: data.filter(s => s.tier === 'enhanced').map(mapRow),
        featured: data.filter(s => s.tier === 'featured').map(mapRow),
        standard: data.filter(s => s.tier === 'standard').map(mapRow)
      };
    }
  } catch { /* fall through */ }
  return typeof supplierListings !== 'undefined'
    ? { enhanced: supplierListings.enhanced.slice(), featured: supplierListings.featured.slice(), standard: supplierListings.standard.slice() }
    : { enhanced: [], featured: [], standard: [] };
}

// --- Venues ---
async function fetchVenues() {
  // Switched off while the site is drinks-first (assets/js/features.js). Returning
  // an empty set means a call site that forgets to check the flag still paints
  // nothing, instead of resurrecting a hidden section.
  if (!dsFeature('venues')) return { enhanced: [], featured: [], standard: [] };
  try {
    const { data, error } = await sb.from('venues').select('*').order('name').limit(1000);
    if (!error && Array.isArray(data) && data.length) {
      const mapRow = v => ({ slug: v.slug, name: v.name, area: v.area || '', phone: v.phone || '', cuisine: v.cuisine || '', price: v.price || '', rating: v.rating || '', booking: v.booking || '', specialty: v.specialty || '', image: v.image || '', website: v.website || '', claimed: !!v.user_id });
      return {
        enhanced: data.filter(v => v.tier === 'enhanced').map(mapRow),
        featured: data.filter(v => v.tier === 'featured').map(mapRow),
        standard: data.filter(v => v.tier === 'standard').map(mapRow)
      };
    }
  } catch { /* fall through */ }
  return typeof venueListings !== 'undefined'
    ? { enhanced: venueListings.enhanced.slice(), featured: venueListings.featured.slice(), standard: venueListings.standard.slice() }
    : { enhanced: [], featured: [], standard: [] };
}

// --- Events ---
async function fetchEvents() {
  // Off with the venue side. It also removed a quiet problem: with the events
  // table empty this fell back to the bundled seed events, so the calendar was
  // advertising events that did not exist.
  if (!dsFeature('events')) return [];
  try {
    const today = new Date().toISOString().slice(0, 10);
    const { data, error } = await sb.from('events').select('*').eq('status', 'approved').gte('date', today).order('date', { ascending: true }).limit(200);
    if (error) throw error;
    const rows = (data || []).map(e => ({ id: e.id, name: e.name, venue: e.venue || '', area: e.area || '', date: e.date || '', time: e.time || '', price: e.price || '', type: e.type || '', image: e.image || '', url: e.url || '' }));
    // Fall back to the bundled seed events when the calendar is EMPTY too,
    // not just on error — an empty public events page reads as broken.
    if (rows.length) return rows;
  } catch { /* fall through */ }
  return typeof eventsData !== 'undefined' ? eventsData.slice() : [];
}

// --- Supplier Dashboard ---
async function fetchMyDrinks() {
  const user = await getCurrentUser();
  if (!user) return [];
  const { data } = await sb.from('drinks').select('*').eq('submitted_by', user.id).order('created_at', { ascending: false });
  return data || [];
}

async function submitDrink(drink) {
  const user = await getCurrentUser();
  if (!user) throw new Error('Not signed in');
  // Friendly pre-check before the DB trigger rejects it
  const limit = await getMyListingLimit();
  const count = await countMyListings();
  if (count >= limit) {
    throw new Error(`You have reached your free listing limit (${limit} products). Upgrade to Enhanced to list more.`);
  }
  // Prevent duplicate by checking existing name
  const { data: existing } = await sb.from('drinks').select('id,name,supplier_name').eq('name', drink.name).limit(1);
  if (existing && existing.length > 0) {
    throw new Error('A product with this name already exists (submitted by ' + existing[0].supplier_name + '). Use the existing listing and add your supplier to it.');
  }
  const { data, error } = await sb.from('drinks').insert({ ...drink, submitted_by: user.id, status: 'pending' }).select().single();
  if (error) throw error;
  return data;
}

async function updateDrink(id, updates) {
  const { data, error } = await sb.from('drinks').update(updates).eq('id', id).select().single();
  if (error) throw error;
  return data;
}

async function deleteDrink(id) {
  const { error } = await sb.from('drinks').delete().eq('id', id);
  if (error) throw error;
}

// --- Admin ---
async function fetchAllDrinks() {
  const { data } = await sb.from('drinks').select('*').order('created_at', { ascending: false });
  return data || [];
}

async function approveDrink(id) {
  return updateDrink(id, { status: 'approved' });
}

async function rejectDrink(id) {
  return updateDrink(id, { status: 'rejected' });
}

// --- Admin: Events moderation ---
async function fetchAllEvents() {
  const { data, error } = await sb.from('events').select('*').order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

async function approveEvent(id) {
  return updateEvent(id, { status: 'approved' });
}

async function rejectEvent(id) {
  return updateEvent(id, { status: 'rejected' });
}

// --- Admin: Leads ---
async function fetchAllLeads() {
  const { data, error } = await sb.from('leads').select('*').order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

async function updateLeadStatus(id, status) {
  const { data, error } = await sb.from('leads').update({ status }).eq('id', id).select().single();
  if (error) throw error;
  return data;
}

// Provisions a business from an approved lead: creates the supplier/venue row,
// flips the profile role, issues the starter subscription, and marks the lead
// approved — all server-side (SECURITY DEFINER, admin-gated).
async function provisionBusiness(leadId) {
  const { data, error } = await sb.rpc('provision_business', { p_lead_id: leadId });
  if (error) throw error;
  return data;
}

// --- Business profile sync (dashboard "Listing controls") ---
// Fetches the signed-in user's own business profile from Supabase so the
// dashboard hydrates from the server (survives device changes, feeds the
// live directory listing). Includes the user's latest lead (their signup /
// onboarding application) as a fallback source, because before admin
// provisioning the business fields live only on the lead.
async function fetchMyBusiness() {
  const user = await getCurrentUser();
  if (!user) return null;
  const [p, s, v] = await Promise.all([
    sb.from('profiles').select('business_name,phone,area,website,name').eq('id', user.id).single(),
    sb.from('suppliers').select('*').eq('user_id', user.id).limit(1),
    sb.from('venues').select('*').eq('user_id', user.id).limit(1)
  ]);
  let lead = null;
  const l1 = await sb.from('leads').select('*').eq('account_email', user.email).order('created_at', { ascending: false }).limit(1);
  if (l1.data && l1.data.length) lead = l1.data[0];
  else {
    const l2 = await sb.from('leads').select('*').eq('email', user.email).order('created_at', { ascending: false }).limit(1);
    if (l2.data && l2.data.length) lead = l2.data[0];
  }
  return {
    profile: p.data || null,
    supplier: (s.data && s.data[0]) || null,
    venue: (v.data && v.data[0]) || null,
    lead
  };
}

// Upserts the user's business profile + directory listing server-side.
// Caller is inherently scoped to their own rows (auth.uid()).
async function saveBusinessProfile(payload) {
  const { data, error } = await sb.rpc('save_business_profile', {
    p_listing_type: payload.listingType,
    p_business_name: payload.businessName || '',
    p_phone: payload.phone || '',
    p_area: payload.area || '',
    p_website: payload.website || '',
    p_notes: payload.notes || '',
    p_instagram: payload.instagram || '',
    p_image: payload.image || '',
    p_hero_image: payload.heroImage || '',
    p_delivery_time: payload.deliveryTime || '',
    p_min_order: payload.minOrder || '',
    p_contact_name: payload.contactName || ''
  });
  if (error) throw error;
  return data;
}

// --- Subscriptions / Entitlements ---
async function fetchMySubscription() {
  const user = await getCurrentUser();
  if (!user) return null;
  const { data, error } = await sb.from('subscriptions').select('*').eq('user_id', user.id).order('created_at', { ascending: false }).limit(1);
  if (error || !data || !data.length) return null;
  return data[0];
}

async function getMyListingLimit() {
  const sub = await fetchMySubscription();
  if (!sub) return 10; // free tier default
  return (sub.listing_limit === null || sub.listing_limit === undefined) ? (window.dsFreeListingLimit ? window.dsFreeListingLimit() : 25) : sub.listing_limit;
}

async function countMyListings() {
  const user = await getCurrentUser();
  if (!user) return 0;
  const { count, error } = await sb.from('drinks').select('id', { count: 'exact', head: true }).eq('submitted_by', user.id).neq('status', 'rejected');
  if (error) return 0;
  return count || 0;
}

// --- Saved Items ---
// (Single definition — a previous duplicate was removed. This version maps
// rows to the display shape the UI expects and handles errors.)

async function addSavedItem(item) {
  const user = await getCurrentUser();
  if (!user) throw new Error('Not signed in');
  const kind = item.kind || item.type || 'drink';
  const { error } = await sb.from('saved_items').upsert(
    { user_id: user.id, item_type: kind, item_id: item.id, name: item.name || '', href: item.href || '' },
    { onConflict: 'user_id,item_type,item_id' }
  );
  if (error) throw error;
}

async function removeSavedItem(itemId) {
  const user = await getCurrentUser();
  if (!user) throw new Error('Not signed in');
  const { error } = await sb.from('saved_items').delete().eq('user_id', user.id).eq('item_id', itemId);
  if (error) throw error;
}

async function fetchSavedItems() {
  const user = await getCurrentUser();
  if (!user) return [];
  const { data, error } = await sb.from('saved_items').select('*').eq('user_id', user.id).order('created_at', { ascending: false });
  if (error) throw error;
  return (data || []).map(r => ({ id: r.item_id, kind: r.item_type, name: r.name, href: r.href }));
}

// --- Alerts (price / stock) ---
async function fetchAlerts() {
  const user = await getCurrentUser();
  if (!user) return [];
  const { data, error } = await sb.from('alerts').select('*').eq('user_id', user.id);
  if (error) throw error;
  return data || [];
}

async function toggleAlert(itemName, kind) {
  const user = await getCurrentUser();
  if (!user) throw new Error('Sign in to set alerts.');
  const { data: existing } = await sb.from('alerts').select('id').eq('user_id', user.id).eq('item_name', itemName).eq('kind', kind).limit(1);
  if (existing && existing.length) {
    await sb.from('alerts').delete().eq('id', existing[0].id);
    return { active: false };
  }
  await sb.from('alerts').insert({ user_id: user.id, item_name: itemName, kind });
  return { active: true };
}

// --- Subscriptions (admin) ---
async function fetchSubscriptions() {
  // profiles has no email column — it carries name + business_name. Asking for
  // email made the whole embed fail ("column profiles_1.email does not exist"),
  // which is why the admin Plan management panel always showed an error.
  const { data, error } = await sb.from('subscriptions').select('*, profiles!subscriptions_user_id_fkey(name, business_name)').order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

// --- Click Tracking ---
async function trackClick(drinkId, drinkName, supplier) {
  const user = await getCurrentUser();
  const { error } = await sb.from('click_events').insert({
    drink_id: drinkId,
    drink_name: drinkName,
    supplier: supplier,
    user_id: user ? user.id : null
  });
  if (error) console.error('trackClick error:', error);
  // Also increment click count on the drink
  if (drinkId) {
    sb.rpc('increment_clicks', { drink_id: drinkId });
  }
}

// ============================================================
// BOTTLE DETAIL PAGE — queries for the canonical bottle page
// ============================================================

async function fetchDrinkByName(name) {
  const { data, error } = await sb.from('drinks').select('*').ilike('name', name).eq('status', 'approved').order('price', { ascending: true });
  if (error || !data || !data.length) return null;
  // Dead links never render (migration 081). The caller sorts numerically.
  const live = data.filter(r => r.check_status !== 'dead');
  if (!live.length) return null;
  return live; // Returns ALL live supplier rows for this drink
}

async function fetchDrinksBySlug(slug) {
  // The authoritative lookup: every bottle has a slug column (migration 102).
  // Name-matching below cannot resolve accented bottles (Château, Rosé), so the
  // slug is tried first and the name heuristics are only a fallback.
  const clean = decodeURIComponent(String(slug || '')).trim().toLowerCase();
  if (!clean) return null;
  const { data, error } = await sb.from('drinks').select('*').eq('slug', clean).eq('status', 'approved');
  if (error || !data || !data.length) return null;
  const live = data.filter(r => r.check_status !== 'dead');
  return live.length ? live : null;
}

async function fetchDrinkByNameSlug(slug) {
  // Decode URL-encoded slug and try exact name match
  const name = decodeURIComponent(String(slug || '')).replace(/-/g, ' ').trim();
  // Try exact match first
  let { data } = await sb.from('drinks').select('*').eq('status', 'approved').ilike('name', name).single();
  if (data) return data;
  // Fallback: word-by-word matching handles apostrophes and special chars
  const cleaned = name.replace(/\s+/g, ' ');
  let { data: d2 } = await sb.from('drinks').select('*').eq('status', 'approved').ilike('name', `%${cleaned}%`).limit(1);
  if (d2 && d2.length) return d2[0];
  // Final fallback: split into words and join with % wildcards
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length > 1) {
    const pattern = words.join('%');
    const { data: d3 } = await sb.from('drinks').select('*').eq('status', 'approved').ilike('name', `%${pattern}%`).limit(1);
    if (d3 && d3.length) return d3[0];
  }
  return null;
}

async function fetchVenuesForDrink(drinkId) {
  if (!dsFeature('venues')) return [];
  const { data, error } = await sb
    .from('venue_drinks')
    .select('venue_id, verified, venues!inner(id, slug, name, area, phone, cuisine, rating, booking, specialty, image, website, tier)')
    .eq('drink_id', drinkId);
  if (error) { console.error('fetchVenuesForDrink error:', error); return []; }
  return (data || []).map(row => ({
    ...row.venues,
    verified: row.verified
  }));
}

async function fetchReviewsForItem(itemType, itemId) {
  const column = itemType === 'drink' ? 'drink_id' : 'venue_id';
  const { data, error } = await sb
    .from('reviews')
    .select('id, content, rating, created_at, profiles!inner(name)')
    .eq(column, itemId)
    .eq('status', 'approved')
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) { console.error('fetchReviewsForItem error:', error); return []; }
  return (data || []).map(r => ({
    id: r.id,
    content: r.content,
    rating: r.rating,
    createdAt: r.created_at,
    author: (r.profiles && r.profiles.name) || 'Anonymous'
  }));
}

async function submitReview(reviewData) {
  const user = await getCurrentUser();
  if (!user) throw new Error('Not signed in');
  const { data, error } = await sb.from('reviews').insert({
    user_id: user.id,
    drink_id: reviewData.drinkId || null,
    venue_id: reviewData.venueId || null,
    content: reviewData.content,
    rating: reviewData.rating || null,
    status: 'pending'
  }).select().single();
  if (error) throw error;
  return data;
}

// --- Leads ---
async function submitLead(lead) {
  // Submissions go through the submit-lead Edge Function, which verifies the
  // Turnstile captcha server-side before inserting (direct anon inserts
  // bypassed the client-side captcha check).
  const captchaToken = getCaptchaToken();
  const res = await fetch(`${SUPABASE_URL}/functions/v1/submit-lead`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_ANON_KEY },
    body: JSON.stringify({
      captchaToken,
      accountEmail: lead.accountEmail || '',
      listingType: lead.listingType || '',
      businessName: lead.businessName || '',
      contactName: lead.contactName || '',
      email: lead.email || '',
      phone: lead.phone || '',
      district: lead.district || '',
      website: lead.website || '',
      notes: lead.notes || '',
      source: lead.source || '',
      claimedSlug: lead.claimedSlug || ''
    })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Submission failed (HTTP ${res.status})`);
  return body.lead;
}

async function fetchMyLeads(email) {
  const { data, error } = await sb.from('leads').select('*').eq('email', email).order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

// --- Ecommerce scan (website import) ---
async function queueScan(payload) {
  const { data: sessionData } = await sb.auth.getSession();
  const token = sessionData && sessionData.session ? sessionData.session.access_token : '';
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/queue_scan`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_ANON_KEY,
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({
      p_site_url: payload.siteUrl || '',
      p_platform: payload.platform || 'auto',
      p_notes: payload.notes || ''
    })
  });
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json()).message || ''; } catch { try { msg = await res.text(); } catch {} }
    throw new Error(msg || `Scan queue failed (HTTP ${res.status})`);
  }
  return await res.json();
}

async function invokeScan(jobId) {
  const { data: sessionData } = await sb.auth.getSession();
  const token = (sessionData && sessionData.session && sessionData.session.access_token) || SUPABASE_ANON_KEY;
  const res = await fetch(`${SUPABASE_URL}/functions/v1/scan-catalog`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({ job_id: jobId })
  });
  if (!res.ok) {
    let msg = '';
    try { const j = await res.json(); msg = j.message || j.error || JSON.stringify(j); }
    catch { try { msg = await res.text(); } catch {} }
    throw new Error(msg || `Scan failed (HTTP ${res.status})`);
  }
  return await res.json();
}

async function fetchScanJobs() {
  const { data, error } = await sb.from('scan_jobs').select('*').order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

// Fetch + upload a product page's primary image (og:image) via the
// fetch-product-image Edge Function. Returns the managed Cloudinary URL.
async function fetchProductImage(productUrl) {
  const { data: sessionData } = await sb.auth.getSession();
  const token = (sessionData && sessionData.session && sessionData.session.access_token) || SUPABASE_ANON_KEY;
  const res = await fetch(`${SUPABASE_URL}/functions/v1/fetch-product-image`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({ url: productUrl })
  });
  if (!res.ok) {
    let msg = '';
    try { const j = await res.json(); msg = j.message || j.error || JSON.stringify(j); }
    catch { try { msg = await res.text(); } catch {} }
    throw new Error(msg || `Image fetch failed (HTTP ${res.status})`);
  }
  return await res.json();
}

// --- Events (business dashboard + admin) ---
async function insertEvent(ev, status) {
  const user = await getCurrentUser();
  if (!user) throw new Error('Not signed in');
  const { data, error } = await sb.from('events').insert({
    name: ev.name,
    venue: ev.venue || '',
    area: ev.area || '',
    event_date: ev.event_date || '',
    date: ev.date || null,
    time: ev.time || '',
    price: ev.price || '',
    type: ev.type || '',
    image: ev.image || '',
    url: ev.url || '',
    submitted_by: user.id,
    status
  }).select().single();
  if (error) throw error;
  return data;
}
async function submitEvent(ev) { return insertEvent(ev, 'pending'); }
async function adminAddEvent(ev) { return insertEvent(ev, 'approved'); }

async function fetchMyEvents() {
  const user = await getCurrentUser();
  if (!user) return [];
  const { data, error } = await sb.from('events').select('*').eq('submitted_by', user.id).order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

async function updateEvent(id, updates) {
  const { data, error } = await sb.from('events').update(updates).eq('id', id).select().single();
  if (error) throw error;
  return data;
}

async function deleteEvent(id) {
  const { error } = await sb.from('events').delete().eq('id', id);
  if (error) throw error;
}

console.log('[supabase] Client initialized');

// ============================================================
// AUTH WRAPPER — matches the old 'storage' API shape
// ============================================================
const dsAuth = {
  async getCurrentUser() {
    const session = await getSession();
    if (!session) return null;
    try {
      const { data: profile } = await sb.from('profiles').select('*').eq('id', session.user.id).single();
      return {
        name: (profile && profile.name) || '',
        email: session.user.email,
        role: (profile && profile.role) || 'searcher',
        id: session.user.id,
        city: (session.user.user_metadata && session.user.user_metadata.city) || '',
        createdAt: (profile && profile.created_at) || null
      };
    } catch (e) {
      // Auth user exists but no profile yet — still return usable user object
      return {
        name: '',
        email: session.user.email,
        role: 'searcher',
        id: session.user.id,
        city: (session.user.user_metadata && session.user.user_metadata.city) || '',
        createdAt: null
      };
    }
  },

  async signUp(data) {
    try {
      const email = String(data.email || '').trim().toLowerCase();
      const options = { data: { name: String(data.name || '').trim(), role: data.role || 'searcher', city: String(data.city || '').trim() } };
      if (data.captchaToken) options.captchaToken = data.captchaToken;
      const { data: authData, error } = await sb.auth.signUp({
        email,
        password: String(data.password || ''),
        options
      });
      if (error) return { ok: false, message: error.message };
      const confirmed = !!(authData.user && (authData.user.email_confirmed_at || authData.user.confirmed_at));
      return { ok: true, needsConfirmation: !confirmed, user: { email: authData.user.email, role: data.role || 'searcher', name: String(data.name || '').trim() } };
    } catch (e) {
      return { ok: false, message: e.message || 'Sign up failed.' };
    }
  },

  async signIn(email, password, captchaToken) {
    try {
      const creds = { email: String(email || '').trim().toLowerCase(), password: String(password || '') };
      if (captchaToken) creds.options = { captchaToken };
      const { data, error } = await sb.auth.signInWithPassword(creds);
      if (error) {
        const emailNotConfirmed = /email not confirmed|confirm your email|email confirmation/i.test(error.message || '');
        return { ok: false, message: error.message || 'Email or password not recognised.', emailNotConfirmed };
      }
      let profile = null;
      try {
        const { data: p } = await sb.from('profiles').select('*').eq('id', data.user.id).single();
        profile = p;
      } catch (profileErr) {
        console.warn('Profile lookup failed for', data.user.email, profileErr.message);
      }
      return { ok: true, user: { email: data.user.email, name: (profile && profile.name) || '', role: (profile && profile.role) || 'searcher', id: data.user.id } };
    } catch (e) {
      return { ok: false, message: e.message || 'Email or password not recognised.' };
    }
  },

  async signOut() {
    await sb.auth.signOut();
  },

  async updateProfile(updates) {
    const user = await getCurrentUser();
    if (!user) return false;
    let ok = true;
    // name lives in the profiles table
    if (updates.name !== undefined) {
      const { error } = await sb.from('profiles').update({ name: updates.name }).eq('id', user.id);
      if (error) { console.warn('updateProfile name:', error.message); ok = false; }
    }
    // city lives in auth user metadata (no city column in profiles)
    if (updates.city !== undefined) {
      const { error } = await sb.auth.updateUser({ data: { city: updates.city } });
      if (error) { console.warn('updateProfile city:', error.message); ok = false; }
    }
    return ok;
  }
};


// ============================================================
// FORUM
// ============================================================
// Reads are straight REST (RLS exposes published rows). Writes go through the
// `forum` edge function, which is the only place that can insert — that is what
// makes the paid-reply gate and AI moderation impossible to bypass client-side.

async function forumListThreads(category) {
  let q = sb.from('forum_threads')
    .select('*').eq('status', 'published')
    .order('pinned', { ascending: false }).order('updated_at', { ascending: false }).limit(200);
  if (category && category !== 'all') q = q.eq('category', category);
  const { data, error } = await q;
  return (error || !data) ? [] : data;
}

async function forumGetThread(id) {
  const [{ data: thread, error }, { data: replies }] = await Promise.all([
    sb.from('forum_threads').select('*').eq('id', id).maybeSingle(),
    sb.from('forum_replies').select('*').eq('thread_id', id).eq('status', 'published')
      .order('created_at', { ascending: true }).limit(500),
  ]);
  if (error || !thread) return null;
  return { thread, replies: replies || [] };
}

async function forumCanRespond() {
  const user = await getCurrentUser();
  if (!user) return false;
  const { data, error } = await sb.rpc('forum_can_respond');
  if (error) return false;
  return !!data;
}

async function forumPost(action, payload) {
  const session = await getSession();
  if (!session) return { ok: false, error: 'You must be signed in to post.' };
  const res = await fetch(`${SUPABASE_URL}/functions/v1/forum`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({ action, ...payload }),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok) return { ok: false, error: (data && data.error) || `Request failed (${res.status})`, code: data && data.code };
  return Object.assign({ ok: true }, data);
}

async function forumModerate(kind, id, decision, note = '') {
  const { error } = await sb.rpc('forum_moderate', { p_kind: kind, p_id: id, p_decision: decision, p_note: note });
  return { ok: !error, error: error && error.message };
}

// Admin queue: everything the AI held back. Admin RLS lets is_admin() read all.
async function forumPendingItems() {
  const [{ data: threads }, { data: replies }] = await Promise.all([
    sb.from('forum_threads').select('*').eq('status', 'pending').order('created_at', { ascending: false }).limit(200),
    sb.from('forum_replies').select('*').eq('status', 'pending').order('created_at', { ascending: false }).limit(200),
  ]);
  return { threads: threads || [], replies: replies || [] };
}

// --- Page-level read cache -----------------------------------------------
// Several renderers ask for the same catalogue on one page load: the home page
// fetches drinks + suppliers for its counters, then premium.js patches the hero
// and fetches them again, and fetchDrinks itself also pulls the supplier index.
// That was four plus three REST calls before the first cards appeared. Cache
// each read for a few seconds so duplicate calls share one request.
// Short TTL on purpose: the dashboard writes then re-renders, and it must not
// show a stale catalogue afterwards.
const __dsReads = new Map();
const __DS_READ_TTL = 5000;
function __dsMemo(key, fn) {
  const hit = __dsReads.get(key);
  if (hit && (Date.now() - hit.at) < __DS_READ_TTL) return hit.promise;
  const promise = fn().catch(err => { __dsReads.delete(key); throw err; });
  __dsReads.set(key, { at: Date.now(), promise });
  return promise;
}
const __dsFetchDrinks = fetchDrinks;
const __dsFetchSuppliers = fetchSuppliers;
const __dsFetchVenues = fetchVenues;
fetchDrinks = function (filters) { return __dsMemo('drinks', () => __dsFetchDrinks(filters)); };
fetchSuppliers = function () { return __dsMemo('suppliers', () => __dsFetchSuppliers()); };
fetchVenues = function () { return __dsMemo('venues', () => __dsFetchVenues()); };
window.dsInvalidateReads = function () { __dsReads.clear(); };
