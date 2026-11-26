// API officielle Riot Games (clé personnelle de l'utilisateur, jamais livrée avec l'app).
// - account-v1        : Nom#TAG -> puuid
// - champion-mastery-v4 : points de maîtrise de chaque champion (un seul appel par joueur)
// - league-v4         : rang Solo/Duo (secours quand op.gg ne répond pas)
// La clé est rangée sur l'ordinateur (dossier de l'app), chiffrée par le système quand c'est possible.
const fs = require('fs');
const path = require('path');

let doFetch = (u, o) => fetch(u, o);
try { const { net } = require('electron'); if (net?.fetch) doFetch = (u, o) => net.fetch(u, o); } catch {}

// région op.gg -> serveur de la région + grande zone (routage Riot)
const PLATFORM = {
  euw: ['euw1', 'europe'], eune: ['eun1', 'europe'], tr: ['tr1', 'europe'], me: ['me1', 'europe'], ru: ['ru', 'europe'],
  na: ['na1', 'americas'], br: ['br1', 'americas'], lan: ['la1', 'americas'], las: ['la2', 'americas'],
  kr: ['kr', 'asia'], jp: ['jp1', 'asia'], oce: ['oc1', 'sea'], sg: ['sg2', 'sea'], tw: ['tw2', 'sea'], vn: ['vn2', 'sea']
};

// ---------- Clé ----------
let keyFile = null, key = process.env.RIOT_API_KEY || null;
function initKey(dir) {
  keyFile = path.join(dir, 'riot-key.bin');
  if (key) return;
  try {
    const buf = fs.readFileSync(keyFile);
    const { safeStorage } = require('electron');
    key = buf[0] === 0x45 /* 'E' */ && safeStorage?.isEncryptionAvailable() ? safeStorage.decryptString(buf.subarray(1)) : buf.subarray(1).toString('utf8');
  } catch { key = null; }
}
function saveKey(k) {
  k = String(k ?? '').trim();
  if (k && !/^RGAPI-[0-9a-f-]{36}$/i.test(k)) throw new Error('format de clé inattendu (RGAPI-xxxxxxxx-…)');
  key = k || null;
  cache.clear();
  if (!keyFile) return;
  if (!key) { try { fs.unlinkSync(keyFile); } catch {} return; }
  let buf;
  try {
    const { safeStorage } = require('electron');
    if (safeStorage?.isEncryptionAvailable()) buf = Buffer.concat([Buffer.from('E'), safeStorage.encryptString(key)]);
  } catch {}
  buf ??= Buffer.concat([Buffer.from('P'), Buffer.from(key, 'utf8')]);
  fs.writeFileSync(keyFile, buf, { mode: 0o600 });
}
const hasKey = () => !!key;

// ---------- Limites de débit (clé personnelle : 20 / s et 100 / 2 min) ----------
const stamps = [];
async function slot() {
  for (;;) {
    const now = Date.now();
    while (stamps.length && now - stamps[0] > 120000) stamps.shift();
    const lastSec = stamps.filter((t) => now - t < 1000).length;
    if (stamps.length < 95 && lastSec < 18) { stamps.push(now); return; }
    const wait = stamps.length >= 95 ? 120000 - (now - stamps[0]) + 50 : 1000 - (now - stamps[stamps.length - lastSec]) + 20;
    if (wait > 15000) throw new Error('limite de requêtes Riot atteinte, réessaie dans une minute');
    await new Promise((r) => setTimeout(r, Math.max(50, wait)));
  }
}

