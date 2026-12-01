// ════════════════════════════════════════════════════════════════════
// CITY PRICING — per-city decoration catalogue with a city markup.
//
//   pricing_cities : { id, name, markup_percent, active, sortOrder }
//   city_designs   : { id, city_id, name, description, image,
//                      base_price, markup_percent, final_price, ai }
//
// The markup can be written straight into the city NAME — "Ranchi Normal"
// means 0%, "Delhi 25%" means +25%. When the name carries such a signal it
// WINS and is written back into markup_percent on save, so a stored city is
// always self-consistent and every read is just `markup_percent`.
//
// base_price is the DECORATION price only. GST, setup/transport, platform and
// convenience fees are added downstream by lib/pricing-calc.js — never here,
// or they would be double-counted at checkout.
// ════════════════════════════════════════════════════════════════════
import { Router } from 'express'
import { v4 as uuidv4 } from 'uuid'
import { connectToMongo } from '../db.js'
import { requireAdmin } from '../jwt.js'
import { asyncRoute } from '../helpers.js'
import crypto from 'crypto'
import { IMAGEKIT_PRIVATE_KEY } from '../config.js'

const router = Router()

// Adding, editing or deleting a CITY is full-admin only — a city's markup governs every design
// priced under it. requireAdmin accepts sub-admins, so this backs the hidden buttons with a real
// check. Design routes are deliberately NOT guarded: sub-admins price and manage designs.
function requireFullAdmin(req, res, next) {
  if (req.adminRole !== 'admin') {
    return res.status(403).json({ error: 'Only a full admin can add, edit or delete a city' })
  }
  next()
}


// The two cities the business starts with. Seeded once, then fully admin-editable.
const SEED_CITIES = [
  { id: 'ranchi', name: 'Ranchi Normal', markup_percent: 0,  active: true, sortOrder: 0 },
  { id: 'delhi',  name: 'Delhi 25%',     markup_percent: 25, active: true, sortOrder: 1 },
]

async function ensureCities(db) {
  if (await db.collection('pricing_cities').countDocuments() === 0) {
    await db.collection('pricing_cities').insertMany(SEED_CITIES.map(c => ({ ...c, created_at: new Date() })))
  }
}

// "Ranchi Normal" -> 0 · "Delhi 25%" -> 25 · "Delhi +25 %" -> 25 · "Mumbai" -> null (no signal)
export function markupFromName(name) {
  const s = String(name || '').toLowerCase()
  const pct = s.match(/(\d+(?:\.\d+)?)\s*%/)
  if (pct) return clampMarkup(Number(pct[1]))
  if (/\bnormal\b/.test(s)) return 0
  return null
}

const clampMarkup = (n) => Math.min(500, Math.max(0, Math.round((Number(n) || 0) * 100) / 100))

// Single source of truth for what a city actually charges.
export function resolveMarkup({ name, markup_percent }) {
  const fromName = markupFromName(name)
  return fromName !== null ? fromName : clampMarkup(markup_percent)
}

export const applyMarkup = (basePrice, markupPercent) =>
  Math.round((Number(basePrice) || 0) * (1 + (Number(markupPercent) || 0) / 100))

// ── Cities ───────────────────────────────────────────────────────────
router.get('/admin/pricing-cities', requireAdmin, asyncRoute(async (req, res, ok) => {
  const db = await connectToMongo()
  await ensureCities(db)
  const cities = await db.collection('pricing_cities').find({}).sort({ sortOrder: 1, name: 1 }).toArray()
  // Design counts in one grouped pass rather than a query per city.
  const counts = await db.collection('city_designs').aggregate([
    { $group: { _id: '$city_id', n: { $sum: 1 } } },
  ]).toArray()
  const byCity = Object.fromEntries(counts.map(c => [c._id, c.n]))
  return ok(cities.map(({ _id, ...c }) => ({ ...c, design_count: byCity[c.id] || 0 })))
}))

