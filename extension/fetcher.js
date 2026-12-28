/*
 * fetcher.js — CORSプロキシ経由でのRSS/Atomフィード取得処理
 *
 * app.js本体（ページ／タブ側）と、Chrome拡張機能のService Worker
 * (background.js、classic scriptとしてimportScripts経由で読み込む)
 * の両方から使う共通モジュール。
 *
 * ページ側ではfetchRSSRaw()の後にparseRSS()（parser.js、DOMParser使用）
 * をそのまま呼べるが、Service WorkerにはDOMParserが無いため、
 * background.js側はfetchRSSRaw()で取得した生データをオフスクリーン
 * ドキュメントに渡してパースする（parseFeedViaOffscreen()）。
 *
 * loadingCount / updateFetchStatus はページ側UIの状態表示用で、
 * Service Workerには存在しないため、存在する場合のみ呼び出す。
 */

// 200 OKでも、YouTube側のレート制限・プロキシ側のキャッシュ等の理由で
// 実際のフィード内容ではなく空・エラーページ等が返ってくることがある。
// <entry>/<item>タグが1つも含まれていない場合はフィードとして無効とみなし
// 失敗扱いにする（そうすることで次のプロキシへのフォールバックが働き、
// 「エラーにはならないが実質空」の結果を無言で成功扱いにしてしまうのを防ぐ）。
function looksLikeFeed(text){
  return /<entry[\s>]|<item[\s>]/i.test(text || '');
}

/*
 * ── 自動取得が止まっていないかの見張り ──
 * 画面側（app.jsのcheckFetchHealth）と拡張機能の裏側（background.js）の両方から使う。
 * 予定の間隔を大きく過ぎても取得できていないチャンネル（遅れ）を数え、2割以上（最低5件）
 * なら異常とみなす。動画を1本も取得できず失敗しているもの（消えたチャンネル等）は数えない。
 */
const HEALTH_INTERVAL_MIN = {'5分':5, '15分':15, '30分':30, '1時間':60, '6時間':360, '1日':1440};
function fetchHealth(list, now){
  let total = 0, late = 0, failed = 0, lastOk = 0;
  for(const f of list || []){
    const min = HEALTH_INTERVAL_MIN[f.freq];
    if(!min || f.suspended) continue;
    if(f.error && !(f.posts && f.posts.length)) continue;
    total++;
    lastOk = Math.max(lastOk, f.lastFetched || 0);
    const since = f.lastFetched || f.registeredAt || now;
    if(now - since > (min * 1.5 + 60) * 60000){ late++; if(f.error) failed++; }
  }
  return {total, late, failed, lastOk, bad: late >= 5 && late >= total * 0.2};
}
// PCのスリープ明けやアプリを開いた直後は遅れていて当然なので、続けて1時間動いていてから判定する。
// state: {since, last}。見張りの間隔が15分以上空いたら、止まっていたとみなして数え直す
const HEALTH_WARMUP_MS = 60 * 60 * 1000;
function healthAwake(state, now){
  const s = state && now >= state.last && now - state.last < 15 * 60 * 1000 ? {since: state.since, last: now} : {since: now, last: now};
  return {state: s, ready: s.since <= now - HEALTH_WARMUP_MS};
}

