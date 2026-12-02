// BeautyPriceMatch.com — Impact.com catalog-approval checker.
//
// WHAT THIS DOES:
// Asks Impact's own Mediapartners API "which brand programs am I
// actually approved for right now, and which product catalogs does
// Impact expose for this account" and syncs the result into a new
// `impact_catalogs` table. Any catalog belonging to a newly-active
// campaign gets picked up automatically — no one has to notice the
// approval email or hand-edit impactSync.js's brand list.
//
// impactSync.js (the product/price sync script) reads its list of
// brand catalogs FROM this table. So the loop closes the same way
// awinProgrammeChecker.js -> awinSync.js already works for Awin:
// Impact approves you -> this script notices on its next run -> the
// next sync run picks up that brand's products automatically.
//
// IMPORTANT — SHARED IMPACT ACCOUNT ACROSS MULTIPLE SITES:
// This IMPACT_ACCOUNT_SID/IMPACT_AUTH_TOKEN is also used by another,
// unrelated project (event/concert/theatre ticket reselling). Impact's
// own API reports campaigns as "active" purely based on contract
// status — it has no idea this script should only care about BEAUTY
// catalogs. Without a filter here, a ticket-reseller campaign that's
// active on the shared account gets auto-discovered and silently
// synced into BeautyPriceMatch's product catalog (this happened once —
// see BLOCKED_CAMPAIGN_IDS below for the incident's campaign IDs).
//
// Two layers of defense, both applied before anything is written to
// impact_catalogs:
// 1. BLOCKED_CAMPAIGN_IDS — explicit denylist of campaign IDs already
//    confirmed to belong to the other project. Anything added here is
//    never (re-)activated, no matter what Impact's API reports.
// 2. BLOCKED_NAME_PATTERN — a keyword filter on campaign/brand name as
//    a second line of defense, so a *new* non-beauty campaign on the
//    shared account (tickets, events, travel, etc.) doesn't slip
//    through just because its ID isn't denylisted yet. Matches are
//    skipped and logged loudly so they can be reviewed.
//
// REQUIRES (Railway service Variables tab — already set):
// IMPACT_ACCOUNT_SID, IMPACT_AUTH_TOKEN, DATABASE_URL
//
// HOW TO RUN MANUALLY:
// Upload to Railway Console -> Files panel, then: node impactCatalogChecker.js
//
// Wired into the single scheduled entry point in runAwinAutomation.js,
// same as the Awin checker.

import { Pool } from 'pg';

const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
});

const IMPACT_ACCOUNT_SID = process.env.IMPACT_ACCOUNT_SID;
const IMPACT_AUTH_TOKEN = process.env.IMPACT_AUTH_TOKEN;

// Campaign IDs confirmed to belong to the OTHER project (ticket
// reselling) that shares this Impact account. Discovered 2026-12-01
// when impactCatalogChecker auto-activated them and impactSync started
// pulling "London Theatre Direct" tickets into BeautyPriceMatch's
// product catalog. Never allow these to become active here again.
const BLOCKED_CAMPAIGN_IDS = new Set(['2322', '2085', '4221', '11264']);

// Second line of defense: reject any campaign/brand name that looks
// like it belongs to the ticket/event/travel vertical rather than
// beauty, even if its campaign ID isn't denylisted above yet.
const BLOCKED_NAME_PATTERN =
      /\b(ticket|tickets|ticketing|box\s*office|theatre|theater|concert|vegas|casino|event|events|sportsbook|hotel|flight|airfare|vacation)\b/i;

function pick(obj, ...candidates) {
      for (const c of candidates) {
              const v = obj[c];
              if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
      }
      return '';
}

function slugify(name) {
      return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'brand';
}

// Impact's JSON responses wrap the actual list under a resource-named key
// that varies by endpoint/account (e.g. "Campaigns", "Catalogs",
// "@catalogs"). Walk the response and return the first array of plain
// objects found — same robust approach impactSync.js already uses.
function findItemArray(node) {
      if (Array.isArray(node)) {
              if (node.length && typeof node[0] === 'object' && node[0] !== null) return node;
              return null;
      }
      if (node && typeof node === 'object') {
              for (const key of Object.keys(node)) {
                        const found = findItemArray(node[key]);
                        if (found) return found;
              }
      }
      return null;
}

async function impactGet(path) {
      const authHeader = 'Basic ' + Buffer.from(`${IMPACT_ACCOUNT_SID}:${IMPACT_AUTH_TOKEN}`).toString('base64');
      const res = await fetch(`https://api.impact.com${path}`, {
              headers: { Authorization: authHeader, Accept: 'application/json' },
      });
      if (!res.ok) {
              throw new Error(`Impact API error ${res.status} on ${path}: ${(await res.text()).slice(0, 300)}`);
      }
      return res.json();
}

async function ensureTable() {
      await pool.query(`
          CREATE TABLE IF NOT EXISTS impact_catalogs (
                catalog_id TEXT PRIMARY KEY,
                      campaign_id TEXT,
                            brand_name TEXT NOT NULL,
                                  retailer_slug TEXT NOT NULL,
                                        status TEXT NOT NULL DEFAULT 'active',
                                              first_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
                                                    last_checked_at TIMESTAMP NOT NULL DEFAULT NOW()
                                                        )
                                                          `);
}