router.post('/admin/pricing-cities', requireAdmin, requireFullAdmin, asyncRoute(async (req, res, ok, err) => {
  const db = await connectToMongo()
  await ensureCities(db)
  const name = String(req.body?.name || '').trim()
  if (!name) return err('City name is required')
  const exists = await db.collection('pricing_cities').findOne({ name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } })
  if (exists) return err('A city with that name already exists')
  const city = {
    id: uuidv4(),
    name,
    markup_percent: resolveMarkup({ name, markup_percent: req.body?.markup_percent }),
    active: req.body?.active !== false,
    sortOrder: Number(req.body?.sortOrder) || await db.collection('pricing_cities').countDocuments(),
    created_at: new Date(),
  }
  await db.collection('pricing_cities').insertOne(city)
  const { _id, ...clean } = city
  return ok({ ...clean, design_count: 0 })
}))

router.put('/admin/pricing-cities/:id', requireAdmin, requireFullAdmin, asyncRoute(async (req, res, ok, err) => {
  const db = await connectToMongo()
  const current = await db.collection('pricing_cities').findOne({ id: req.params.id })
  if (!current) return err('City not found', 404)

  const name = req.body?.name !== undefined ? String(req.body.name).trim() : current.name
  if (!name) return err('City name is required')

  const $set = {
    name,
    markup_percent: resolveMarkup({
      name,
      markup_percent: req.body?.markup_percent !== undefined ? req.body.markup_percent : current.markup_percent,
    }),
    updated_at: new Date(),
  }
  if (req.body?.active !== undefined)    $set.active = !!req.body.active
  if (req.body?.sortOrder !== undefined) $set.sortOrder = Number(req.body.sortOrder) || 0

  await db.collection('pricing_cities').updateOne({ id: req.params.id }, { $set })

  // The city's markup defines every design's final price, so re-price them together —
  // otherwise saved designs would silently keep the OLD city markup.
  if ($set.markup_percent !== current.markup_percent) {
    const designs = await db.collection('city_designs').find({ city_id: req.params.id }).toArray()
    for (const d of designs) {
      await db.collection('city_designs').updateOne(
        { id: d.id },
        { $set: {
          markup_percent: $set.markup_percent,
          final_price: applyMarkup(d.base_price, $set.markup_percent),
          updated_at: new Date(),
        } },
      )
    }
  }

  const updated = await db.collection('pricing_cities').findOne({ id: req.params.id })
  const { _id, ...clean } = updated
  const design_count = await db.collection('city_designs').countDocuments({ city_id: req.params.id })
  return ok({ ...clean, design_count, repriced: $set.markup_percent !== current.markup_percent })
}))

router.delete('/admin/pricing-cities/:id', requireAdmin, requireFullAdmin, asyncRoute(async (req, res, ok, err) => {
  const db = await connectToMongo()
  const r = await db.collection('pricing_cities').deleteOne({ id: req.params.id })
  if (!r.deletedCount) return err('City not found', 404)
  // A design belongs to exactly one city — orphans would be unreachable in the UI.
  const { deletedCount } = await db.collection('city_designs').deleteMany({ city_id: req.params.id })
  return ok({ success: true, designs_deleted: deletedCount })
}))

// ── AI analysis ──────────────────────────────────────────────────────
// Prices the DECORATION only. The anchors below are the platform's own budget
// brackets, so the model lands inside a band the rest of the app understands.
// ── Price calibration from the company's OWN reference library ───────
// The model used to invent a price from material costs, which drifted high and was
// never twice the same. Instead we feed it what FatafatDecor actually charges for
// comparable finished setups and tell it to match that scale.
let anchorCache = { at: 0, text: '' }
const ANCHOR_TTL_MS = 10 * 60 * 1000

