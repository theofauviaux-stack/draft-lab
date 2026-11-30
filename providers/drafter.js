// drafter.lol : import d'une série (Bo3 / Bo5 Fearless) depuis un lien de draft.
// Le site protège son API (balise anti-robot + parfois connexion ou petit puzzle) : on charge la page dans
// une fenêtre Chromium cachée, comme un vrai navigateur, et on lit la réponse de /api/draft-view/<id>
// (toutes les games de la série en une fois). Si le site demande une connexion ou une vérification,
// la fenêtre est montrée : l'import reprend tout seul dès que c'est fait.
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

function parseLink(input) {
  const m = String(input ?? '').match(/drafter\.lol\/(?:[a-z]{2}\/)?draft\/([A-Za-z0-9_-]+)/i);
  return m ? m[1] : null;
}

// Une game de la réponse : champions en clé Riot (« MonkeyKing »), cases vides = ''.
const S5 = [1, 2, 3, 4, 5];
function sideList(e, side, kind) {
  const flat = S5.map((i) => e?.[`${side}${kind}${i}`]);
  if (flat.some((x) => typeof x === 'string')) return flat.map((x) => (typeof x === 'string' ? x : ''));
  const nested = e?.draft?.[kind.toLowerCase()]?.[side] ?? e?.[kind.toLowerCase()]?.[side];
  if (nested) return S5.map((i) => { const x = Array.isArray(nested) ? nested[i - 1] : nested[String(i)]; return typeof x === 'string' ? x : ''; });
  const arr = e?.[`${side}${kind}s`];
  if (Array.isArray(arr)) return S5.map((i) => (typeof arr[i - 1] === 'string' ? arr[i - 1] : ''));
  return ['', '', '', '', ''];
}
function normalize(json) {
  const drafts = Array.isArray(json?.drafts) ? json.drafts : [];
  return drafts.map((e, k) => {
    const src = [e, e?.state, e?.draft].filter(Boolean);
    const pick = (keys) => { for (const s of src) for (const key of keys) if (typeof s[key] === 'string' && s[key].trim()) return s[key].trim(); return ''; };
    const one = (side) => {
      let picks = sideList(e, side, 'Pick'), bans = sideList(e, side, 'Ban');
      if (!picks.some(Boolean) && e?.state) { picks = sideList(e.state, side, 'Pick'); bans = sideList(e.state, side, 'Ban'); }
      return { picks, bans, name: pick(side === 'blue' ? ['blueName', 'drafterBlue', 'team1Name'] : ['redName', 'drafterRed', 'team2Name']) };
    };
    return { game: Number(e?.gameNumber) || k + 1, id: e?.draftId ?? null, done: e?.done ?? null, blue: one('blue'), red: one('red') };
  }).sort((a, b) => a.game - b.game);
}

async function fetchDrafterSeries(input) {
  const id = parseLink(input);
  if (!id) return { error: 'lien drafter.lol non reconnu (il doit ressembler à https://drafter.lol/draft/XXXXXXXX)' };
  const { BrowserWindow } = require('electron');
  const w = new BrowserWindow({
    show: false, width: 1280, height: 860, title: 'drafter.lol — import de la série',
    webPreferences: { sandbox: true, contextIsolation: true, partition: 'persist:drafter', backgroundThrottling: false }
  });
  w.webContents.setUserAgent(UA);
  w.setMenuBarVisibility(false);
  const api = `/api/draft-view/${id}`;
  return new Promise((resolve) => {
    let finished = false, shown = false, timer = null;
    const done = (res) => {
      if (finished) return; finished = true;
      clearTimeout(timer);
      try { w.webContents.debugger.detach(); } catch {}
      try { w.destroy(); } catch {}
      resolve(res);
    };
    const arm = (ms, msg) => { clearTimeout(timer); timer = setTimeout(() => done({ error: msg }), ms); };
    arm(45000, 'drafter.lol ne répond pas');
    const handle = (json) => {
      if (finished || !json) return;
      if (json.status === 'ok') {
        const games = normalize(json);
        return done(games.length ? { id, games } : { error: 'aucune game trouvée dans cette série' });
      }
      if (['signin', 'captcha', 'blocked'].includes(json.status) && !shown) {
        // connexion ou vérification demandée : on montre la page, l'import reprend tout seul ensuite
        shown = true;
        w.setTitle('drafter.lol — connecte-toi ou valide la vérification : l’import reprend tout seul');
        w.show(); w.focus();
        arm(5 * 60000, 'import drafter.lol abandonné (connexion ou vérification non faite)');
      }
    };
    w.on('closed', () => done({ error: 'import annulé (fenêtre drafter.lol fermée)' }));
    // lecture des réponses de l'API au moment où la page les reçoit
    const dbg = w.webContents.debugger;
    const pending = new Map();
    try {
      dbg.attach('1.3');
      dbg.sendCommand('Network.enable').catch(() => {});
      dbg.on('message', (_e, method, p) => {
        if (method === 'Network.responseReceived') {
          const u = p.response?.url ?? '';
          if (u.includes(api) && !/\/(mark|captcha)\b/.test(u.split(api)[1] ?? '')) pending.set(p.requestId, true);
        } else if (method === 'Network.loadingFinished' && pending.has(p.requestId)) {
          pending.delete(p.requestId);
          dbg.sendCommand('Network.getResponseBody', { requestId: p.requestId })
            .then((r) => { try { handle(JSON.parse(r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body)); } catch {} })
            .catch(() => {});
        }
      });
    } catch {}
    // plan B : si la page n'a rien demandé, on appelle l'API depuis la page (mêmes cookies)
    w.webContents.on('did-finish-load', () => {
      setTimeout(async () => {
        if (finished || shown) return;
        try {
          const json = await w.webContents.executeJavaScript(`fetch(${JSON.stringify(api)}, { cache: 'no-store' }).then((r) => r.json()).catch(() => null)`);
          handle(json);
        } catch {}
      }, 7000);
    });
    w.loadURL(`https://drafter.lol/draft/${id}`).catch(() => {});
  });
}

module.exports = { fetchDrafterSeries, parseLink, normalize };