const PROXIES = [
  async url => {
    const r = await fetch(`https://api.allorigins.win/get?url=${encodeURIComponent(url)}`, {signal:AbortSignal.timeout(12000)});
    if(!r.ok) throw new Error(`allorigins HTTP ${r.status}`);
    const j = await r.json();
    const t = j.contents || '';
    if(!looksLikeFeed(t)) throw new Error('allorigins: フィード内容が空でした');
    return t;
  },
  async url => {
    // corsproxy.ioは無料利用が終了し、現在は常に401（APIキー必須）を返すため
    // 代わりにcodetabs.comの無料CORSプロキシを使用する。
    const r = await fetch(`https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`, {signal:AbortSignal.timeout(12000)});
    if(!r.ok) throw new Error(`codetabs HTTP ${r.status}`);
    const t = await r.text();
    if(!looksLikeFeed(t)) throw new Error('codetabs: フィード内容が空でした');
    return t;
  },
  async url => {
    const r = await fetch(`https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(url)}`, {signal:AbortSignal.timeout(12000)});
    if(!r.ok) throw new Error(`rss2json HTTP ${r.status}`);
    const j = await r.json();
    if(j.status !== 'ok') throw new Error('rss2json: ' + (j.message||'error'));
    if(!Array.isArray(j.items) || !j.items.length) throw new Error('rss2json: フィード内容が空でした');
    return {rss2json: j};
  },
  async url => {
    const r = await fetch(`https://feedproxy.google.com/${encodeURIComponent(url)}`, {signal:AbortSignal.timeout(12000)});
    if(!r.ok) throw new Error(`feedproxy HTTP ${r.status}`);
    const t = await r.text();
    if(!looksLikeFeed(t)) throw new Error('feedproxy: フィード内容が空でした');
    return t;
  },
];
const PROXY_NAMES = ['allorigins', 'codetabs', 'rss2json', 'feedproxy'];
let lastUsedProxy = '';

// Chrome拡張機能の特権コンテキスト（Service Worker／chrome-extension://で開いた
// ページ）で実行中かどうか。拡張機能はmanifest.jsonのhost_permissionsにより、
// 通常のWebページと違ってCORSを気にせず直接fetchできる（要host_permissions）。
// 普通のWebページ（GitHub Pages版）では常にfalseになり、従来通りプロキシ必須。
const isExtensionContext = typeof chrome !== 'undefined' && !!(chrome.runtime && chrome.runtime.id);

const proxyCooldownUntil = [0, 0, 0, 0];
const PROXY_COOLDOWN_MS = 5 * 60 * 1000; // 5分
let proxyRotation = 0; // チャンネルごとに開始プロキシをずらす

// エラーメッセージを分かりやすい日本語に整形（429→レート制限など）
function humanizeProxyError(msg){
  msg = msg || 'エラー';
  if(/\b429\b/.test(msg)) return 'レート制限';
  if(/Failed to fetch|NetworkError|ERR_FAILED/i.test(msg)) return 'ネットワーク失敗';
  if(/timeout|aborted|signal/i.test(msg)) return 'タイムアウト';
  const m = msg.match(/HTTP (\d{3})/);
  if(m){
    if(m[1]==='403') return 'アクセス拒否';
    if(m[1]==='500'||m[1]==='502'||m[1]==='503') return 'サーバーエラー';
    return `エラー(${m[1]})`;
  }
  return msg.length > 24 ? msg.slice(0,24)+'…' : msg;
}

// 直近のフェッチで各プロキシがどうだったか（doFetchがログに使う）
let lastProxyAttempts = [];