async function getPriceAnchors(db) {
  if (anchorCache.text && Date.now() - anchorCache.at < ANCHOR_TTL_MS) return anchorCache.text
  let text = ''
  try {
    const refs = await db.collection('reference_designs')
      .find({ base_price: { $gt: 0 } }, { projection: { _id: 0, base_price: 1, occasion: 1, theme: 1 } })
      .limit(500).toArray()
    if (refs.length >= 10) {
      const prices = refs.map(r => r.base_price).sort((a, b) => a - b)
      const q = (p) => prices[Math.floor(prices.length * p)]
      // A spread of real priced jobs, cheapest to dearest, as worked examples.
      const sorted = [...refs].sort((a, b) => a.base_price - b.base_price)
      const step = Math.max(1, Math.floor(sorted.length / 12))
      const examples = []
      for (let i = 0; i < sorted.length && examples.length < 12; i += step) {
        const r = sorted[i]
        const theme = String(r.theme || r.occasion || 'decoration').replace(/\s+/g, ' ').trim().slice(0, 60)
        examples.push('  Rs ' + r.base_price + ' — ' + theme)
      }
      text = [
        '',
        "FATAFATDECOR'S OWN REAL PRICES (" + prices.length + ' previously priced setups) — THIS IS YOUR SCALE:',
        '  cheapest Rs ' + prices[0] + ' · a quarter of jobs under Rs ' + q(0.25) + ' · HALF under Rs ' + q(0.5),
        '  75% under Rs ' + q(0.75) + ' · 90% under Rs ' + q(0.9) + ' · dearest Rs ' + prices[prices.length - 1],
        'Real examples, cheapest to dearest:',
        examples.join('\n'),
        '',
        'Price THIS photo on the same scale. If your number lands above Rs ' + q(0.75) + ' you are almost',
        'certainly over-pricing — check it against the examples above and come down unless the setup is',
        'genuinely larger than those.',
      ].join('\n')
    }
  } catch { /* calibration is best-effort — never block pricing on it */ }
  anchorCache = { at: Date.now(), text }
  return text
}

const MIN_PRICE = 3000
const MAX_PRICE = 300000

// ── The rate card ────────────────────────────────────────────────────
// Ranchi / tier-2 India, ALL-IN per element: rent + material + labour + setup, i.e. what the
// customer is charged for that element. This replaced an earlier model that treated these as
// wholesale costs, doubled them and then added a separate labour line — which inflated a
// Rs 4,500 backdrop to Rs 7,800. There is no multiplier and no labour line any more: the
// elements simply add up to the price, so the arithmetic on screen is the arithmetic charged.
const RATE_CARD = `RANCHI MARKET RATE CARD — ALL-IN CHARGE PER ELEMENT (rent + material + labour + setup).
These are what the CUSTOMER PAYS for that element, not what it costs to buy. Never multiply them.

BALLOON WORK
  balloon garland/arch, light (60-100 balloons, single colour run)      Rs 1,000 - 1,500
  balloon garland/arch, standard organic (100-150 balloons)             Rs 1,500 - 2,200
  balloon garland/arch, dense premium (180-250, chrome/confetti/
    double-stuffed, multi-size)                                         Rs 2,000 - 2,800
  large multi-panel or full-wall balloon build (300+ balloons)          Rs 3,500 - 5,500
  ceiling balloons / helium cluster                                     Rs   800 - 1,500
  balloon bouquet or single pillar                                      Rs   600 - 1,200

BACKDROPS
  shimmer / sequin / foil-fringe wall                                   Rs 1,500 - 2,500
  fabric drape panel backdrop                                           Rs   800 - 1,500
  printed flex / themed board                                           Rs   800 - 1,500
  round or arch frame panel, each                                       Rs   600 - 1,200
  full stage or mandap structure                                        Rs 6,000 - 20,000

SIGNS, PROPS, LIGHTING
  acrylic/wooden name or "Happy Birthday" cutout                        Rs   500 -   800
  neon sign (rent)                                                      Rs   800 - 1,500
  fairy / LED string lighting                                           Rs   300 -   600
  themed character cutouts or standees (set)                            Rs   600 - 1,200
  cake table styling: plinths / cylinder stands (set)                   Rs   600 - 1,500
  candles, lanterns, small props (set)                                  Rs   300 -   800

FLOWERS
  artificial floral cluster / garland run                               Rs   800 - 2,000
  fresh flower work, light accents                                      Rs 1,500 - 3,000
  fresh flower work, heavy (stage/mandap coverage)                      Rs 4,000 - 12,000

REALITY CHECK — a typical home birthday (one shimmer or drape backdrop + one balloon garland
+ a name cutout + a styled cake table) totals Rs 3,500 - 6,500 in Ranchi. If your total for a
setup of that size exceeds Rs 7,000 you have over-charged an element or counted something
twice: go back and fix it. Reserve totals above Rs 15,000 for genuinely large builds — multiple
full panels, stage work, or heavy fresh florals.`