const cache = new Map(); // url -> { at, data }
const TTL = 6 * 3600 * 1000;
async function riot(url, { ttl = TTL } = {}) {
  if (!key) throw new Error('pas de clé API Riot');
  const c = cache.get(url);
  if (c && Date.now() - c.at < ttl) return c.data;
  for (let attempt = 0; attempt < 2; attempt++) {
    await slot();
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 15000);
    let res;
    try { res = await doFetch(url, { signal: ctrl.signal, headers: { 'X-Riot-Token': key, Accept: 'application/json' } }); }
    finally { clearTimeout(t); }
    if (res.status === 429 && attempt === 0) { await new Promise((r) => setTimeout(r, Math.min(10, +(res.headers.get('retry-after') || 2)) * 1000)); continue; }
    if (res.status === 404) { cache.set(url, { at: Date.now(), data: null }); return null; }
    if (res.status === 401 || res.status === 403) throw new Error('clé API Riot refusée (expirée ou invalide)');
    if (!res.ok) throw new Error(`API Riot : HTTP ${res.status}`);
    const data = await res.json();
    cache.set(url, { at: Date.now(), data });
    return data;
  }
  throw new Error('API Riot : trop de requêtes');
}

// ---------- Données joueur ----------
async function account(riotId, region = 'euw') {
  const [name, tag] = String(riotId).split('#');
  if (!name || !tag) return null;
  const [, zone] = PLATFORM[region] ?? PLATFORM.euw;
  return riot(`https://${zone}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(name.trim())}/${encodeURIComponent(tag.trim())}`, { ttl: 24 * 3600 * 1000 });
}

// { champId: points } pour tous les champions du joueur
async function masteries(puuid, region, byKey) {
  const [pf] = PLATFORM[region] ?? PLATFORM.euw;
  const list = await riot(`https://${pf}.api.riotgames.com/lol/champion-mastery/v4/champion-masteries/by-puuid/${puuid}`);
  const out = {};
  for (const m of list ?? []) { const id = byKey.get(String(m.championId)); if (id) out[id] = m.championPoints; }
  return out;
}

async function soloRank(puuid, region) {
  const [pf] = PLATFORM[region] ?? PLATFORM.euw;
  const list = await riot(`https://${pf}.api.riotgames.com/lol/league/v4/entries/by-puuid/${puuid}`, { ttl: 30 * 60 * 1000 });
  const s = (list ?? []).find((e) => e.queueType === 'RANKED_SOLO_5x5');
  if (!s) return null;
  return { tier: s.tier, division: s.rank, lp: s.leaguePoints, queue: 'SOLORANKED', wins: s.wins, losses: s.losses, hot: !!s.hotStreak, veteran: !!s.veteran, fresh: !!s.freshBlood, inactive: !!s.inactive };
}

// Ajoute la maîtrise (et le rang si op.gg n'a rien donné) à un joueur déjà lu sur op.gg / dpm.lol
async function enrichPlayer(p, region, byKey) {
  if (!key || !p?.riotId) return p;
  try {
    const acc = await account(p.riotId, region);
    if (!acc?.puuid) return { ...p, riot: 'compte introuvable sur l’API Riot' };
    const [mastery, rank] = await Promise.all([masteries(acc.puuid, region, byKey), p.rank?.tier ? null : soloRank(acc.puuid, region).catch(() => null)]);
    const out = { ...p, mastery, riot: `maîtrise de ${Object.keys(mastery).length} champions (API Riot)` };
    if (rank && !p.rank?.tier) {
      out.rank = { ...(p.rank ?? {}), ...rank };
      const apex = ['MASTER', 'GRANDMASTER', 'CHALLENGER'].includes(rank.tier);
      out.tier = `${rank.tier[0]}${rank.tier.slice(1).toLowerCase()} ${apex ? '' : rank.division ?? ''} ${rank.lp} LP`.replace(/\s+/g, ' ');
      if (out.error) out.error = null;
    }
    return out;
  } catch (e) { return { ...p, riot: e.message }; }
}

async function testKey() {
  if (!key) return { ok: false, msg: 'aucune clé enregistrée' };
  try { await riot('https://euw1.api.riotgames.com/lol/status/v4/platform-data', { ttl: 0 }); return { ok: true, msg: 'clé valide' }; }
  catch (e) { return { ok: false, msg: e.message }; }
}

module.exports = { initKey, saveKey, hasKey, testKey, enrichPlayer, account, masteries, soloRank, PLATFORM };