// resolveYouTubeFeed()の最終手段（チャンネルページHTMLからchannelIdを抜き出す）専用の
// 生HTML取得関数。fetchRSSRaw()はRSS/Atomフィードの中身であること（looksLikeFeed）を
// 検証するため、HTMLページの取得には使えない — <entry>/<item>を含まないHTMLは
// 常に「フィード内容が空でした」として失敗扱いになり、この経路は事実上一度も
// 成功しない状態になっていた。ここではフィード判定を行わず、ある程度の長さの
// レスポンスが返ってくれば成功とみなす。
async function fetchHtmlViaProxy(url){
  const attempts = [];
  if(isExtensionContext){
    try{
      const r = await fetch(url, {signal:AbortSignal.timeout(10000)});
      if(r.ok){
        const t = await r.text();
        if(t && t.length > 500){ attempts.push({proxy:'direct', ok:true}); lastProxyAttempts = attempts; return t; }
      }
      attempts.push({proxy:'direct', ok:false, reason:`HTTP ${r.status}`});
    }catch(e){ attempts.push({proxy:'direct', ok:false, reason:humanizeProxyError(e?.message)}); }
  }
  // allorigins はタイムアウト・一時的なネットワークエラーで失敗することが多い
  // 実測が多かったため、1回だけ短い間隔を空けて再試行する。
  for(let attempt=0; attempt<2; attempt++){
    try{
      const r = await fetch(`https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`, {signal:AbortSignal.timeout(12000)});
      if(r.ok){
        const t = await r.text();
        if(t && t.length > 500){ attempts.push({proxy:'allorigins', ok:true}); lastProxyAttempts = attempts; return t; }
        attempts.push({proxy:'allorigins', ok:false, reason:'内容が空でした'});
        break;
      } else {
        attempts.push({proxy:'allorigins', ok:false, reason:`HTTP ${r.status}`});
        break;
      }
    }catch(e){
      attempts.push({proxy:'allorigins', ok:false, reason:humanizeProxyError(e?.message)});
      if(attempt===0) await new Promise(res=>setTimeout(res, 1500));
    }
  }
  try{
    // corsproxy.ioは無料利用が終了し常に401を返すため、codetabs.comを使う。
    const r = await fetch(`https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`, {signal:AbortSignal.timeout(12000)});
    if(r.ok){
      const t = await r.text();
      if(t && t.length > 500){ attempts.push({proxy:'codetabs', ok:true}); lastProxyAttempts = attempts; return t; }
      attempts.push({proxy:'codetabs', ok:false, reason:'内容が空でした'});
    } else {
      attempts.push({proxy:'codetabs', ok:false, reason:`HTTP ${r.status}`});
    }
  }catch(e){ attempts.push({proxy:'codetabs', ok:false, reason:humanizeProxyError(e?.message)}); }
  lastProxyAttempts = attempts;
  throw new Error(attempts.map(a=>`${a.proxy}:${a.ok?'OK':a.reason}`).join(' / ') || 'HTMLページの取得に失敗');
}

// CORSプロキシを介さない直接取得（対応しているサイトのみ成功する）
async function fetchDirect(url){
  const r = await fetch(url, {signal:AbortSignal.timeout(8000), mode:'cors'});
  if(!r.ok) throw new Error(`direct HTTP ${r.status}`);
  const text = await r.text();
  if(!looksLikeFeed(text)) throw new Error('direct: フィード内容が空でした');
  return text;
}