function buildVisionPrompt(anchors) {
  return `You are FatafatDecor's pricing estimator. FatafatDecor is an Indian event-decoration company working in Ranchi and Delhi. You are shown ONE photo of a finished decoration setup. Quote what a Ranchi customer pays for it, in INR.

${RATE_CARD}
${anchors}

Return ONLY a JSON object:
{
  "name": "short saleable name, max 6 words (e.g. 'Pastel Birthday Balloon Arch')",
  "description": "2-3 sentences describing what the customer gets: the elements, colours, materials and the mood. Written to sell, no pricing talk.",
  "occasion": "birthday | anniversary | wedding | baby_shower | engagement | corporate | festival | housewarming | new_year | party | dinner",
  "setup_type": "indoor | outdoor | venue",
  "complexity": "simple | standard | premium | luxury",
  "items": [{"name":"element as named in the rate card","detail":"what you can see, e.g. '~200 dark green + chrome gold, confetti'","charge":N}],
  "items_total": N,
  "setup_time_minutes": N,
  "closest_comparable": "quote the single closest real example above, verbatim",
  "base_price": N,
  "price_reasoning": "one sentence: which elements drive the price"
}

HOW TO PRICE — follow exactly, do not improvise:
1. List every DISTINCT element you can actually see, matched to a rate-card line. Elements, not
   materials — one balloon garland is ONE element however many balloons it holds. A typical
   setup has 3 to 6 elements; more than 8 means you are double-counting.
2. Give each element ONE all-in "charge" from its rate-card band. Pick the low end for a small
   or plain example, the high end for a dense, large or premium one.
3. items_total = the sum of those charges.
4. base_price = items_total. Do NOT multiply by anything. Do NOT add labour, travel, setup,
   GST or fees — labour and setup are already inside every rate-card band, and the platform
   adds its own fees later. Round to the nearest 100.
5. Cross-check against the REALITY CHECK above and against "closest_comparable". If you are
   outside the sensible range for a setup of that size, lower a charge or drop a duplicated
   element and recompute.
6. base_price must be between ${MIN_PRICE} and ${MAX_PRICE}.

Do not invent elements that are not visible, and do not price the room, furniture, cake or food
— only the decoration that FatafatDecor would install.`
}

// Rebuild the price from the model's own itemisation and clamp it, so a stray headline number
// can never reach the catalogue. With the all-in model the check is simply: does base_price
// equal the sum of the element charges?
function reconcilePrice(a) {
  const items = Array.isArray(a.items) ? a.items : []
  const summed = items.reduce((s, it) => s + (Number(it.charge ?? it.line_cost ?? 0) || 0), 0)
  // Legacy shape (materials x2 + labour) may still arrive from a cached analysis.
  const legacy = (Number(a.materials_cost) || 0) * 2 + (Number(a.labour_cost) || 0)
  const itemsTotal = Math.round(Number(a.items_total) || summed || legacy)
  const derived = Math.round(itemsTotal / 100) * 100
  const stated = Math.round(Number(a.base_price) || 0)

  let price = stated
  let note = null
  if (!stated || stated < MIN_PRICE || stated > MAX_PRICE) {
    price = derived
    note = `AI price ${stated || 0} was out of range — rebuilt from the element charges (${derived})`
  } else if (derived > 0 && Math.abs(stated - derived) / derived > 0.15) {
    // The elements ARE the price now, so tolerance is tight — anything else is arithmetic drift.
    price = derived
    note = `AI quoted ${stated} but its elements add up to ${derived} — used the elements`
  }
  price = Math.min(MAX_PRICE, Math.max(MIN_PRICE, Math.round(price / 100) * 100))
  return { price, note, itemsTotal, derived }
}