// Your affiliate relationships with individual brands. Only a campaign
// in a genuinely approved/active state is eligible for commission —
// pending or declined ones are excluded from the sync list entirely.
async function fetchActiveCampaigns() {
      const json = await impactGet(`/Mediapartners/${IMPACT_ACCOUNT_SID}/Campaigns?PageSize=1000`);
      const rows = findItemArray(json) || [];
      const map = new Map();
      for (const r of rows) {
              const id = pick(r, 'CampaignId', 'Id', 'campaignId');
              const name = pick(r, 'CampaignName', 'AdvertiserName', 'Name');
              const status = pick(r, 'ContractStatus', 'Status', 'RelationshipStatus');
              if (!id) continue;
              map.set(id, { name: name || `Campaign ${id}`, status, isActive: /active|approved|joined/i.test(status) });
      }
      return map;
}

// The product catalogs Impact exposes to this publisher account at all
// (a brand only shows up here once it has published a catalog AND you
// have access to it).
async function fetchAllCatalogs() {
      const json = await impactGet(`/Mediapartners/${IMPACT_ACCOUNT_SID}/Catalogs?PageSize=1000`);
      return findItemArray(json) || [];
}

async function main() {
      if (!IMPACT_ACCOUNT_SID || !IMPACT_AUTH_TOKEN) {
              throw new Error('Missing IMPACT_ACCOUNT_SID / IMPACT_AUTH_TOKEN environment variable(s).');
      }
      await ensureTable();

  const campaigns = await fetchActiveCampaigns();
      const activeCount = [...campaigns.values()].filter((c) => c.isActive).length;
      console.log(`Impact reports ${campaigns.size} campaign relationship(s), ${activeCount} active/approved.`);

  let catalogs;
      try {
              catalogs = await fetchAllCatalogs();
      } catch (e) {
              console.error(`Could not list Impact catalogs (${e.message}) — leaving existing known catalogs untouched this run.`);
              await pool.end();
              return;
      }
      console.log(`Impact reports ${catalogs.length} catalog(s) visible to this account.`);

  const existingRes = await pool.query(`SELECT catalog_id FROM impact_catalogs`);
      const known = new Set(existingRes.rows.map((r) => r.catalog_id));

  const seenCatalogIds = [];
      let newlyApproved = 0;
      let skippedBlocked = 0;
      for (const c of catalogs) {
              const catalogId = pick(c, 'CatalogId', 'Id', 'catalogId');
              const campaignId = pick(c, 'CampaignId', 'campaignId');
              if (!catalogId) continue;

        const campaign = campaigns.get(campaignId);
              const brandName = pick(c, 'CampaignName', 'Name', 'CatalogName') || campaign?.name || `Catalog ${catalogId}`;

        // Defense layer 1: explicit denylist of campaign IDs already known
        // to belong to the other (non-beauty) project on this shared account.
        if (campaignId && BLOCKED_CAMPAIGN_IDS.has(campaignId)) {
                  skippedBlocked++;
                  continue;
        }
              // Defense layer 2: keyword filter catches new non-beauty campaigns
        // on the shared account before they're denylisted by ID.
        if (BLOCKED_NAME_PATTERN.test(brandName)) {
                  skippedBlocked++;
                  console.log(`SKIPPED (non-beauty name match): ${brandName} (catalog ${catalogId}, campaign ${campaignId || 'unknown'}) — add its campaign ID to BLOCKED_CAMPAIGN_IDS if this is a false positive you want to allow.`);
                  continue;
        }

        // If Impact doesn't give us campaign info to cross-check, trust
        // that Impact is exposing the catalog to us at all (it wouldn't
        // show a catalog for a brand you aren't approved for).
        const isActive = campaign ? campaign.isActive : true;
              if (!isActive) continue;

        seenCatalogIds.push(catalogId);
              const isNew = !known.has(catalogId);

        await pool.query(
                  `INSERT INTO impact_catalogs (catalog_id, campaign_id, brand_name, retailer_slug, status, last_checked_at)
                         VALUES ($1,$2,$3,$4,'active',NOW())
                                ON CONFLICT (catalog_id)
                                       DO UPDATE SET campaign_id=$2, brand_name=$3, status='active', last_checked_at=NOW()`,
                  [catalogId, campaignId || null, brandName, slugify(brandName)]
                );

        if (isNew) {
                  newlyApproved++;
                  console.log(`NEW CATALOG: ${brandName} (catalog ${catalogId}, campaign ${campaignId || 'unknown'})`);
        }
      }

  if (skippedBlocked) {
          console.log(`Skipped ${skippedBlocked} catalog(s) as non-beauty (denylisted campaign ID or name match).`);
  }

  // Anything we knew about before but didn't see as active this run
  // gets marked inactive — impactSync.js then skips it — rather than
  // deleted, so history and existing outbound links stay intact.
  // (Blocked catalogs fall into this too, which is what keeps a
  // previously-synced non-beauty catalog pinned to inactive forever.)
  if (seenCatalogIds.length) {
          const staleRes = await pool.query(
                    `UPDATE impact_catalogs SET status='inactive', last_checked_at=NOW()
                           WHERE status='active' AND catalog_id <> ALL($1::text[])
                                  RETURNING catalog_id, brand_name`,
                    [seenCatalogIds]
                  );
          if (staleRes.rowCount) {
                    console.log(`Marked ${staleRes.rowCount} catalog(s) inactive (no longer active/visible/allowed): ${staleRes.rows.map((r) => r.brand_name).join(', ')}`);
          }
  }

  console.log(`\nDone. ${newlyApproved} newly-discovered catalog(s) added to the sync list.`);
      console.log(`Total active catalogs tracked: ${seenCatalogIds.length}`);
      await pool.end();
}

main().catch((e) => {
      console.error(e);
      process.exit(1);
});