// opts.ignoreCooldown: 休止中のプロキシも含めて全て試す（登録時の確認など、
// 1回きりで確実に結果が欲しい場面用。定期取得では休止判定を尊重する）
async function fetchRSSRaw(url, opts){
  const ignoreCooldown = !!(opts && opts.ignoreCooldown);
  let lastErr;
  const n = PROXIES.length;
  const attempts = []; // {proxy, ok, reason}

  // まずCORSプロキシを使わず直接取得を試す。
  // 対応しているサイト（多くの一般ブログ・ポッドキャストフィードなど）なら、
  // プロキシを経由せず高速かつ直接取得できる。
  // 通常のWebページ（GitHub Pages版）ではYouTubeはCORSに対応しておらず
  // 必ず失敗するとわかっているため、無駄な試行・ログを避けてプロキシへ直行する。
  // ただしChrome拡張機能側（isExtensionContext）はhost_permissionsにより
  // CORS制限を受けずに直接fetchできるため、YouTubeでも直接取得を試す。
  if(isExtensionContext || !/youtube\.com/i.test(url)){
    try{
      lastUsedProxy = 'direct';
      if(typeof loadingCount !== 'undefined' && loadingCount > 0 && typeof updateFetchStatus === 'function') updateFetchStatus();
      const result = await fetchDirect(url);
      attempts.push({proxy:'direct', ok:true});
      lastProxyAttempts = attempts;
      return result;
    }catch(e){
      attempts.push({proxy:'direct', ok:false, reason:humanizeProxyError(e?.message)});
    }
  }

  const now0 = Date.now();

  // 全プロキシが休止中の場合、以前は最も早く明ける1つだけ試してすぐ諦めていたが、
  // どうせ失敗覚悟の状況なので、休止期限が近い順に全プロキシを試してから諦める
  // （休止判定はこちら側の自己申告的なクールダウンであり、実際には空いている
  // 可能性もあるため、無駄でも試す方が成功率が上がる）。
  const available = [];
  for(let i=0; i<n; i++) if(now0 >= proxyCooldownUntil[i]) available.push(i);
  if(available.length === 0 && !ignoreCooldown){
    const order2 = Array.from({length:n}, (_,i)=>i).sort((a,b)=>proxyCooldownUntil[a]-proxyCooldownUntil[b]);
    for(const i of order2){
      const pname = PROXY_NAMES[i] || `p${i}`;
      lastUsedProxy = pname;
      if(typeof loadingCount !== 'undefined' && loadingCount > 0 && typeof updateFetchStatus === 'function') updateFetchStatus();
      try{
        const r = await PROXIES[i](url);
        attempts.push({proxy:pname, ok:true});
        lastProxyAttempts = attempts;
        return r;
      }catch(e){
        attempts.push({proxy:pname, ok:false, reason:humanizeProxyError(e?.message)});
      }
    }
    lastProxyAttempts = attempts;
    throw new Error(`全プロキシ休止中 — ${attempts.map(a=>`${a.proxy}:${a.reason}`).join(' / ')}`);
  }

  // 優先度順の試行順を組み立てる（feedproxyは常に最後）
  const preferred = [];
  for(let i=0;i<n;i++) if(PROXY_NAMES[i] !== 'feedproxy') preferred.push(i);
  const deprioritized = [];
  for(let i=0;i<n;i++) if(PROXY_NAMES[i] === 'feedproxy') deprioritized.push(i);
  const rot = proxyRotation % (preferred.length || 1);
  proxyRotation++;
  const order = preferred.slice(rot).concat(preferred.slice(0, rot)).concat(deprioritized);
  for(let k=0; k<order.length; k++){
    const i = order[k];
    const pname = PROXY_NAMES[i] || `p${i}`;
    // クールダウン中のプロキシはスキップ（ログには残さない）
    if(!ignoreCooldown && Date.now() < proxyCooldownUntil[i]) continue;
    lastUsedProxy = pname;
    if(typeof loadingCount !== 'undefined' && loadingCount > 0 && typeof updateFetchStatus === 'function') updateFetchStatus();
    try{
      const result = await PROXIES[i](url);
      attempts.push({proxy:pname, ok:true});
      lastProxyAttempts = attempts;
      return result; // string or {rss2json:...}
    }catch(e){
      lastErr = e;
      const reason = humanizeProxyError(e?.message);
      attempts.push({proxy:pname, ok:false, reason});
      // レート制限・アクセス拒否・認証必須・ネットワーク失敗ならそのプロキシを一定時間休ませる
      // （403/401は特定チャンネルの一時的な問題ではなく、プロキシ側がこの接続元からの
      // アクセスを継続的に拒否している、またはAPIキーが必須になったケースが大半のため、
      // 429と同様に休止対象とする）
      if(/\b429\b/.test(e?.message||'') || /\b403\b/.test(e?.message||'') || /\b401\b/.test(e?.message||'') || /Failed to fetch|NetworkError|ERR_FAILED/i.test(e?.message||'')){
        proxyCooldownUntil[i] = Date.now() + PROXY_COOLDOWN_MS;
      }
    }
  }
  lastProxyAttempts = attempts;
  const detail = attempts.map(a=>`${a.proxy}:${a.ok?'OK':a.reason}`).join(' / ');
  throw new Error(detail || '全プロキシ失敗');
}