// ── Design identity: the same photo must always get the same price ───
// sha256 catches the identical file; the 64-bit perceptual hash (computed in the browser,
// where the image is already decoded) catches the same design re-saved, resized or
// re-encoded — including on a different device.
function sha256OfImage(base64) {
  const raw = String(base64 || '').replace(/^data:[^;]+;base64,/, '')
  return crypto.createHash('sha256').update(raw, 'base64').digest('hex')
}

const HEX_BITS = { '0':0,'1':1,'2':1,'3':2,'4':1,'5':2,'6':2,'7':3,'8':1,'9':2,'a':2,'b':3,'c':2,'d':3,'e':3,'f':4 }
function hamming(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity
  let d = 0
  for (let i = 0; i < a.length; i++) {
    const x = parseInt(a[i], 16) ^ parseInt(b[i], 16)
    if (Number.isNaN(x)) return Infinity
    d += HEX_BITS[x.toString(16)]
  }
  return d
}
// 64-bit dHash: up to 6 differing bits is the same design, shot or encoded slightly differently.
const PHASH_MAX_DISTANCE = 6

async function findCachedAnalysis(db, sha256, phash) {
  const exact = await db.collection('design_analyses').findOne({ sha256 })
  if (exact) return { hit: exact, how: 'identical image' }
  if (!phash) return null
  const candidates = await db.collection('design_analyses')
    .find({ phash: { $exists: true, $ne: '' } }, { projection: { _id: 0 } })
    .limit(2000).toArray()
  let best = null, bestD = Infinity
  for (const c of candidates) {
    const d = hamming(phash, c.phash)
    if (d < bestD) { bestD = d; best = c }
  }
  if (best && bestD <= PHASH_MAX_DISTANCE) return { hit: best, how: `matching design, ${bestD}-bit difference` }
  return null
}

async function ikUploadDesign(fileOrUrl, fileName) {
  if (!IMAGEKIT_PRIVATE_KEY) return null
  const auth = Buffer.from(IMAGEKIT_PRIVATE_KEY + ':').toString('base64')
  const form = new URLSearchParams()
  form.append('file', fileOrUrl)
  form.append('fileName', fileName)
  form.append('folder', '/city-designs')
  try {
    const r = await fetch('https://upload.imagekit.io/api/v1/files/upload', {
      method: 'POST',
      headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    })
    const d = await r.json()
    return d.url || null
  } catch { return null }
}

// POST /admin/city-designs/analyze — { image_base64, city_id, phash } → priced draft (does NOT save)
router.post('/admin/city-designs/analyze', requireAdmin, asyncRoute(async (req, res, ok, err) => {
  const { image_base64, city_id, phash, force } = req.body || {}
  if (!image_base64) return err('image_base64 required')

  const db = await connectToMongo()
  await ensureCities(db)
  const city = city_id ? await db.collection('pricing_cities').findOne({ id: city_id }) : null
  if (city_id && !city) return err('City not found', 404)
  const markup = city ? resolveMarkup(city) : 0

  const sha256 = sha256OfImage(image_base64)
  const cleanPhash = typeof phash === 'string' && /^[0-9a-f]{16}$/i.test(phash) ? phash.toLowerCase() : ''

  // Already priced this design? Reuse it verbatim — the SAME design must never be priced
  // twice. Only the city markup is re-applied on top.
  // `force` re-prices a design the admin has deliberately asked to re-run — otherwise a design
  // priced under an older, wrong pricing model would be served from cache for ever. The fresh
  // result overwrites the cache below, so it becomes the design's new canonical price.
  const cached = force ? null : await findCachedAnalysis(db, sha256, cleanPhash)
  if (cached) {
    const r = cached.hit.result || {}
    return ok({
      ...r,
      markup_percent: markup,
      final_price:    applyMarkup(r.base_price, markup),
      city_id:        city?.id || null,
      city_name:      city?.name || '',
      image_sha256:   sha256,
      phash:          cleanPhash || cached.hit.phash || '',
      reused:         true,
      reused_note:    `Already priced as "${r.name}" — reusing that exact price (${cached.how}).`,
      price_note:     null,
    })
  }

  const OPENAI_KEY = process.env.OPENAI_API_KEY
  if (!OPENAI_KEY) return err('OPENAI_API_KEY not configured', 500)

  const imgData = image_base64.startsWith('data:') ? image_base64 : `data:image/jpeg;base64,${image_base64}`
  const anchors = await getPriceAnchors(db)

  const [imageUrl, visionResp] = await Promise.all([
    ikUploadDesign(image_base64, `design_${Date.now()}.jpg`),
    fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${OPENAI_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o',
        response_format: { type: 'json_object' },
        max_tokens: 1800,
        temperature: 0,   // identical input -> identical output, as far as the model allows
        seed: 7,          // extra determinism for the same prompt
        messages: [
          { role: 'system', content: buildVisionPrompt(anchors) },
          { role: 'user', content: [{ type: 'image_url', image_url: { url: imgData } }] },
        ],
      }),
    }).then(r => r.json()).catch(e => ({ _error: e.message })),
  ])

  if (visionResp?._error)         return err(`AI request failed: ${visionResp._error}`, 502)
  if (visionResp?.error?.message) return err(`AI error: ${visionResp.error.message}`, 502)
  const content = visionResp?.choices?.[0]?.message?.content
  if (!content) return err('AI analysis failed — no response', 502)

  let a
  try { a = JSON.parse(content) } catch { return err('AI returned invalid JSON', 502) }

  const { price: basePrice, note, itemsTotal, derived } = reconcilePrice(a)

  const result = {
    name:        String(a.name || 'Untitled Decoration').slice(0, 90),
    description: String(a.description || '').slice(0, 600),
    occasion:    a.occasion || '',
    setup_type:  a.setup_type || '',
    complexity:  a.complexity || '',
    items:       Array.isArray(a.items) ? a.items.slice(0, 40) : [],
    items_total:    itemsTotal,
    setup_time_minutes: Number(a.setup_time_minutes) || 0,
    closest_comparable: String(a.closest_comparable || '').slice(0, 120),
    price_reasoning: String(a.price_reasoning || '').slice(0, 300),
    image: imageUrl || '',
    base_price: basePrice,
    derived_price: derived,
  }

  // Remember it, so this design can never be re-priced differently.
  await db.collection('design_analyses').updateOne(
    { sha256 },
    {
      $set: { sha256, phash: cleanPhash, result, updated_at: new Date() },
      $setOnInsert: { created_at: new Date() },
    },
    { upsert: true },
  )

  return ok({
    ...result,
    markup_percent: markup,
    final_price:    applyMarkup(basePrice, markup),
    city_id:        city?.id || null,
    city_name:      city?.name || '',
    image_sha256:   sha256,
    phash:          cleanPhash,
    reused:         false,
    price_note:     note,
  })
}))

// ── Designs ──────────────────────────────────────────────────────────
router.get('/admin/city-designs', requireAdmin, asyncRoute(async (req, res, ok) => {
  const db = await connectToMongo()
  const q = req.query.city_id ? { city_id: req.query.city_id } : {}
  const designs = await db.collection('city_designs').find(q).sort({ created_at: -1 }).toArray()
  return ok(designs.map(({ _id, ...d }) => d))
}))

router.post('/admin/city-designs', requireAdmin, asyncRoute(async (req, res, ok, err) => {
  const db = await connectToMongo()
  const b = req.body || {}
  const name = String(b.name || '').trim()
  if (!name)      return err('Design name is required')
  if (!b.city_id) return err('city_id is required')

  const city = await db.collection('pricing_cities').findOne({ id: b.city_id })
  if (!city) return err('City not found', 404)

  const basePrice = Math.round(Number(b.base_price) || 0)
  if (basePrice < MIN_PRICE || basePrice > MAX_PRICE) {
    return err(`Base price must be between ${MIN_PRICE} and ${MAX_PRICE}`)
  }
  // Markup always comes from the city, never the client — otherwise a stale form could
  // save a design priced off a markup the city no longer has.
  const markup = resolveMarkup(city)

  const sha256 = typeof b.image_sha256 === 'string' && /^[0-9a-f]{64}$/i.test(b.image_sha256) ? b.image_sha256.toLowerCase() : ''
  const phash  = typeof b.phash === 'string' && /^[0-9a-f]{16}$/i.test(b.phash) ? b.phash.toLowerCase() : ''

  const design = {
    id: uuidv4(),
    city_id: city.id,
    city_name: city.name,
    name,
    description: String(b.description || '').trim().slice(0, 600),
    image: String(b.image || '').trim(),
    occasion: b.occasion || '',
    setup_type: b.setup_type || '',
    complexity: b.complexity || '',
    base_price: basePrice,
    markup_percent: markup,
    final_price: applyMarkup(basePrice, markup),
    image_sha256: sha256,
    phash,
    ai: b.ai || null,
    active: b.active !== false,
    created_at: new Date(),
  }
  await db.collection('city_designs').insertOne(design)

  // The admin may have corrected the AI's price before saving. Their number is the one that
  // counts, so write it back over the cached analysis — the next upload of this same design
  // (in any city) then reuses the CORRECTED price, not the AI's original guess.
  if (sha256) {
    await db.collection('design_analyses').updateOne(
      { sha256 },
      {
        $set: {
          sha256, phash,
          'result.base_price':  basePrice,
          'result.name':        name,
          'result.description': design.description,
          'result.image':       design.image,
          updated_at: new Date(),
        },
        $setOnInsert: { created_at: new Date() },
      },
      { upsert: true },
    )
  }

  const { _id, ...clean } = design
  return ok(clean)
}))

router.put('/admin/city-designs/:id', requireAdmin, asyncRoute(async (req, res, ok, err) => {
  const db = await connectToMongo()
  const current = await db.collection('city_designs').findOne({ id: req.params.id })
  if (!current) return err('Design not found', 404)
  const b = req.body || {}

  const $set = { updated_at: new Date() }
  if (b.name !== undefined) {
    const name = String(b.name).trim()
    if (!name) return err('Design name is required')
    $set.name = name
  }
  if (b.description !== undefined) $set.description = String(b.description).slice(0, 600)
  if (b.image !== undefined)       $set.image = String(b.image).trim()
  if (b.occasion !== undefined)    $set.occasion = b.occasion
  if (b.active !== undefined)      $set.active = !!b.active

  // Re-price whenever the base price OR the owning city changes.
  let city = null
  if (b.city_id && b.city_id !== current.city_id) {
    city = await db.collection('pricing_cities').findOne({ id: b.city_id })
    if (!city) return err('City not found', 404)
    $set.city_id = city.id
    $set.city_name = city.name
  }
  const effectiveCity = city || await db.collection('pricing_cities').findOne({ id: current.city_id })
  const markup = effectiveCity ? resolveMarkup(effectiveCity) : (current.markup_percent || 0)

  const basePrice = b.base_price !== undefined ? Math.round(Number(b.base_price) || 0) : current.base_price
  if (basePrice < MIN_PRICE || basePrice > MAX_PRICE) {
    return err(`Base price must be between ${MIN_PRICE} and ${MAX_PRICE}`)
  }
  $set.base_price     = basePrice
  $set.markup_percent = markup
  $set.final_price    = applyMarkup(basePrice, markup)

  await db.collection('city_designs').updateOne({ id: req.params.id }, { $set })

  // Keep the design cache in step with a hand-corrected price (see the POST handler).
  if (current.image_sha256 && basePrice !== current.base_price) {
    await db.collection('design_analyses').updateOne(
      { sha256: current.image_sha256 },
      { $set: { 'result.base_price': basePrice, updated_at: new Date() } },
    )
  }

  const updated = await db.collection('city_designs').findOne({ id: req.params.id })
  const { _id, ...clean } = updated
  return ok(clean)
}))

router.delete('/admin/city-designs/:id', requireAdmin, asyncRoute(async (req, res, ok, err) => {
  const db = await connectToMongo()
  const r = await db.collection('city_designs').deleteOne({ id: req.params.id })
  if (!r.deletedCount) return err('Design not found', 404)
  return ok({ success: true })
}))

export default router
