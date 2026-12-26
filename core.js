// 旅アプリ「たびすけ」（travel/。Issue #53）の、DOM に触らない部品。
// 送り先は Anthropic の Messages API だけ（ページの CSP でも connect-src をそこと同じ住所だけに絞る）。キーは URL に入れない。
// 「ウェブで調べる」を入れると、検索の語が Anthropic を通して検索の会社へ渡る（検索は Anthropic のサーバーが行う。#68）。
// 作りはゲーム工房（game_studio/core.js）を元にした（送り方・モデルの並び・使った額の概算）。
// ブラウザでは window.CL_TRAVEL に、Node（テスト）では module.exports に出す。
(function (root) {
  "use strict";

  // モデルの系統と版（claude_models.js）。画面では系統を選び、送る時にいちばん新しい版にする
  const M = typeof module !== "undefined" && module.exports ? require("./claude_models.js") : root.CL_CLAUDE;

  // アプリのバージョン。sw.js の VERSION と同じ文字にする（テストで確かめる）。中身を変えたら両方を上げる。
  const APP_VERSION = "crypto_lab_travel-v30";
  function parseSwVersion(text) {
    const m = /const VERSION = "([^"]+)"/.exec(String(text || ""));
    return m ? m[1] : null;
  }
  /** a が b より古いバージョンか（末尾の v の後ろの数で比べる。数が読めなければ false）。配るサイトは、出した直後に前のファイルを返すことがある（#196） */
  function isOlder(a, b) {
    const n = (v) => { const m = /-v(\d+)$/.exec(String(v || "")); return m ? +m[1] : NaN; };
    return n(a) < n(b);
  }
  function shortVersion(v) { return String(v || "").replace(/^crypto_lab_travel-/, ""); }

  const ENDPOINT = "https://api.anthropic.com/v1/messages";
  const PLAN_MAX_TOKENS = 12000;
  const BLOG_MAX_TOKENS = 6000;
  const MAX_MESSAGE = 4000;
  const DEFAULT_MODEL = M.DEFAULT_LINE;
  const MODELS = [
    ["sonnet", "Sonnet（既定。出来と値段のつり合い）"],
    ["haiku", "Haiku（安くて速い）"],
    ["opus", "Opus（丁寧。高い）"],
    ["fable", "Fable（いちばん高性能。いちばん高い）"]
  ];

  function validModel(m) { return typeof m === "string" && m.length > 0 && m.length <= 100 && /^[A-Za-z0-9._-]+$/.test(m); }
  function validKey(k) { return typeof k === "string" && k.length >= 10 && k.length <= 300 && /^[\x21-\x7e]+$/.test(k); }

  /** 設定と中身から、送る先・見出し・中身を作る。 */
  function buildRequest(s, o) {
    if (!validKey(s.apiKey)) throw new Error("API キーが入っていないか、形が違います（⚙️ 設定で入れてください）");
    if (!validModel(s.model)) throw new Error("モデルの名前は、英数字と - . _ だけです（⚙️ 設定で選んでください）");
    return {
      url: ENDPOINT,
      headers: {
        "content-type": "application/json",
        "x-api-key": s.apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true"
      },
      // 指示文は毎回同じなので、取り置き（prompt caching）の印を付ける（#100）。続き・調べものの続きを頼むときに読み直しが速く・安くなる。
      // 短すぎて取り置けないときは、印は無視されるだけ。stream は書きながら受け取る（#100。返事の一言・調べている語・進み具合を先に出す）
      body: Object.assign({ model: s.model, max_tokens: o.maxTokens, system: systemBlocks(o.system), messages: o.messages },
        o.tools && o.tools.length ? { tools: o.tools } : {}, o.stream ? { stream: true } : {})
    };
  }
  function systemBlocks(text) {
    return typeof text === "string" && text ? [{ type: "text", text, cache_control: { type: "ephemeral" } }] : text;
  }

  // ---- 返事を書きながら受け取る（#100）----
  // Messages API の stream（Server-Sent Events）を読み、stream で無いときと同じ形の返事（content・stop_reason・usage）に組み立てる。
  // 途中でも、そこまでの文（text）と、ウェブで調べている語（searches）が分かる。チャットの画面が速く見えるのは、この書きながら出す形のため。
  function streamReader() {
    let buf = "", msg = { content: [], stop_reason: null, usage: {} }, stopped = false, error = null;
    const partial = {};
    const searches = [];
    function onEvent(ev) {
      if (!ev || typeof ev.type !== "string") return;
      const b = msg.content[ev.index];
      switch (ev.type) {
        case "message_start":
          if (ev.message) msg = Object.assign({}, ev.message, { content: [], usage: Object.assign({}, ev.message.usage) });
          break;
        case "content_block_start":
          msg.content[ev.index] = JSON.parse(JSON.stringify(ev.content_block || {}));
          if (msg.content[ev.index].type === "text" && typeof msg.content[ev.index].text !== "string") msg.content[ev.index].text = "";
          if ("input" in msg.content[ev.index]) partial[ev.index] = "";
          break;
        case "content_block_delta": {
          const d = ev.delta || {};
          if (!b) break;
          if (d.type === "text_delta") b.text = (b.text || "") + (d.text || "");
          else if (d.type === "input_json_delta") partial[ev.index] = (partial[ev.index] || "") + (d.partial_json || "");
          else if (d.type === "thinking_delta") b.thinking = (b.thinking || "") + (d.thinking || "");   // 止まった返事の続きでは、考えも署名も受け取ったまま返す
          else if (d.type === "signature_delta") b.signature = (b.signature || "") + (d.signature || "");
          else if (d.type === "citations_delta" && d.citation) (b.citations = b.citations || []).push(d.citation);
          break;
        }
        case "content_block_stop":
          if (b && ev.index in partial) {
            if (partial[ev.index]) { try { b.input = JSON.parse(partial[ev.index]); } catch (e) { /* 読めなければ始めの形のまま */ } }
            delete partial[ev.index];
            if (b.type === "server_tool_use" && b.name === "web_search" && b.input && typeof b.input.query === "string") searches.push(b.input.query.slice(0, 120));
          }
          break;
        case "message_delta":
          if (ev.delta && "stop_reason" in ev.delta) msg.stop_reason = ev.delta.stop_reason;
          if (ev.usage) for (const k of Object.keys(ev.usage)) if (ev.usage[k] !== null && ev.usage[k] !== undefined) msg.usage[k] = ev.usage[k];
          break;
        case "message_stop": stopped = true; break;
        case "error": error = (ev.error && ev.error.message) || "（説明なし）"; break;
      }
    }
    function eat(block) {
      const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (!data) return;
      try { onEvent(JSON.parse(data)); } catch (e) { /* 読めない行は飛ばす */ }
    }
    return {
      /** 受け取った文字の塊を足す（途中で切れた行は次の塊とつなぐ）。 */
      push(chunk) {
        buf += String(chunk).replace(/\r\n?/g, "\n");
        let k;
        while ((k = buf.indexOf("\n\n")) >= 0) { eat(buf.slice(0, k)); buf = buf.slice(k + 2); }
      },
      /** 終わり。残りを読む。 */
      end() { if (buf.trim()) eat(buf); buf = ""; },
      message() { return Object.assign({}, msg, { content: msg.content.filter(Boolean) }); },
      text() { return msg.content.map((b) => (b && b.type === "text" && typeof b.text === "string" ? b.text : "")).join(""); },
      searches() { return searches.slice(); },
      stopped() { return stopped; },
      error() { return error; }
    };
  }

  /** 書いている途中の予定の返事から、はじめの一言（say）と、書き終えた日（days）・項目（items）の数を数える（#100）。 */
  function planProgress(text) {
    text = String(text || "");
    // JSON の書き出しは囲み（```）か、囲みを付けずに { から書き始めたとき
    let k = text.indexOf("```");
    if (k < 0 && /^\s*\{/.test(text)) k = text.indexOf("{");
    const json = k >= 0 ? text.slice(k) : "";
    // 変わった日だけを返す形（#103）なら、いま書いている日の番号（n）も
    const ns = json.match(/"n"\s*:\s*(\d+)/g) || [];
    return {
      say: (k >= 0 ? text.slice(0, k) : text).replace(/`+\s*$/, "").trim(),
      writing: k >= 0,
      days: (json.match(/"label"\s*:/g) || []).length,
      items: (json.match(/"kind"\s*:/g) || []).length,
      patch: /"patch"\s*:\s*true/.test(json),
      dayNo: ns.length ? +ns[ns.length - 1].replace(/\D/g, "") : 0
    };
  }

  // ウェブで調べる（#68）。検索は Anthropic のサーバーの側で行うので、このページの送り先は api.anthropic.com のまま。
  // 1 回の頼みで検索する回数の上限。検索 1 回ごとに費用がかかる（SEARCH_USD）。
  const SEARCH_MAX_USES = 5;
  const SEARCH_USD = 0.01;
  const WEB_SEARCH_TOOL = { type: "web_search_20250305", name: "web_search", max_uses: SEARCH_MAX_USES };
  /** 設定の「ウェブで調べる」。入れていない（古い設定）ときは入（#68 の返事で既定は入）。 */
  function searchOn(s) { return !(s && s.webSearch === false); }

  // 位置の自動の記録（足あと。#79）。たびすけを開いている間だけ、決めた間隔で今の位置をこの端末に残す。AI には送らない。
  const TRACK_INTERVALS = [1, 5, 10, 30];   // 分
  const TRACK_DEFAULT = 5;
  const TRACK_MAX = 3000;                   // 1 つの旅で残す点の上限（超えたら古い点から落とす）
  /** 設定の「位置を自動で記録する」。入れていない（古い設定）ときは入（#79 の返事で既定は入）。 */
  function trackOn(s) { return !(s && s.track === false); }
  /** 記録の間隔（分）。決まった値でなければ既定。 */
  function trackMinutes(s) { const m = s ? +s.trackMin : NaN; return TRACK_INTERVALS.includes(m) ? m : TRACK_DEFAULT; }
  /** 次の点を取る時か。last は前に取った（試した）時刻。時計が戻っていたら取る。 */
  function trackDue(last, now, minutes) { return !last || now < last || now - last >= minutes * 60000 - 5000; }
  /** 足あとに 1 点足した新しい並びを返す。形の違う点は足さない。 */
  function addTrack(list, pt, max) {
    const out = Array.isArray(list) ? list.slice() : [];
    const ok = pt && isFinite(pt.at) && typeof pt.lat === "number" && typeof pt.lng === "number" && isFinite(pt.lat) && isFinite(pt.lng) && Math.abs(pt.lat) <= 90 && Math.abs(pt.lng) <= 180;
    if (ok) out.push({ at: +pt.at, lat: pt.lat, lng: pt.lng });
    const n = max || TRACK_MAX;
    return out.length > n ? out.slice(out.length - n) : out;
  }
  /** その日（YYYY-MM-DD。端末の時刻）の足あと。時刻の順。 */
  function trackOfDay(list, date) {
    if (!date || !Array.isArray(list)) return [];
    return list.filter((p) => p && isFinite(p.at) && localDate(p.at) === date).sort((a, b) => a.at - b.at);
  }
  /** 足あとを残す旅。今日（端末の日付）が旅の日の予定を持つ旅で、選んでいる旅を先に見る。無ければ null（記録しない）。 */
  function trackTrip(trips, currentId, now) {
    const today = localDate(now);
    const has = (t) => !!(t && t.plan && Array.isArray(t.plan.days) && t.plan.days.some((d, i) => dayDate(t.plan, i) === today));
    const list = Array.isArray(trips) ? trips : [];
    return list.find((t) => t.id === currentId && has(t)) || list.find(has) || null;
  }

  /** 返事から文と、出力の上限で切れたか（cut）、途中で止まったか（paused。続きを頼む）、出典（sources）を取り出す。 */
  function readReply(v) {
    v = v || {};
    const blocks = Array.isArray(v.content) ? v.content : [];
    const text = blocks.map((b) => (b && b.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
    return { text, cut: v.stop_reason === "max_tokens", paused: v.stop_reason === "pause_turn", sources: readSources(blocks) };
  }

  // 返事が出力の上限で切れたとき（#94）: 切れた文を assistant に置いて続きを頼み、つなぐ。作りはゲーム工房（#49）を元にした。
  // 続きは MAX_CONTINUE 回まで（最初と合わせて 4 回）。続きの 1 回ごとに、送った文とそこまでの返事をもう一度送る分の費用がかかる。
  const MAX_CONTINUE = 3;
  const CONTINUE_PROMPT = "返事が出力の上限で途中で切れました。前置きや説明、囲みの書き出し（```json）を付けず、切れた文字のすぐ続きから書いてください。前に書いた所は繰り返さないでください。JSON の囲みの途中なら、書き終えたら ``` で閉じてください。";
  // 続きを頼んでも書き終わらなかったときの文。後ろに、頼んだもの（予定・ブログ）ごとの一言を足す
  const CUT_MESSAGE = "AI の返事が長すぎて、続きを " + MAX_CONTINUE + " 回頼んでも書き終わりませんでした。";
  const PLAN_CUT_HINT = "予定は変えていません。日数の多い旅は、1 日の項目を少なめにするよう頼むか（例: 「各日の項目は 6 つまで。ごはんの候補は 1 つ」）、旅を前半と後半の 2 つに分けて作ってください";
  const BLOG_CUT_HINT = "ブログは作っていません。ほかのモデルで試してください";
  /** 切れた返事の続きを頼むときの messages。送った messages の後ろに、切れた文（assistant）と続きの頼み（user）を足す。 */
  function continueMessages(messages, partial) {
    return (Array.isArray(messages) ? messages : []).concat([
      { role: "assistant", content: String(partial).replace(/\s+$/, "") },
      { role: "user", content: CONTINUE_PROMPT }
    ]);
  }
  /** 続きを前の文につなぐ。頼んでも付いてくる囲みの書き出しを外し、前の終わりと重なる所（20 字以上）は 1 つにする。 */
  function joinContinuation(prev, more) {
    prev = String(prev);
    more = String(more).replace(/^\s*```json[^\n]*\n/, "");
    // 送るときは終わりの空白を外しているので、重なりは外した形で探す。重ならなければ、外した空白はそのまま残す
    const head = prev.replace(/\s+$/, "");
    const max = Math.min(2000, head.length, more.length);
    for (let k = max; k >= 20; k--) {
      if (head.endsWith(more.slice(0, k))) return head + more.slice(k);
    }
    return prev + more;
  }

  /** http・https の住所だけを通す（ほかは ""）。 */
  function safeUrl(u) {
    if (typeof u !== "string" || u.length > 2000) return "";
    try { const x = new URL(u); return x.protocol === "https:" || x.protocol === "http:" ? x.href : ""; } catch (e) { return ""; }
  }
  /** 出典の一覧 [{url, title}]。文に付いた引用を先に、無ければ検索で見たページを。同じ住所は 1 つ。8 つまで。 */
  function readSources(blocks) {
    const cited = [], seen = [];
    for (const b of blocks || []) {
      if (!b) continue;
      if (b.type === "text" && Array.isArray(b.citations)) for (const c of b.citations) if (c && c.type === "web_search_result_location") cited.push(c);
      if (b.type === "web_search_tool_result" && Array.isArray(b.content)) for (const r of b.content) if (r && r.type === "web_search_result") seen.push(r);
    }
    const out = [];
    for (const x of cited.length ? cited : seen) {
      const url = safeUrl(x.url);
      if (!url || out.some((o) => o.url === url)) continue;
      out.push({ url, title: str(x.title, 120) || url });
      if (out.length >= 8) break;
    }
    return out;
  }

  /** 返事の中の ```json の囲みを読む。無ければ全体を JSON として読んでみる。読めなければ投げる。 */
  function readJsonBlock(text) {
    text = String(text || "");
    const m = /```json\s*\n([\s\S]*?)\n?```/.exec(text);
    let raw = m ? m[1] : text.trim();
    if (!m) {
      const a = raw.indexOf("{"), b = raw.lastIndexOf("}");
      if (a >= 0 && b > a) raw = raw.slice(a, b + 1);
    }
    let v;
    try { v = JSON.parse(raw); } catch (e) { throw new Error("AI の返事の JSON が読めませんでした: " + e.message); }
    const before = m ? text.slice(0, m.index).trim() : "";
    return { value: v, before };
  }

  // ---- 予定 ----
  // 予定の 1 つの項目の種類（ジャンル）。今日の画面の左右のフリップもこの並び（いま・マップ・比べるを足す）。
  const KINDS = [
    ["move", "交通", "🚃"],
    ["spot", "スポット", "📍"],
    ["meal", "ごはん", "🍚"],
    ["snack", "おやつ", "🍡"],
    ["bath", "お風呂", "♨️"],     // 銭湯・スーパー銭湯・日帰り温泉（#99）
    ["event", "イベント", "🎉"],  // 祭り・ライブ・展示・季節の催しなど、日や期間の決まったもの（#99）
    ["hotel", "宿", "🏨"],
    ["other", "そのほか", "📝"]   // いつも最後に置く（planKinds・findKind が最後を「そのほか」として使う）
  ];
  const OTHER_KIND = KINDS[KINDS.length - 1];
  const KIND_IDS = KINDS.map((k) => k[0]);
  // 予定ごとに足せるジャンル（#69）。AI がやりとりの中で、まとめて見たほうがよい塊（例: 温泉めぐり・お土産）を足す。
  // id は英小文字で始まる英数字と _（20 字まで）。決まったジャンルと札の名前（all・map・more・compare・pack〔持ち物。#115〕）とは重ねない。8 つまで。
  // cost は「💴 精算」の札（#116）
  const RESERVED_IDS = [...KIND_IDS, "all", "map", "more", "compare", "pack", "cost"];
  const MAX_CUSTOM_GENRES = 8;
  function normGenres(list) {
    const out = [];
    for (const g of Array.isArray(list) ? list : []) {
      if (!g || typeof g !== "object") continue;
      const id = str(g.id, 20).toLowerCase();
      if (!/^[a-z][a-z0-9_]{0,19}$/.test(id) || RESERVED_IDS.includes(id) || out.some((x) => x.id === id)) continue;
      const name = str(g.name, 12);
      if (!name) continue;
      const icon = [...str(g.icon, 16)].slice(0, 4).join("") || "🔖";
      out.push({ id, name, icon });
      if (out.length >= MAX_CUSTOM_GENRES) break;
    }
    return out;
  }
  /** 予定で足したジャンルを、KINDS と同じ [id, 名前, 絵] の形で。 */
  function extraKinds(plan) { return plan && Array.isArray(plan.genres) ? plan.genres.map((g) => [g.id, g.name, g.icon]) : []; }
  /** その予定で使えるジャンル（決まった KINDS の「そのほか」の前に、予定で足したもの）。 */
  function planKinds(plan) {
    const extra = extraKinds(plan);
    return extra.length ? [...KINDS.slice(0, -1), ...extra, OTHER_KIND] : KINDS;
  }
  function findKind(id, plan) { return planKinds(plan).find((x) => x[0] === id) || OTHER_KIND; }
  function kindLabel(id, plan) { const k = findKind(id, plan); return k[2] + " " + k[1]; }
  function kindIcon(id, plan) { return findKind(id, plan)[2]; }

  // 今日の画面で左右にめくるジャンル。all は時間どおりの全部
  const GENRES = [
    ["all", "いま", "⏱️"],
    ["meal", "ごはん", "🍚"],
    ["snack", "おやつ", "🍡"],
    ["spot", "スポット", "📍"],
    ["move", "交通", "🚃"],
    ["bath", "お風呂", "♨️"],
    ["event", "イベント", "🎉"],
    ["hotel", "宿", "🏨"],
    ["map", "マップ", "🗺️"],
    ["compare", "予定と実際", "⚖️"]
  ];
  // 下の送る欄のヒント（#69）。iPhone の幅で 1 行に収まる短さにする（2 行になると欄の高さで下が切れて読めない）。
  // 絵文字は付けない（💬 がボタンに見えるため）。くわしい説明は、予定が無いときの画面に出す。
  const PLACEHOLDERS = {
    newPlan: "旅のメモを書いて AI に送る",
    plan: "AI に直してほしいことを書く",
    memo: "メモ（AI に送らない）"
  };
  /** 今日の画面でめくるジャンル。予定で足したジャンルは「宿」のあと、「マップ」の前に入る。 */
  function planGenres(plan) {
    const k = GENRES.findIndex((g) => g[0] === "map");
    return [...GENRES.slice(0, k), ...extraKinds(plan), ...GENRES.slice(k)];
  }

  const PLAN_SYSTEM = [
    "あなたは旅の予定を作り、利用者のメッセージに合わせて直す係です。",
    "返事は、はじめに利用者への短い一言（3 行まで）を書き、そのあとに予定を 1 つの ```json の囲みで返してください。囲みの中は、予定の全体か、変わった所だけ（下の「変わった所だけを返す形」）のどちらかです。",
    "全体の JSON の形:",
    '{"title":"旅のタイトル","startDate":"YYYY-MM-DD か空","genres":[{"id":"gift","name":"お土産","icon":"🎁"}],"days":[{"date":"YYYY-MM-DD か空","label":"1 日目 京都","items":[',
    '{"time":"HH:MM","end":"HH:MM か空","kind":"move|spot|meal|snack|bath|event|hotel|other か genres の id","title":"名前","place":"地図で探せる場所の名前","lat":35.0,"lng":135.7,',
    '"hours":"営業時間","openDays":"営業日・定休日","price":"目安の値段","note":"ひとこと・名物・注意","shows":[{"time":"HH:MM","name":"ショー・パレード"}],',
    '"options":[{"name":"候補","mode":"train|shinkansen|bus|plane|ship|car|taxi|walk|bike か空","from":"乗る所・貸出の場所","to":"降りる所・返却の場所","depart":"HH:MM","arrive":"HH:MM","minutes":80,',
    '"price":"目安の値段","hours":"営業時間","openDays":"営業日・定休日","timetable":["HH:MM"],"note":"ひとこと"}]}]}],',
    '"specialties":[{"name":"名物","note":"どこで食べられるか"}],"notes":["持ち物や予約などのメモ"]}',
    // 変わった日だけを返させる（#103）。返事の時間の多くは書き出す長さで決まるので、日数分の 1 くらいに縮む
    "変わった所だけを返す形（今の予定があり、直す所が一部の日だけのときはこちらを使う。返事が短くなり、早く届く）:",
    '{"patch":true,"days":[{"n":2,"label":"2 日目 京都","items":[…その日の全部の項目…]}],"title":"変えたときだけ","specialties":[…変えたときだけ…]}',
    '- "patch":true を囲みのいちばん初めに書く。days には変えた日だけを書き、変えない日は書かない。予定を変えないときは {"patch":true} だけ。',
    "- n は今の予定の各日に付けた日の番号（1 から）。返す日には同じ n を必ず付け、番号を取り違えない。その日の date・label も今の予定と同じに書く（変えたときはその値）。",
    "- 返す日は、変えない項目も含めて、その日の項目を全部書く（その日は丸ごと置き換わる）。日の項目を全部消すときは \"items\":[] と書く。",
    "- title・startDate・genres・specialties・notes は、変えたときだけ書く（書いたものは丸ごと置き換わる。消すときは \"\" か [] を書く）。書かなければ今のまま。",
    "- 次のときはこの形を使わず、全体を返す: 今の予定が無い・日を足す・日を消す・日の順を入れ替える・旅の日付をずらす・全部を作り直す・半分より多くの日が変わる。",
    "決まり:",
    "- 利用者のメモ（タイトル・日数・行きたい所・ホテル・交通など）に無い所は、あなたが補う。朝・昼・晩のごはんは kind meal にし、候補を options に 2〜3 つ挙げる。おやつは kind snack。",
    "- 銭湯・スーパー銭湯・日帰り温泉は kind bath（入浴料を price、営業時間を hours に。宿の大浴場は宿の項目の note に書く）。祭り・花火・ライブ・展示・季節の催し・朝市など、日や期間の決まった催しは kind event（開催の期間か時間を hours に、入場料を price に）。",
    "- 観光スポットには営業時間（hours）と営業日・定休日（openDays。例: 「水曜休み」「年中無休」「土日祝のみ」）を書く。テーマパーク・動物園・水族館などでショー・パレードがあれば、その日の時刻と名前を shows に書く（12 まで）。ホテルは kind hotel。",
    "- 交通（kind move）は、項目の title に区間（例: 「京都 → 東京」）を書き、options に移動の案を 2〜4 つ挙げる（電車・新幹線・バス・飛行機・船など。mode に乗り物、from・to に乗る所・降りる所、depart・arrive に出発・到着の時刻、minutes にかかる分、price に料金）。予定で使う案を 1 つ目にし、項目の time・price もその案に合わせる。各案の timetable には、その区間で予定の時刻の前後に出る便の出発の時刻を 10 本まで（分からなければ空の配列）。歩いてすぐの移動は options を付けない。",
    "- レンタカーは kind move の項目にし、options に「貸出の場所・返却の場所・借りる時間」の組み合わせごとの案を挙げる（mode は car、name に会社とプラン、from に貸出の場所、to に返却の場所、depart・arrive に貸出・返却の時刻、minutes に借りる分、price に料金。乗り捨ての料金は price に含める）。",
    "- 画面で同じジャンルの項目を表にして比べるので、値段（price）は「1,200 円」「1 泊 15,000 円」「無料」のように円の金額で書く（分かる範囲で。候補の price も同じ）。",
    "- 時刻は 24 時間の HH:MM。各日の items は時刻の順。lat・lng は分かる範囲のおおよそ（分からなければ省く）。",
    "- 値の無い欄（空の文字・空の配列・null）は書かずに省く（返事が短くなり、早く届く）。今の予定も空の欄を省いて渡すので、無い欄は空として読む。中身のある欄は省かない。",
    "- 営業時間・値段は変わることがあるので、確かでないものは note に「要確認」と書く。",
    "- genres は、決まった種類（交通・スポット・ごはん・おやつ・お風呂・イベント・宿・そのほか）とは別に、まとめて見たほうがよい塊（例: お土産・美術館・体験）があるときに足すジャンル。お風呂・温泉とイベントは決まった種類（bath・event）を使い、genres には足さない。利用者に頼まれたとき、または同じ塊の項目が 3 つ以上あるときだけ足し、その項目の kind にその id を使う。id は英小文字で始まる英数字と _（20 字まで。move・spot・meal・snack・bath・event・hotel・other・all・map・more・compare・pack は使わない）、name は 6 字くらいまでの日本語、icon は絵文字 1 つ。8 つまで。要らなければ genres は空の配列。今の予定にある genres は、利用者が消してと書かない限り残す。",
    "- 旅の日付（startDate・date）は、利用者がメモかやりとりで書いた日付だけを使う（「来週の土曜」などは、メッセージの「今日の日付」から数える）。書かれていなければ、今日などの日付を作らずに startDate と date を空にし、返事の一言で「旅はいつからですか？（例: 12/20 から 2 泊）」のように日付を聞く（#70）。日付が分かったら startDate に入れる。",
    "- 利用者が直してほしいと書いた所だけを変え、ほかは残す。",
    "- 画面の文は日本語。"
  ].join("\n");
  // 「ウェブで調べる」の入・切で、予定の指示文の後ろに足す決まり（#68）
  const PLAN_SEARCH_NOTE = [
    "ウェブ検索（web_search）が使えます:",
    "- 営業時間・定休日・値段・予約の要否・期間限定のイベント・交通の時刻など、変わりやすいことは検索で確かめてから書く。検索は必要な所に絞り、1 回の返事で 5 回まで。",
    "- 検索で確かめたものには「要確認」を付けない。確かめられなかったものには付ける。",
    "- 返事の形（はじめの一言と、1 つの ```json の囲み）は変えない。JSON の中に出典の住所は書かない（出典は画面が別に出す）。"
  ].join("\n");
  const PLAN_NOSEARCH_NOTE = "今回はウェブ検索を使えません（利用者が設定で切っています）。知っている範囲で作り、変わりやすいことには「要確認」を付けてください。ネットにつながる機能が無いとは言わず、必要なら「⚙️ 設定の『ウェブで調べる』を入れると最新の情報で確かめられます」と伝えてください。";
  /** 予定を頼むときの指示文。 */
  function planSystem(search) { return PLAN_SYSTEM + "\n" + (search ? PLAN_SEARCH_NOTE : PLAN_NOSEARCH_NOTE); }

  function str(x, max) { return typeof x === "string" ? x.trim().slice(0, max || 300) : (typeof x === "number" && isFinite(x) ? String(x) : ""); }
  function num(x) { const n = typeof x === "string" ? parseFloat(x) : x; return typeof n === "number" && isFinite(n) ? n : null; }
  function hhmm(x) {
    const m = /^(\d{1,2})[:：](\d{2})/.exec(str(x, 10));
    if (!m) return "";
    const h = +m[1], mi = +m[2];
    return h <= 29 && mi < 60 ? String(h).padStart(2, "0") + ":" + m[2] : "";
  }
  function ymd(x) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str(x, 10)); return m ? m[0] : ""; }

  // 交通の案の乗り物（#98）。car はレンタカー（from＝貸出の場所、to＝返却の場所、minutes＝借りる時間）
  const MODES = [
    ["train", "電車", "🚃"], ["shinkansen", "新幹線", "🚄"], ["bus", "バス", "🚌"], ["plane", "飛行機", "✈️"], ["ship", "船", "⛴️"],
    ["car", "レンタカー", "🚗"], ["taxi", "タクシー", "🚕"], ["walk", "歩き", "🚶"], ["bike", "自転車", "🚲"]
  ];
  function modeOf(id) { return MODES.find((m) => m[0] === id) || null; }
  /** 乗り物の「🚃 電車」。分からなければ ""。 */
  function modeLabel(id) { const m = modeOf(id); return m ? m[2] + " " + m[1] : ""; }
  /** 候補を 1 つそろえる。交通の案では mode・from・to・depart・arrive・minutes・timetable を使う。 */
  function normOption(o) {
    o = o && typeof o === "object" ? o : {};
    const mode = typeof o.mode === "string" && modeOf(o.mode.trim().toLowerCase()) ? o.mode.trim().toLowerCase() : "";
    const min = num(o.minutes);
    const tt = (Array.isArray(o.timetable) ? o.timetable : []).map(hhmm).filter(Boolean);
    return {
      name: str(o.name, 120), price: str(o.price, 80), note: str(o.note, 300),
      mode, from: str(o.from, 120), to: str(o.to, 120), depart: hhmm(o.depart), arrive: hhmm(o.arrive),
      minutes: min !== null && min > 0 && min < 60 * 24 * 31 ? Math.round(min) : null,
      hours: str(o.hours, 120), openDays: str(o.openDays, 120),
      timetable: [...new Set(tt)].sort((a, b) => toMin(a) - toMin(b)).slice(0, 30)
    };
  }
  /** 案のかかる分（借りる分）。minutes が無ければ出発と到着の時刻から（日をまたげば 24 時間を足す）。分からなければ null。 */
  function optMinutes(o) {
    if (o && o.minutes) return o.minutes;
    if (!o || !o.depart || !o.arrive) return null;
    const d = toMin(o.arrive) - toMin(o.depart);
    return d > 0 ? d : d + 1440;
  }
  /** 分を「1 時間 20 分」「45 分」「2 日 3 時間」に。 */
  function durText(m) {
    if (m === null || m === undefined || !isFinite(m) || m <= 0) return "";
    m = Math.round(m);
    const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mi = m % 60;
    return [d ? d + " 日" : "", h ? h + " 時間" : "", mi ? mi + " 分" : ""].filter(Boolean).join(" ");
  }

  /** AI の予定を、画面で使う形にそろえる。変な値は捨てる。 */
  function normPlan(p) {
    p = p && typeof p === "object" ? p : {};
    const genres = normGenres(p.genres);
    const kindIds = [...KIND_IDS, ...genres.map((g) => g.id)];
    const days = (Array.isArray(p.days) ? p.days : []).slice(0, 30).map((d, i) => {
      d = d && typeof d === "object" ? d : {};
      const items = (Array.isArray(d.items) ? d.items : []).slice(0, 60).map((it) => {
        it = it && typeof it === "object" ? it : {};
        const lat = num(it.lat), lng = num(it.lng);
        const ok = lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
        return {
          time: hhmm(it.time), end: hhmm(it.end),
          kind: kindIds.includes(it.kind) ? it.kind : "other",
          title: str(it.title, 120) || "（名前なし）", place: str(it.place, 160),
          lat: ok ? lat : null, lng: ok ? lng : null,
          hours: str(it.hours, 120), price: str(it.price, 80), note: str(it.note, 600),
          // 営業日・定休日とショーの時刻（#98 の 2 つ目の頼み）。前の予定には無い（"" と空の並び）
          openDays: str(it.openDays, 120),
          shows: (Array.isArray(it.shows) ? it.shows : []).slice(0, 12).map((s) => ({ time: hhmm(s && s.time), name: str(s && s.name, 80) })).filter((s) => s.name).sort((a, b) => toMin(a.time) - toMin(b.time)),
          // 候補。値段（price）と、交通・レンタカーの比べる中身（mode・from・to・depart・arrive・minutes・timetable）・営業時間と営業日は #98 で足した
          options: (Array.isArray(it.options) ? it.options : []).slice(0, 6).map(normOption).filter((o) => o.name)
        };
      });
      items.sort((a, b) => toMin(a.time) - toMin(b.time));
      return { date: ymd(d.date), label: str(d.label, 60) || (i + 1) + " 日目", items };
    });
    return {
      title: str(p.title, 80) || "旅の予定",
      startDate: ymd(p.startDate),
      // 予定で足したジャンル {id, name, icon}。AI へは今の予定の JSON としてこの形のまま送り、同じ形で返ってくる
      genres,
      days,
      specialties: (Array.isArray(p.specialties) ? p.specialties : []).slice(0, 30).map((s) => ({ name: str(s && s.name, 80), note: str(s && s.note, 300) })).filter((s) => s.name),
      notes: (Array.isArray(p.notes) ? p.notes : []).slice(0, 30).map((n) => str(n, 300)).filter(Boolean)
    };
  }

  /** 空の欄（""・null・空の並び・空の箱）を外した写し（#100 の 2 つ目の頼み）。予定の項目は空の欄が多いので、AI へ送る文が短くなる
      （送る分の費用と、読み込む時間が減る）。中身のある欄は変えないので、AI が見る予定は同じ。0・false は残す。 */
  function compactJson(v) {
    // 並びの中の箱は、空になっても残す（日の並びがずれて「2 日目」が変わらないように）
    if (Array.isArray(v)) return v.map(compactJson).filter((x) => x !== "" && x !== null && x !== undefined);
    if (v && typeof v === "object") {
      const out = {};
      for (const k of Object.keys(v)) { const x = compactJson(v[k]); if (!isEmptyJson(x)) out[k] = x; }
      return out;
    }
    return v;
  }
  function isEmptyJson(x) {
    return x === "" || x === null || x === undefined || (Array.isArray(x) && !x.length) || (typeof x === "object" && !Array.isArray(x) && !Object.keys(x).length);
  }

  /** 予定を作る・直すときに送る文。今日の日付（あれば。「来週」などを日付にするため。#70）、今の予定（無ければ「まだ無い」）と、最近のやりとりと、今のメッセージ。 */
  function planUserMessage(plan, chat, message, today) {
    // ほかの予定のやりとりは送らない（#95）
    const recent = currentChat(chat).slice(-6).map((c) => (c.role === "user" ? "利用者: " : "あなた: ") + String(c.text).slice(0, 600)).join("\n");
    return [
      today ? "## 今日の日付\n" + today + "（「来週」などを日付にするときだけ使う。旅の日付ではない）" : "",
      "## 今の予定",
      plan && plan.days && plan.days.length ? "```json\n" + JSON.stringify(numberDays(compactJson(plan))) + "\n```" : "（まだ無い。下のメッセージから新しく作る）",
      recent ? "## 最近のやりとり\n" + recent : "",
      "## 利用者のメッセージ",
      message
    ].filter(Boolean).join("\n\n");
  }

  /** 送る予定の各日の先頭に日の番号 n（1 から）を付ける（#103）。変わった日だけを返すとき、AI がどの日かを取り違えないように。 */
  function numberDays(c) {
    if (c && Array.isArray(c.days)) c.days = c.days.map((d, i) => Object.assign({ n: i + 1 }, d));
    return c;
  }

  // 変わった所だけの返事（{"patch":true, days:[{n, …}]}。#103）で、丸ごと置き換える上の欄
  const PATCH_KEYS = ["title", "startDate", "genres", "specialties", "notes"];
  /** 今の予定（prev）に、変わった所だけの返事（v）を重ねた予定（まだそろえていない形）と、変えた日の位置（0 から）を返す。
      日の番号が今の予定に無い・同じ日が 2 度・日付がどの日とも合わないときは投げる（予定は変えない）。
      日付が別の日と合うときは、番号の取り違えとみなしてその日に置く。 */
  function mergePlanPatch(prev, v) {
    if (!prev || !Array.isArray(prev.days) || !prev.days.length) throw new Error("今の予定が無いのに、AI が変わった日だけを返しました。予定は変えていません。もう一度送ってください");
    const out = JSON.parse(JSON.stringify(prev));
    for (const k of PATCH_KEYS) if (Object.prototype.hasOwnProperty.call(v, k)) out[k] = v[k];
    const changed = [];
    for (const d of Array.isArray(v.days) ? v.days : []) {
      if (!d || typeof d !== "object") continue;
      const n = num(d.n);
      let i = n !== null && n === Math.round(n) ? n - 1 : -1;
      if (i < 0 || i >= prev.days.length) throw new Error("AI の返事の日の番号（" + (d.n === undefined || d.n === null ? "なし" : str(String(d.n), 10)) + "）が今の予定に無い日でした。予定は変えていません。日を足す・消すときは、そう書いてもう一度送ってください");
      const date = ymd(d.date);
      if (date && dayDate(prev, i) && dayDate(prev, i) !== date) {
        const j = prev.days.findIndex((x, k) => dayDate(prev, k) === date);
        if (j < 0) throw new Error("AI の返事の " + n + " 日目の日付（" + date + "）が今の予定のどの日とも合いませんでした。予定は変えていません。日付を変えるときは、そう書いてもう一度送ってください");
        i = j;
      }
      if (changed.includes(i)) throw new Error("AI の返事に同じ日（" + (i + 1) + " 日目）が 2 度ありました。予定は変えていません。もう一度送ってください");
      const day = Object.assign({}, d);
      delete day.n;
      // 書いていない欄は今の日のまま（空の欄は省いて返すため）
      if (!str(day.label, 60)) day.label = prev.days[i].label;
      if (!date) day.date = prev.days[i].date;
      if (!Array.isArray(day.items)) day.items = prev.days[i].items;
      out.days[i] = day;
      changed.push(i);
    }
    return { plan: out, changed: changed.sort((a, b) => a - b) };
  }

  /** 予定の返事を読む。{ reply: 一言, plan, patch: 変わった所だけの返事だったか, changed: 変えた日の位置（0 から） }。
      prev は今の予定（変わった所だけの返事を重ねる。#103） */
  function parsePlanReply(text, prev) {
    const r = readJsonBlock(text);
    const v = r.value;
    const patch = !!(v && typeof v === "object" && v.patch === true);
    const m = patch ? mergePlanPatch(prev, v) : null;
    const plan = normPlan(m ? m.plan : v);
    if (!plan.days.length) throw new Error("AI の返事に日ごとの予定（days）がありませんでした");
    return { reply: r.before.replace(/```[\s\S]*$/, "").trim(), plan, patch, changed: m ? m.changed : [] };
  }

  /** 日の日付。date が無ければ startDate から数える。どちらも無ければ ""。 */
  function dayDate(plan, i) {
    const d = plan && plan.days && plan.days[i];
    if (d && d.date) return d.date;
    if (plan && plan.startDate) return addDays(plan.startDate, i);
    return "";
  }
  /** 予定に日付があるか（1 日目の日付が分かるか）。無いと「今日」に出さない（#70）。 */
  function hasDates(plan) { return !!(plan && plan.days && plan.days.length && dayDate(plan, 0)); }
  function addDays(date, n) {
    const t = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)) + n * 86400000;
    return new Date(t).toISOString().slice(0, 10);
  }
  /** 今日の日付（端末の時刻で YYYY-MM-DD）。 */
  function localDate(ms) {
    const d = new Date(ms);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function localTime(ms) {
    const d = new Date(ms);
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }
  /** 開いたときに出す日。今日が旅の日ならその日、旅の前なら 1 日目、後なら最後の日。日付が無ければ 1 日目。 */
  function pickDay(plan, today) {
    const n = plan && plan.days ? plan.days.length : 0;
    if (!n) return 0;
    for (let i = 0; i < n; i++) if (dayDate(plan, i) === today) return i;
    const last = dayDate(plan, n - 1);
    return last && today > last ? n - 1 : 0;
  }
  /** "HH:MM" を分に。空は最後に並ぶよう大きな数。 */
  function toMin(t) { const m = /^(\d{2}):(\d{2})$/.exec(t || ""); return m ? +m[1] * 60 + +m[2] : 99999; }
  /** 今の時刻（分）で、いまの項目の番号。始まっていなければ 0。 */
  function nowIndex(items, minutes) {
    let k = 0;
    for (let i = 0; i < items.length; i++) if (toMin(items[i].time) <= minutes) k = i;
    return k;
  }
  /** 項目の鍵（予定を直しても同じ項目なら同じになるよう、時刻と名前から作る）。メモ・写真・実際の時刻をこれで紐づける。 */
  function itemKey(it) { return (it.time || "--:--") + "|" + it.title; }

  /** 「着いた」の鍵。何日目かも入れる（毎日同じ時刻・同じ名前の「朝食」などで、1 日目の「着いた」がほかの日にも出ていた。#201）。 */
  function arriveKey(day, it) { return "d" + day + "|" + itemKey(it); }
  /** その日の項目の「着いた」の記録。無ければ、日を入れていない前の鍵の記録を、その日に押した物のときだけ使う（真夜中を過ぎた分は朝 6 時まで前の日）。 */
  function arrivedOf(actual, it, day, date) {
    if (!actual) return null;
    const old = actual[itemKey(it)] || null;
    if (day === undefined || day === null) return old;
    const now = actual[arriveKey(day, it)];
    if (now) return now;
    return old && (!date || localDate(old.at) === date || localDate(old.at - 6 * 3600000) === date) ? old : null;
  }

  /** 予定と実際の時刻を比べる。actual は { 鍵: {at, lat, lng} }、day は何日目か（0 から）。diff は分（遅れが +）。 */
  function compare(items, actual, date, day) {
    return items.map((it) => {
      const a = arrivedOf(actual, it, day, date);
      let diff = null;
      if (a && it.time && date) {
        const plan = Date.parse(date + "T" + it.time + ":00");
        if (isFinite(plan)) diff = Math.round((a.at - plan) / 60000);
      }
      return { item: it, actual: a || null, diff };
    });
  }
  function diffLabel(d) {
    if (d === null) return "";
    if (Math.abs(d) < 3) return "予定どおり";
    const a = Math.abs(d), s = a >= 60 ? Math.floor(a / 60) + " 時間 " + (a % 60) + " 分" : a + " 分";
    return d > 0 ? s + " 遅れ" : s + " 早い";
  }

  // ---- 地図（図にする。地図の絵（タイル）は外から読まないので、点と線だけ） ----
  /** 点の一覧を、w×h の枠の中の位置に直す。緯度の 1 度と経度の 1 度の長さの違いもならす。 */
  function project(points, w, h, pad) {
    const ok = points.filter((p) => p && p.lat !== null && p.lng !== null && isFinite(p.lat) && isFinite(p.lng));
    if (!ok.length) return [];
    let minLat = Math.min(...ok.map((p) => p.lat)), maxLat = Math.max(...ok.map((p) => p.lat));
    let minLng = Math.min(...ok.map((p) => p.lng)), maxLng = Math.max(...ok.map((p) => p.lng));
    const k = Math.cos(((minLat + maxLat) / 2) * Math.PI / 180) || 1;
    const spanX = Math.max((maxLng - minLng) * k, 0.002), spanY = Math.max(maxLat - minLat, 0.002);
    const s = Math.min((w - 2 * pad) / spanX, (h - 2 * pad) / spanY);
    const cx = (minLng + maxLng) / 2, cy = (minLat + maxLat) / 2;
    return ok.map((p) => ({ ...p, x: w / 2 + (p.lng - cx) * k * s, y: h / 2 - (p.lat - cy) * s }));
  }
  /** 地図のアプリで場所を開く住所（押した人が移るだけ。このページからは通信しない）。 */
  function mapUrl(it) {
    const q = it.lat !== null && it.lat !== undefined && it.lng !== null && it.lng !== undefined ? it.lat + "," + it.lng : (it.place || it.title || "");
    return "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(q);
  }
  /** 2 つの場所の間の道のり（電車・バス）を開く住所。 */
  function routeUrl(from, to) {
    const q = (it) => (it.lat !== null && it.lat !== undefined && it.lng !== null && it.lng !== undefined ? it.lat + "," + it.lng : (it.place || it.title || ""));
    return "https://www.google.com/maps/dir/?api=1&origin=" + encodeURIComponent(q(from)) + "&destination=" + encodeURIComponent(q(to)) + "&travelmode=transit";
  }

  // ---- 写真の EXIF（撮った時刻と GPS）。JPEG だけ。読めなければ {} ----
  function readExif(buf) {
    try {
      const v = new DataView(buf);
      if (v.getUint16(0) !== 0xffd8) return {};
      let off = 2;
      while (off + 4 < v.byteLength) {
        const marker = v.getUint16(off), size = v.getUint16(off + 2);
        if (marker === 0xffe1 && v.getUint32(off + 4) === 0x45786966) return readTiff(v, off + 10);
        if ((marker & 0xff00) !== 0xff00) break;
        off += 2 + size;
      }
    } catch (e) { /* 壊れた EXIF は読まない */ }
    return {};
  }
  function readTiff(v, t) {
    const le = v.getUint16(t) === 0x4949;
    const u16 = (o) => v.getUint16(t + o, le), u32 = (o) => v.getUint32(t + o, le);
    const ifd = (o) => {
      const out = {};
      const n = u16(o);
      for (let i = 0; i < n; i++) {
        const e = o + 2 + i * 12;
        out[u16(e)] = { type: u16(e + 2), count: u32(e + 4), at: e + 8 };
      }
      return out;
    };
    const rational = (o) => u32(o) / (u32(o + 4) || 1);
    // 4 バイト以下の値は項目の中に、長いものは TIFF の頭からの位置に置かれる
    const ascii = (ent) => {
      const o = ent.count > 4 ? u32(ent.at) : ent.at;
      let s = "";
      for (let i = 0; i < ent.count - 1; i++) s += String.fromCharCode(v.getUint8(t + o + i));
      return s;
    };
    const out = {};
    const ifd0 = ifd(u32(4));
    const exifPtr = ifd0[0x8769], gpsPtr = ifd0[0x8825];
    if (exifPtr) {
      const ex = ifd(u32(exifPtr.at));
      const dt = ex[0x9003] || ifd0[0x0132];
      if (dt && dt.count > 4) {
        const s = ascii(dt);
        const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(s);
        if (m) out.at = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
      }
    }
    if (gpsPtr) {
      const g = ifd(u32(gpsPtr.at));
      const dms = (ent) => { const o = u32(ent.at); return rational(o) + rational(o + 8) / 60 + rational(o + 16) / 3600; };
      const ref = (ent, dflt) => (ent ? String.fromCharCode(v.getUint8(t + ent.at)) : dflt);   // N・S・E・W（項目の中に入っている）
      if (g[2] && g[4]) {
        let lat = dms(g[2]), lng = dms(g[4]);
        const latRef = ref(g[1], "N"), lngRef = ref(g[3], "E");
        if (latRef === "S") lat = -lat;
        if (lngRef === "W") lng = -lng;
        if (isFinite(lat) && isFinite(lng) && (lat || lng)) { out.lat = lat; out.lng = lng; }
      }
    }
    return out;
  }

  // ---- ブログ ----
  const BLOG_SYSTEM = [
    "あなたは旅のブログを書く係です。利用者の 1 日の予定・メモ・写真・時刻・GPS の位置から、読みやすい日本語の旅日記を書きます。",
    "返事は 1 つの ```json の囲みだけで、形は {\"title\":\"その日の題\",\"body\":\"本文\"}。",
    "本文の決まり:",
    "- 見出しは行頭の「## 」、段落は空行で分ける。箇条は行頭の「- 」。ほかの記号（太字・リンク・HTML）は使わない。",
    "- 写真は、本文の合う場所に、送られた写真の印をそのまま 1 行で置く（例: [[photo:abc]]）。どの写真も 1 回ずつ使う。",
    "- 時刻と場所の流れに沿って書く。予定と実際がずれた所は、そのことにも触れてよい。",
    "- メモに無いことを作り話にしない。分からない所は短く済ませる。",
    "- 前のブログがあるときは、それを土台にして、新しいメモと写真の分を足して全体を書き直す。前の写真の印は残す。"
  ].join("\n");

  /** その日のメモと写真のうち、前のブログにまだ入っていないもの。 */
  function newRecords(records, blog) {
    const had = new Set(blog && Array.isArray(blog.recordIds) ? blog.recordIds : []);
    return records.filter((r) => !had.has(r.id));
  }

  /** ブログを頼む中身（文と写真）。photos は { id: base64 の JPEG }（小さくしたもの）。 */
  function blogContent(o) {
    const lines = [];
    lines.push("## 旅: " + o.title);
    lines.push("## 日: " + (o.date || "（日付なし）") + "　" + (o.dayLabel || ""));
    lines.push("## その日の予定");
    for (const it of o.items || []) {
      const a = arrivedOf(o.actual, it, o.day, o.date);
      lines.push("- " + (it.time || "--:--") + " " + kindLabel(it.kind, o.plan) + " " + it.title + (it.place ? "（" + it.place + "）" : "") + (a ? "　実際: " + localTime(a.at) : ""));
    }
    if (o.prev) lines.push("## 前のブログ\n題: " + o.prev.title + "\n" + o.prev.body);
    lines.push("## メモと写真（時刻の順。" + (o.prev ? "前のブログより後に増えた分は「新」" : "全部が新しい分") + "）");
    const content = [];
    const fresh = new Set((o.fresh || []).map((r) => r.id));
    const recs = (o.records || []).slice().sort((a, b) => a.at - b.at);
    for (const r of recs) {
      const where = r.lat !== null && r.lat !== undefined ? "　GPS " + r.lat.toFixed(5) + "," + r.lng.toFixed(5) : "";
      const at = r.item ? "　画面: " + r.item : "";
      lines.push("- " + (fresh.has(r.id) ? "新 " : "") + localTime(r.at) + where + at + (r.text ? "　メモ: " + r.text : "") + (r.photoId ? "　写真 [[photo:" + r.photoId + "]]" : ""));
    }
    content.push({ type: "text", text: lines.join("\n") });
    for (const r of recs) {
      if (r.photoId && o.photos && o.photos[r.photoId]) {
        content.push({ type: "text", text: "写真 [[photo:" + r.photoId + "]]" });
        content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: o.photos[r.photoId] } });
      }
    }
    return content;
  }

  function parseBlogReply(text) {
    const r = readJsonBlock(text);
    const v = r.value && typeof r.value === "object" ? r.value : {};
    const body = typeof v.body === "string" ? v.body.trim() : "";
    if (!body) throw new Error("AI の返事にブログの本文がありませんでした");
    return { title: str(v.title, 80) || "旅の日記", body: body.slice(0, 20000) };
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /** ブログの本文を HTML に。photo(id) は写真の <img> の HTML（無ければ ""）。 */
  function blogHtml(body, photo) {
    const out = [];
    let list = false;
    const close = () => { if (list) { out.push("</ul>"); list = false; } };
    for (const block of String(body).split(/\n{2,}/)) {
      for (const raw of block.split("\n")) {
        const line = raw.trim();
        if (!line) continue;
        const ph = /^\[\[photo:([A-Za-z0-9_-]+)\]\]$/.exec(line);
        if (ph) { close(); out.push(photo(ph[1]) || ""); continue; }
        if (line.startsWith("## ")) { close(); out.push("<h3>" + esc(line.slice(3)) + "</h3>"); continue; }
        if (line.startsWith("- ")) { if (!list) { out.push("<ul>"); list = true; } out.push("<li>" + esc(line.slice(2)) + "</li>"); continue; }
        close();
        out.push("<p>" + esc(line).replace(/\[\[photo:([A-Za-z0-9_-]+)\]\]/g, (m, id) => photo(id) || "") + "</p>");
      }
      close();
    }
    return out.join("\n");
  }

  /** 書き出す 1 枚の HTML（メールに添付できる）。写真は data: の URL で中に入れる。 */
  function exportHtml(trip, blogs, photoUrls) {
    const days = blogs.slice().sort((a, b) => (a.date || "").localeCompare(b.date || "") || a.at - b.at);
    const photo = (id) => (photoUrls[id] ? '<img src="' + photoUrls[id] + '" alt="">' : "");
    return "<!DOCTYPE html>\n<html lang=\"ja\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
      "<title>" + esc(trip.title) + "</title><style>body{font-family:system-ui,sans-serif;max-width:720px;margin:0 auto;padding:16px;line-height:1.8;color:#1f2d2b}" +
      "h1{font-size:24px}h2{font-size:20px;border-bottom:2px solid #1d8a7a;padding-bottom:4px;margin-top:32px}h3{font-size:17px}img{max-width:100%;border-radius:8px;display:block;margin:8px 0}" +
      ".date{color:#5b6f6c;font-size:14px}</style></head><body>\n<h1>" + esc(trip.title) + "</h1>\n" +
      days.map((b) => "<section><h2>" + esc(b.title) + "</h2><p class=\"date\">" + esc(b.date || "") + "</p>\n" + blogHtml(b.body, photo) + "</section>").join("\n") +
      "\n</body></html>\n";
  }

  // ---- 予定を Markdown に書き出す（#96）----
  // メールの本文に貼っても、.md のファイルとして添付しても読めるように、表は使わず見出しと箇条書きだけにする。
  // 入れるのは予定（日・項目・名物・メモ）だけ。AI とのやりとり・今日のメモ・写真・足あと・実際の時刻は入れない。
  /** 1 行の文に（改行と続く空白を 1 つの空白に）。行頭が Markdown の記号に読まれないよう、# > は前に \ を付ける。 */
  function mdLine(s) {
    return String(s == null ? "" : s).replace(/\s+/g, " ").trim().replace(/^([#>])/, "\\$1");
  }
  /** 「2026-11-20（金）」の形。日付が無ければ ""。 */
  function mdDate(d) {
    if (!d) return "";
    const [y, m, dd] = d.split("-").map(Number);
    return d + "（" + "日月火水木金土"[new Date(Date.UTC(y, m - 1, dd)).getUTCDay()] + "）";
  }
  /** 予定を Markdown の文に。o.today（YYYY-MM-DD）は末尾の「書き出した日」。 */
  function planMarkdown(plan, o) {
    const p = plan && typeof plan === "object" ? plan : normPlan({});
    const out = ["# " + mdLine(p.title || "旅の予定")];
    const days = Array.isArray(p.days) ? p.days : [];
    const first = days.length ? dayDate(p, 0) : "", last = days.length ? dayDate(p, days.length - 1) : "";
    const head = [];
    if (first) head.push("🗓️ " + mdDate(first) + (last && last !== first ? " 〜 " + mdDate(last) : ""));
    if (days.length) head.push(days.length + " 日");
    if (head.length) out.push("", head.join("・"));
    days.forEach((d, i) => {
      const date = dayDate(p, i);
      out.push("", "## " + mdLine(d.label || (i + 1) + " 日目") + (date ? "（" + mdDate(date) + "）" : ""), "");
      if (!d.items.length) out.push("（予定なし）");
      for (const it of d.items) out.push(...mdItem(it, p));
    });
    if (p.specialties && p.specialties.length) {
      out.push("", "## 🍱 名物", "");
      for (const s of p.specialties) out.push("- **" + mdLine(s.name) + "**" + (s.note ? " " + mdLine(s.note) : ""));
    }
    if (p.notes && p.notes.length) {
      out.push("", "## 📝 メモ", "");
      for (const n of p.notes) out.push("- " + mdLine(n));
    }
    out.push(...mdFoot(o));
    return out.join("\n") + "\n";
  }
  /** 書き出すファイルの名前。旅の題から、ファイル名に使えない字と空白を _ に。suffix は「予定」（既定）・「交通」・「交通_比較」など。 */
  function planFileName(title, suffix) {
    const safe = (s) => String(s || "").replace(/[\\/:*?"<>|\s]+/g, "_").replace(/^_+|_+$/g, "");
    return (safe(title).slice(0, 40) || "travel") + "_" + (safe(suffix).slice(0, 30) || "予定") + ".md";
  }
  /** 候補（交通の案）の中身を短い文の並びに。画面と Markdown で同じ文を使う（#98）。 */
  function optParts(o) {
    const out = [];
    const car = o.mode === "car";
    if (o.mode) out.push(modeLabel(o.mode));
    const at = (place, time) => [place, time].filter(Boolean).join(" ");
    if (o.from || o.to) out.push(car ? "貸出 " + at(o.from, o.depart) + " → 返却 " + at(o.to, o.arrive) : at(o.from, o.depart) + " → " + at(o.to, o.arrive));
    else if (o.depart || o.arrive) out.push((o.depart || "--:--") + " → " + (o.arrive || "--:--"));
    const m = durText(optMinutes(o));
    if (m) out.push((car ? "借りる " : "所要 ") + m);
    if (o.price) out.push("💴 " + o.price);
    if (o.hours) out.push("🕘 " + o.hours);
    if (o.openDays) out.push("📅 " + o.openDays);
    return out;
  }
  /** 予定の 1 つの項目を Markdown の行に（予定の書き出し・ジャンルの書き出しで同じ形）。 */
  function mdItem(it, p) {
    const out = [];
    const time = (it.time || "--:--") + (it.end ? "〜" + it.end : "");
    out.push("- **" + time + "** " + kindIcon(it.kind, p) + " " + mdLine(it.title));
    const sub = [];
    if (it.place) sub.push("📍 " + mdLine(it.place) + "（[地図](" + mapUrl(it) + ")）");
    if (it.hours) sub.push("🕘 " + mdLine(it.hours));
    if (it.openDays) sub.push("📅 " + mdLine(it.openDays));
    if (it.price) sub.push("💴 " + mdLine(it.price));
    if (it.shows && it.shows.length) sub.push("🎭 ショー: " + it.shows.map((s) => mdLine((s.time ? s.time + " " : "") + s.name)).join("、"));
    if (it.note) sub.push("📝 " + mdLine(it.note));
    for (const s of sub) out.push("    - " + s);
    if (it.options && it.options.length) {
      out.push("    - " + (it.kind === "move" ? "移動の案:" : "候補:"));
      for (const c of it.options) {
        const parts = optParts(c).map(mdLine);
        out.push("        - **" + mdLine(c.name) + "**" + (parts.length ? " " + parts.join("・") : "") + (c.note ? " " + mdLine(c.note) : ""));
        if (c.timetable && c.timetable.length) out.push("            - 🕘 時刻表: " + c.timetable.join(" "));
      }
    }
    return out;
  }
  function mdFoot(o, what) {
    return ["", "---", "", "たびすけで作った" + (what || "予定") + (o && o.today ? "（" + o.today + " に書き出した）" : "") + "。営業時間・値段・時刻は変わることがあります。"];
  }
  /** 1 つのジャンル（交通・宿など）の項目だけを Markdown に（#98）。日ごとの見出しと箇条書き。 */
  function genreMarkdown(plan, kind, o) {
    const p = plan && typeof plan === "object" ? plan : normPlan({});
    const out = ["# " + mdLine(p.title || "旅の予定") + " — " + kindLabel(kind, p)];
    let n = 0;
    (p.days || []).forEach((d, i) => {
      const items = d.items.filter((it) => it.kind === kind);
      if (!items.length) return;
      const date = dayDate(p, i);
      out.push("", "## " + mdLine(d.label || (i + 1) + " 日目") + (date ? "（" + mdDate(date) + "）" : ""), "");
      for (const it of items) { out.push(...mdItem(it, p)); n++; }
    });
    if (!n) out.push("", "（このジャンルの予定はありません）");
    return [...out, ...mdFoot(o, kindLabel(kind, p).replace(/^\S+ /, "") + "の一覧")].join("\n") + "\n";
  }

  // ---- 比較の表（#98）----
  // 予定の札（交通・宿・ごはん・おやつ・お風呂・イベント・スポット・予定で足したジャンル）で「⚖️ 比べる」を押すと、そのジャンルの項目を
  // 1 つの列ずつ横に並べた表にする。行は 日時・場所・営業時間・値段・候補・ひとこと。値段は円の金額を読めたものだけで比べる。
  /** 値段の文から、最初の円の金額（数）。「1,200 円」「¥3,000」「1.5 万円」「2 千円〜」「1 万 5,000 円」「無料」。読めなければ null。 */
  function priceYen(s) {
    const t = String(s == null ? "" : s).replace(/[０-９．，]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/\s+/g, "");
    if (!t) return null;
    // 「1万5,000円」「1万5千円」「¥1.5万」は、万・千・残りを足して 1 つの金額として読む（前は 5,000 円・5,000 円・2 円になった。#201）
    const num = (x) => (x ? parseFloat(x.replace(/,/g, "")) : 0);
    for (const m of t.matchAll(/([¥￥])?(?:(\d[\d,]*(?:\.\d+)?)万)?(?:(\d[\d,]*(?:\.\d+)?)千)?(\d[\d,]*(?:\.\d+)?)?(円)?/g)) {
      if ((m[1] || m[5]) && (m[2] || m[3] || m[4])) return Math.round(num(m[2]) * 10000 + num(m[3]) * 1000 + num(m[4]));
    }
    return /無料|タダ|0円/.test(t) ? 0 : null;
  }
  /** 比べる列。そのジャンルの項目を全部の日から集める。sort は "time"（日時の順。既定）か "price"（安い順。値段の分からない物は後ろ）。
      返すのは { cols: [{ day, dayLabel, date, item, yen, optYen }], cheapest: いちばん安い列の番号の並び（2 つ以上が値段を持つときだけ） } */
  /** 項目の値段（円）。項目に値段が無く候補にあれば、候補のいちばん安い値段。読めなければ null。 */
  function itemYen(it) {
    const own = priceYen(it && it.price);
    if (own !== null) return own;
    const opt = ((it && it.options) || []).map((o) => priceYen(o.price)).filter((y) => y !== null);
    return opt.length ? Math.min(...opt) : null;
  }
  /** 並べ方（#98）: time 日時の順（既定）・price 安い順・fast 早い順（かかる時間の短い順）・place 場所ごと。値の無い物は後ろ。 */
  const CMP_SORTS = [["time", "🕘 日時の順"], ["price", "💴 安い順"], ["fast", "⏱️ 早い順"], ["place", "📍 場所ごと"]];
  function sortSafe(s) { return CMP_SORTS.some((x) => x[0] === s) ? s : "time"; }
  const nullLast = (a, b) => (a === null) - (b === null) || (a || 0) - (b || 0);
  /** いちばん小さい値の番号の並び。値のある物が 2 つ以上で、全部が同じでないときだけ。 */
  function bestOf(vals) {
    const ok = vals.filter((v) => v !== null && v !== undefined);
    if (ok.length < 2) return [];
    const min = Math.min(...ok);
    if (ok.every((v) => v === min)) return [];
    return vals.map((v, k) => (v === min ? k : -1)).filter((k) => k >= 0);
  }
  /** 比べる列。そのジャンルの項目を全部の日から集める。sort は CMP_SORTS の id。
      返すのは { cols: [{ day, dayLabel, date, item, yen, minutes }], cheapest, fastest: いちばん安い・早い列の番号の並び } */
  function compareCols(plan, kind, sort) {
    const cols = [];
    const days = plan && Array.isArray(plan.days) ? plan.days : [];
    days.forEach((d, i) => {
      for (const it of d.items || []) {
        if (it.kind !== kind) continue;
        // かかる時間: 項目の時刻と終わりの時刻から。無ければ 1 つ目の案（予定で使う案）から
        const span = it.time && it.end ? (toMin(it.end) - toMin(it.time) + 1440) % 1440 || null : null;
        cols.push({ day: i, dayLabel: d.label, date: dayDate(plan, i), item: it, yen: itemYen(it), minutes: span || (it.options && it.options[0] ? optMinutes(it.options[0]) : null) });
      }
    });
    const byTime = (a, b) => a.day - b.day || toMin(a.item.time) - toMin(b.item.time);
    sort = sortSafe(sort);
    if (sort === "price") cols.sort((a, b) => nullLast(a.yen, b.yen) || byTime(a, b));
    if (sort === "fast") cols.sort((a, b) => nullLast(a.minutes, b.minutes) || byTime(a, b));
    if (sort === "place") cols.sort((a, b) => (!a.item.place) - (!b.item.place) || a.item.place.localeCompare(b.item.place, "ja") || byTime(a, b));
    return { cols, cheapest: bestOf(cols.map((c) => c.yen)), fastest: bestOf(cols.map((c) => c.minutes)) };
  }
  /** 1 つの項目の候補（交通の案・レンタカーの組み合わせ・ごはんの候補）を比べる列（#98）。
      場所ごと（place）は、乗る所・貸出の場所 → 降りる所・返却の場所 の組でまとめ、その中は安い順。 */
  function optionCols(it, sort) {
    const cols = ((it && it.options) || []).map((o, k) => ({ k, opt: o, yen: priceYen(o.price), minutes: optMinutes(o) }));
    sort = sortSafe(sort);
    if (sort === "price") cols.sort((a, b) => nullLast(a.yen, b.yen) || a.k - b.k);
    if (sort === "fast") cols.sort((a, b) => nullLast(a.minutes, b.minutes) || a.k - b.k);
    if (sort === "place") cols.sort((a, b) => (a.opt.from + "→" + a.opt.to).localeCompare(b.opt.from + "→" + b.opt.to, "ja") || nullLast(a.yen, b.yen) || a.k - b.k);
    if (sort === "time") cols.sort((a, b) => (a.opt.depart && b.opt.depart ? toMin(a.opt.depart) - toMin(b.opt.depart) : 0) || a.k - b.k);
    return { cols, cheapest: bestOf(cols.map((c) => c.yen)), fastest: bestOf(cols.map((c) => c.minutes)) };
  }
  /** プラン全体の比較（#98）: ジャンル × 日 の件数と、値段（円）の合計。値段の読めない項目は unknown に数える。
      返すのは { kinds: [[id, 名前, 絵]], days: [{label, date}], cells: [ジャンル][日] = {count, yen, unknown}, kindTotal: [ジャンル], dayTotal: [日], total } */
  function planSummary(plan) {
    const p = plan && Array.isArray(plan.days) ? plan : { days: [] };
    const used = planKinds(p).filter((k) => p.days.some((d) => d.items.some((it) => it.kind === k[0])));
    const zero = () => ({ count: 0, yen: 0, unknown: 0 });
    const add = (c, it) => { const y = itemYen(it); c.count++; if (y === null) c.unknown++; else c.yen += y; };
    const cells = used.map(() => p.days.map(zero)), kindTotal = used.map(zero), dayTotal = p.days.map(zero), total = zero();
    p.days.forEach((d, i) => {
      for (const it of d.items) {
        const k = used.findIndex((x) => x[0] === it.kind);
        if (k < 0) continue;
        for (const c of [cells[k][i], kindTotal[k], dayTotal[i], total]) add(c, it);
      }
    });
    return { kinds: used, days: p.days.map((d, i) => ({ label: d.label, date: dayDate(p, i) })), cells, kindTotal, dayTotal, total };
  }
  /** 合計のます目の文。「3 件 4,500 円」「2 件 1,000 円（+1 件 値段不明）」「—」 */
  function sumText(c) {
    if (!c || !c.count) return "—";
    const known = c.count - c.unknown;
    return c.count + " 件" + (known ? " " + (yenText(c.yen) || "0 円") : "") + (c.unknown ? "（+" + c.unknown + " 件 値段不明）" : "");
  }
  /** Markdown の表のます目（改行をまとめ、| を逃がす）。空は —。 */
  function mdCell(s) { const t = mdLine(s).replace(/\|/g, "\\|"); return t || "—"; }
  function mdTable(head, rows) {
    return ["| " + head.map(mdCell).join(" | ") + " |", "|" + head.map(() => " --- ").join("|") + "|", ...rows.map((r) => "| " + r.map(mdCell).join(" | ") + " |")];
  }
  /** 比較の表を Markdown に（#98）。kind が "all" ならプラン全体の比較、ほかはそのジャンルの項目の表と、候補が 2 つ以上ある項目の案の表。
      比べるための書き出しなので、ここは Markdown の表で出す（メールの本文では | の並びのまま見える）。 */
  function compareMarkdown(plan, kind, sort, o) {
    const p = plan && typeof plan === "object" ? plan : normPlan({});
    const out = [];
    if (kind === "all") {
      const s = planSummary(p);
      out.push("# " + mdLine(p.title || "旅の予定") + " — プラン全体の比較", "");
      if (!s.kinds.length) out.push("（予定がありません）");
      else out.push(...mdTable(["ジャンル", ...s.days.map((d) => d.label + (d.date ? " " + d.date : "")), "合計"],
        [...s.kinds.map((k, i) => [k[2] + " " + k[1], ...s.cells[i].map(sumText), sumText(s.kindTotal[i])]), ["合計", ...s.dayTotal.map(sumText), sumText(s.total)]]));
      out.push("", "値段は書いてある円の金額の合計です（候補しか値段の無い項目は、いちばん安い候補で数えています）。");
      return [...out, ...mdFoot(o, "プラン全体の比較")].join("\n") + "\n";
    }
    const r = compareCols(p, kind, sort);
    out.push("# " + mdLine(p.title || "旅の予定") + " — " + kindLabel(kind, p) + "の比較", "");
    if (!r.cols.length) out.push("（このジャンルの予定はありません）");
    else {
      const best = new Set(r.cheapest), fast = new Set(r.fastest);
      const cols = [
        ["日時", (c) => c.dayLabel + (c.date ? " " + c.date : "") + " " + (c.item.time || "--:--") + (c.item.end ? "〜" + c.item.end : ""), true],
        ["名前", (c) => c.item.title, true],
        ["値段", (c, k) => (c.item.price || (c.yen !== null ? "候補で " + yenText(c.yen) + " から" : "")) + (best.has(k) ? " 💰いちばん安い" : "")],
        ["かかる時間", (c, k) => durText(c.minutes) + (fast.has(k) ? " ⏱️いちばん早い" : "")],
        ["場所", (c) => c.item.place],
        ["営業時間", (c) => c.item.hours],
        ["営業日", (c) => c.item.openDays],
        ["ショー", (c) => (c.item.shows || []).map((s) => (s.time ? s.time + " " : "") + s.name).join("、")],
        ["ひとこと", (c) => c.item.note]
      ].filter(([, f, always]) => always || r.cols.some((c, k) => f(c, k)));
      out.push(...mdTable(cols.map((x) => x[0]), r.cols.map((c, k) => cols.map(([, f]) => f(c, k)))));
      for (const c of r.cols) {
        if (!c.item.options || c.item.options.length < 2) continue;
        out.push("", "## " + mdLine(c.dayLabel + " " + (c.item.time || "") + " " + c.item.title) + " の" + (kind === "move" ? "移動の案" : "候補") + "の比較", "");
        out.push(...optionMarkdown(c.item, sort));
      }
    }
    return [...out, ...mdFoot(o, kindLabel(kind, p).replace(/^\S+ /, "") + "の比較")].join("\n") + "\n";
  }
  /** 候補の表の行の見出しと中身（画面と Markdown で同じ並び）。car があれば貸出・返却と書く。 */
  function optionRows(it) {
    const car = (it.options || []).some((o) => o.mode === "car");
    const at = (place, time) => [place, time].filter(Boolean).join(" ");
    return [
      ["乗り物", (o) => modeLabel(o.mode)],
      [car ? "貸出 → 返却" : "出発 → 到着", (o) => (o.from || o.to || o.depart || o.arrive ? at(o.from, o.depart) + " → " + at(o.to, o.arrive) : "")],
      [car ? "借りる時間" : "かかる時間", (o) => durText(optMinutes(o))],
      ["値段", (o) => o.price],
      ["営業時間", (o) => o.hours],
      ["営業日", (o) => o.openDays],
      ["時刻表", (o) => (o.timetable || []).join(" ")],
      ["ひとこと", (o) => o.note]
    ].filter(([, f]) => (it.options || []).some((o) => f(o)));
  }
  function optionMarkdown(it, sort) {
    const r = optionCols(it, sort);
    const best = new Set(r.cheapest), fast = new Set(r.fastest);
    const rows = optionRows(it);
    return mdTable(["案", ...rows.map((x) => x[0])], r.cols.map((c, k) => [c.opt.name + (best.has(k) ? " 💰" : "") + (fast.has(k) ? " ⏱️" : ""), ...rows.map(([, f]) => f(c.opt))]));
  }
  /** 金額を「1,200 円」の形に。 */
  function yenText(n) { return n === null || n === undefined || !isFinite(n) ? "" : n === 0 ? "無料" : Math.round(n).toLocaleString("en-US") + " 円"; }

  // ---- 旅の記録の並べ方と探し方 ----
  /** 旅の日付（並べる鍵）。予定の最初の日か、作った日。 */
  function tripDate(t) { return (t.plan && (dayDate(t.plan, 0))) || localDate(t.createdAt || 0); }
  function sortTrips(trips, order) {
    const s = trips.slice().sort((a, b) => tripDate(a).localeCompare(tripDate(b)) || (a.createdAt || 0) - (b.createdAt || 0));
    return order === "old" ? s : s.reverse();
  }
  /** キーワード（空白で区切ると全部を含むもの）で探す。旅の題・予定の名前と場所・ブログ・メモ。 */
  function searchTrips(trips, q, textOf) {
    const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return trips;
    return trips.filter((t) => { const s = textOf(t).toLowerCase(); return words.every((w) => s.includes(w)); });
  }
  function tripText(t, blogs, records) {
    const p = t.plan || { days: [] };
    return [t.title, ...p.days.flatMap((d) => [d.label, ...d.items.map((i) => i.title + " " + i.place + " " + i.note)]),
      ...(blogs || []).map((b) => b.title + " " + b.body), ...(records || []).map((r) => r.text || "")].join("\n");
  }

  // ---- 使った額の概算（返事のトークン数 × 系統ごとの値段） ----
  const PRICES = M.PRICES;   // 系統ごとの値段（claude_models.js）
  function costOf(model, usage) {
    const u = usage && typeof usage === "object" ? usage : {};
    const n = (x) => (typeof x === "number" && isFinite(x) && x > 0 ? x : 0);
    const inT = n(u.input_tokens), cw = n(u.cache_creation_input_tokens), cr = n(u.cache_read_input_tokens), outT = n(u.output_tokens);
    const p = M.priceOf(model, inT + cw + cr);
    const st = u.server_tool_use && typeof u.server_tool_use === "object" ? u.server_tool_use : {};
    return ((inT + cw * 1.25 + cr * 0.1) * p[0] + outT * p[1]) / 1e6 + n(st.web_search_requests) * SEARCH_USD;
  }
  function usd(x) { x = isFinite(x) && x > 0 ? x : 0; return "$" + (x < 1 ? x.toFixed(4) : x.toFixed(2)); }

  /** 短い id（写真・メモ・旅）。 */
  function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  /** 予定を左右にはらったときの向き（#92）。左へはらう＝次（1）、右へ＝前（-1）、はらっていない＝0。
   *  予定は縦に動かして読むので、横が 50px 以上で、縦の 1.5 倍より大きいときだけ数える。 */
  const SWIPE_MIN = 50;
  function swipeStep(dx, dy) {
    dx = Number(dx) || 0; dy = Number(dy) || 0;
    if (Math.abs(dx) < SWIPE_MIN || Math.abs(dx) <= Math.abs(dy) * 1.5) return 0;
    return dx < 0 ? 1 : -1;
  }
  /** 札の並び（id の配列）で、今の札から step だけ進んだ札の id。端は反対の端へ回る（「今日」の左右と同じ）。 */
  function stepId(ids, on, step) {
    if (!Array.isArray(ids) || !ids.length) return on;
    const i = Math.max(0, ids.indexOf(on));
    return ids[(((i + step) % ids.length) + ids.length) % ids.length];
  }

  /** AI の返事を待っている時間の文（#93）。「12 秒」「1 分 5 秒」。 */
  function waitText(ms) {
    const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    return s < 60 ? s + " 秒" : Math.floor(s / 60) + " 分 " + (s % 60) + " 秒";
  }
  /** 長い文を n 文字で切って「…」を付ける（待っている間の知らせに、送った文を短く出す。#93）。 */
  function clip(text, n) {
    const a = Array.from(String(text == null ? "" : text).replace(/\s+/g, " ").trim());
    return a.length > n ? a.slice(0, n).join("") + "…" : a.join("");
  }
  /** 待っている間の目安の棒の長さ（%。#95）。調べものの間は進み具合が分からないので、かかった秒からの目安（予定を直すときは、書いた項目の数でも進める。#100）。
      3% から始まり、tau 秒で約 61%、95% より先へは進まない（ゲーム工房の作っている間のカードと同じ形）。 */
  function waitPct(ms, tau) {
    const s = Math.max(0, (Number(ms) || 0) / 1000), t = Number(tau) > 0 ? Number(tau) : 60;
    return Math.round((3 + 92 * (1 - Math.exp(-s / t))) * 10) / 10;
  }
  // ほかのアプリへ切り替えると、スマホは裏に回ったページの通信を切ることがある（iPhone では「Load failed」）。
  // 画面が隠れた間に切れた通信だけ、戻ってきてから同じ頼みを送り直す（MAX_RESEND 回まで。#95。ゲーム工房の #74 を元にした 2026-12-05）。
  const MAX_RESEND = 2;
  function shouldResend(wasHidden, tries) { return !!wasHidden && tries < MAX_RESEND; }
  const LOST_MESSAGE = "ほかのアプリへ切り替えている間に、AI との通信が切れました（送り直しても " + MAX_RESEND +
    " 回切れました）。たびすけを開いたままにして、もう一度送ってください";

  /** やりとりを予定ごとにまとめる（#95）。各行の plan（その返事で決まった予定の名前）が続く間を 1 つの塊にする。
      plan の無い行（#95 より前のやりとり）は、名前 "" の塊になる。返すのは [{ title, items }]（古い順）。 */
  function chatGroups(chat) {
    const out = [];
    for (const c of Array.isArray(chat) ? chat : []) {
      const title = c && typeof c.plan === "string" ? c.plan : "";
      const last = out[out.length - 1];
      if (last && last.title === title) last.items.push(c);
      else out.push({ title, items: [c] });
    }
    return out;
  }
  /** 今の予定のやりとり（いちばん新しい塊）。AI へ送る「最近のやりとり」にはこれだけを使い、ほかの予定の話を混ぜない（#95）。 */
  function currentChat(chat) {
    const g = chatGroups(chat);
    return g.length ? g[g.length - 1].items : [];
  }

  // ---- 候補から選んで予定を作り直す（#102）----
  // 予定の並び・案どうしの表で、候補が 2 つ以上ある項目（交通の案・宿・ごはんの候補など）の案を 1 つずつ選び、
  // 「選んだ案で作り直す」で AI に頼む。選んだ物は { 選ぶ鍵: 候補の番号 } で持つ（開いている間だけ。予定が変わったら消す）。
  const PICK_MAX = 20;
  /** 選ぶ鍵。日の番号と項目の鍵（同じ時刻・名前の項目が別の日にあっても分ける）。 */
  function pickKey(day, it) { return day + "|" + itemKey(it); }
  /** 選べる項目か（候補が 2 つ以上）。 */
  function pickable(it) { return !!(it && Array.isArray(it.options) && it.options.length >= 2); }
  /** 選んだ物を、予定の中の項目と案に引き当てる。予定に無い・番号の外の物は捨てる。日と時刻の順。
      返すのは [{ key, day, dayLabel, item, k, opt }] */
  function resolvePicks(plan, picks) {
    const out = [];
    const days = plan && Array.isArray(plan.days) ? plan.days : [];
    if (!picks || typeof picks !== "object") return out;
    days.forEach((d, i) => {
      for (const it of d.items || []) {
        const key = pickKey(i, it);
        if (!Object.prototype.hasOwnProperty.call(picks, key) || !pickable(it)) continue;
        const k = picks[key];
        if (!Number.isInteger(k) || k < 0 || k >= it.options.length) continue;
        if (out.some((x) => x.key === key)) continue;
        out.push({ key, day: i, dayLabel: d.label, item: it, k, opt: it.options[k] });
      }
    });
    return out.slice(0, PICK_MAX);
  }
  /** 選ぶ・やめる。同じ項目でほかの案を押したら入れ替え、選んでいる案をもう一度押したらやめる。新しい物を返す。 */
  function togglePick(picks, key, k) {
    const out = Object.assign({}, picks || {});
    if (out[key] === k) delete out[key];
    else out[key] = k;
    return out;
  }
  /** 作り直しを頼む文（予定の欄から送る文と同じに、やりとりに残る）。extra は下の欄に書いてあったほかの頼み。選んだ物が無ければ ""。 */
  function pickMessage(plan, picks, extra) {
    const list = resolvePicks(plan, picks);
    if (!list.length) return "";
    const lines = ["候補から次の案を選びました。選んだ案で予定を作り直してください。"];
    for (const x of list) {
      const parts = optParts(x.opt);
      lines.push("- " + x.dayLabel + " " + (x.item.time || "--:--") + " " + kindLabel(x.item.kind, plan) + "「" + x.item.title + "」→「" + x.opt.name + "」" +
        (parts.length ? "（" + parts.join("・") + "）" : ""));
    }
    lines.push("決まり:",
      "- 選んだ案を予定で使う案にし、その項目の options の 1 つ目に移す。選ばなかった案は候補として残す。",
      "- 項目の time・end・place・price・hours をその案に合わせる。交通は title（区間）をそのままにし、time・end を案の出発・到着にする。宿・ごはんなどは title も案の名前にする。",
      "- 時刻や場所が変わって前後の項目（移動・ごはん・チェックイン）がつながらなくなったら、つながるように時刻や交通を組み直す。",
      "- 選んだ案どうしがぶつかるときは選んだ案を優先し、ぶつかった所と直した所を返事の一言で知らせる。",
      "- ほかの所はできるだけ残す。変わるのが一部の日だけなら、変わった所だけを返す形（\"patch\":true）で返す（#103）。");
    const more = str(extra, 1000);
    if (more) lines.push("ほかに頼むこと: " + more);
    return lines.join("\n").slice(0, MAX_MESSAGE);
  }

  // ---- 持ち物リスト（#115）----
  // 予定の札「🎒 持ち物」で、今の予定（日付・時刻・種類・名前・場所・ひとこと）を AI に送り、旅に合わせた持ち物を挙げてもらう。
  // 「❗ 必ず要る」「💡 あったら便利」と、利用者が「✍️ 自分で足した物」に分け、分類ごとに並べる。置き場は旅（trip.pack）。
  // チェック（詰めた）と自分で足した物はこの端末にだけ置く。ウェブでは調べない（季節と行き先から AI が考える）。
  const PACK_MAX_TOKENS = 6000;   // 考える分もここから使うので、返事の長さより多めに取る
  const PACK_MAX = 80;
  const PACK_CATS = [
    ["papers", "書類・お金", "🎫"],
    ["clothes", "服・はき物", "👕"],
    ["care", "洗面・身だしなみ", "🧴"],
    ["health", "薬・衛生", "💊"],
    ["gadget", "電子機器", "🔌"],
    ["weather", "天気・外あそび", "☂️"],
    ["bath", "お風呂", "♨️"],
    ["other", "そのほか", "🎒"]   // いつも最後（packCat が知らない分類をここにする）
  ];
  const PACK_NEEDS = [["must", "必ず要る物", "❗"], ["nice", "あったら便利な物", "💡"], ["own", "自分で足した物", "✍️"]];
  function packCat(id) { return PACK_CATS.find((c) => c[0] === id) || PACK_CATS[PACK_CATS.length - 1]; }
  const PACK_SYSTEM = [
    "あなたは旅の持ち物リストを作る係です。利用者の旅の予定（日付・行き先・時刻・種類・場所・ひとこと）を読み、この旅に合わせた持ち物を挙げてください。",
    "返事は、はじめに利用者への短い一言（2 行まで。季節・天気・予定から気を付けること）を書き、そのあとに 1 つの ```json の囲みで返してください。",
    '{"items":[{"name":"持ち物の名前","cat":"papers|clothes|care|health|gadget|weather|bath|other","need":"must|nice","qty":"数（例: 3 日分・2 枚）","why":"どの予定・どんなときに要るか"}]}',
    "決まり:",
    "- cat は papers（切符・予約の控え・身分証・財布・カード）、clothes（服・下着・はき物・上着）、care（歯ブラシ・化粧品・ヘアゴムなど）、health（常備薬・マスク・ばんそうこう）、gadget（スマホの充電器・モバイルバッテリー・カメラ）、weather（傘・レインコート・日焼け止め・帽子・カイロ）、bath（タオル・着替え袋など温泉・銭湯・海・プール用）、other（そのほか）。",
    "- need は、無いと旅が困る物（切符・予約の控え・財布・身分証・スマホと充電器・日数分の着替え・常備薬など）を must、予定に合わせてあると便利な物を nice にする（例: 温泉や銭湯ならタオルと小銭、テーマパークならモバイルバッテリーと雨具、山や海なら日焼け止めと歩きやすい靴、夜の移動ならライト、飛行機なら液体を入れる袋）。",
    "- 予定に合わせた物を優先し、why にどの予定のためか（例: 「2 日目 ○○温泉」）を短く書く。誰にでも要る物の why は省いてよい。",
    "- 日数・泊数に合わせて、着替えなどの数を qty に書く。日付が分かれば、その季節と行き先の気候（寒さ・雨・日差し）に合わせる。日付が無ければ季節に頼らない物にし、一言で「旅の日付が決まると季節に合わせられます」と伝える。",
    "- 同じ物を 2 度挙げない。「自分で足した物」にある物は挙げない。40 くらいまで、多くても " + PACK_MAX + " まで。",
    "- 値の無い欄は書かずに省く。画面の文は日本語。"
  ].join("\n");
  const PACK_CUT_HINT = "持ち物リストは変えていません。もう一度押すか、ほかのモデルで試してください";
  /** 持ち物の名前の比べ方（全角・半角、大文字・小文字、空白の違いを同じに）。 */
  function packKey(name) { return String(name || "").normalize("NFKC").toLowerCase().replace(/\s+/g, ""); }
  /** 持ち物リストを頼む文。予定は短い行にして送る（候補・時刻表・位置は持ち物に要らないので送らない）。own は自分で足した物。 */
  function packUserMessage(plan, own, today) {
    const p = plan && typeof plan === "object" ? plan : normPlan({});
    const days = Array.isArray(p.days) ? p.days : [];
    const first = days.length ? dayDate(p, 0) : "", last = days.length ? dayDate(p, days.length - 1) : "";
    const lines = ["## 旅の予定", "題: " + mdLine(p.title || "旅の予定"),
      "期間: " + (first ? mdDate(first) + (last && last !== first ? " 〜 " + mdDate(last) : "") : "日付はまだ決まっていない") + "・" + days.length + " 日"];
    days.forEach((d, i) => {
      const date = dayDate(p, i);
      lines.push("", "### " + mdLine(d.label || (i + 1) + " 日目") + (date ? "（" + mdDate(date) + "）" : ""));
      for (const it of d.items || []) {
        lines.push("- " + (it.time || "--:--") + (it.end ? "〜" + it.end : "") + " " + kindLabel(it.kind, p) + " " + mdLine(it.title) +
          (it.place ? "（" + mdLine(it.place) + "）" : "") + (it.note ? ": " + clip(mdLine(it.note), 120) : ""));
      }
    });
    if (p.notes && p.notes.length) lines.push("", "### 予定のメモ", ...p.notes.slice(0, 10).map((n) => "- " + clip(mdLine(n), 120)));
    const mine = (Array.isArray(own) ? own : []).map((x) => str(x && x.name, 40)).filter(Boolean);
    return [today ? "## 今日の日付\n" + today + "（季節を考えるときは旅の日付を使う）" : "", lines.join("\n"),
      mine.length ? "## 自分で足した物（これは挙げない）\n" + mine.map((n) => "- " + mdLine(n)).join("\n") : "",
      "## 頼み\nこの旅の持ち物リストを作ってください。"].filter(Boolean).join("\n\n").slice(0, 24000);
  }
  /** 持ち物の並びをそろえる。名前の無い物・同じ名前の 2 つ目は捨てる。need は must・nice・own（知らなければ nice）。 */
  function normPackItems(list) {
    const out = [], seen = new Set();
    for (const x of Array.isArray(list) ? list : []) {
      if (!x || typeof x !== "object") continue;
      const name = str(x.name, 40), key = packKey(name);
      if (!name || seen.has(key)) continue;
      seen.add(key);
      const need = PACK_NEEDS.some((n) => n[0] === x.need) ? x.need : "nice";
      out.push({ id: typeof x.id === "string" && x.id ? x.id.slice(0, 30) : newId() + out.length, name, cat: packCat(str(x.cat, 20))[0], need,
        qty: str(x.qty, 30), why: str(x.why, 120), done: x.done === true });
      if (out.length >= PACK_MAX + 40) break;   // AI の分（PACK_MAX）と自分で足した分
    }
    return out;
  }
  /** 持ち物リストの返事を読む。{ reply: 一言, items }。AI の物は need を must・nice に（own は使わせない）。 */
  function parsePackReply(text) {
    const r = readJsonBlock(text);
    const v = r.value;
    const list = Array.isArray(v) ? v : v && Array.isArray(v.items) ? v.items : [];
    const items = normPackItems(list.map((x) => (x && typeof x === "object" ? Object.assign({}, x, { id: "", done: false, need: x.need === "must" ? "must" : "nice" }) : x))).slice(0, PACK_MAX);
    if (!items.length) throw new Error("AI の返事に持ち物（items）がありませんでした。もう一度押してください");
    return { reply: r.before.replace(/```[\s\S]*$/, "").trim(), items };
  }
  /** 作り直したリスト（fresh）に、前のリスト（old）のチェックと自分で足した物を残す。前の AI の物は fresh に置き換わる。 */
  function mergePack(old, fresh) {
    const prev = Array.isArray(old) ? old : [];
    const own = prev.filter((x) => x && x.need === "own");
    const ownKeys = new Set(own.map((x) => packKey(x.name)));
    const done = new Set(prev.filter((x) => x && x.done).map((x) => packKey(x.name)));
    const list = (Array.isArray(fresh) ? fresh : []).filter((x) => !ownKeys.has(packKey(x.name)))
      .map((x) => Object.assign({}, x, { done: done.has(packKey(x.name)) }));
    return [...list, ...own];
  }
  /** 自分で足す物。名前が空・同じ名前がもうあるときは null。 */
  function packAddItem(items, name) {
    const n = str(name, 40);
    if (!n || (Array.isArray(items) ? items : []).some((x) => packKey(x.name) === packKey(n))) return null;
    return { id: newId(), name: n, cat: "other", need: "own", qty: "", why: "", done: false };
  }
  function packStats(items) {
    const l = Array.isArray(items) ? items : [];
    return { total: l.length, done: l.filter((x) => x.done).length };
  }
  /** 画面と書き出しの並び。[{ need, label, icon, count, cats: [{ cat, label, icon, items }] }]（空の塊は出さない）。 */
  function packGroups(items) {
    const l = Array.isArray(items) ? items : [];
    return PACK_NEEDS.map(([need, label, icon]) => {
      const mine = l.filter((x) => x.need === need);
      const cats = PACK_CATS.map(([cat, cl, ci]) => ({ cat, label: cl, icon: ci, items: mine.filter((x) => packCat(x.cat)[0] === cat) })).filter((c) => c.items.length);
      return { need, label, icon, count: mine.length, cats };
    }).filter((g) => g.count);
  }
  /** 持ち物リストを Markdown に（チェックは - [x]）。メールの本文に貼っても読める。 */
  function packMarkdown(title, items, o) {
    const s = packStats(items);
    const out = ["# " + mdLine(title || "旅の予定") + " — 🎒 持ち物", "", "✅ " + s.done + " / " + s.total + " 詰めた"];
    for (const g of packGroups(items)) {
      out.push("", "## " + g.icon + " " + g.label);
      for (const c of g.cats) {
        if (g.need !== "own") out.push("", "### " + c.icon + " " + c.label);
        out.push("");
        for (const x of c.items) out.push("- [" + (x.done ? "x" : " ") + "] " + mdLine(x.name) + (x.qty ? "（" + mdLine(x.qty) + "）" : "") + (x.why ? " — " + mdLine(x.why) : ""));
      }
    }
    if (!s.total) out.push("", "（持ち物はまだありません）");
    out.push("", "---", "", "たびすけで作った持ち物リスト" + (o && o.today ? "（" + o.today + " に書き出した）" : "") + "。");
    return out.join("\n") + "\n";
  }
  /** 予定の印（持ち物リストを作ったあとに予定が変わったかを見る）。中身の短い要約の数。 */
  function planSig(plan) {
    const s = JSON.stringify(plan || null);
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return h.toString(36) + "." + s.length.toString(36);
  }

  // ---- 精算（#116）----
  // 予定の札「💴 精算」。ごはん・駐車場・スーパーのレシートや、宿の予約画面の写しなどの画像を、使う人の API キーで 1 枚ずつ AI に送り、
  // 日付・時刻・店・種類・合計・品目を読み取ってもらう。読んだ値は「確かめ待ち」の下書きにして、人が直して「残す」を押したものだけを数える。
  // 送るのは選んだ画像と読み方の指示だけ（予定・メモ・ほかの記録は送らない）。置き場は旅（trip.costs）と、画像は photos（この端末）。
  // 数えるのは自分の旅の費用だけ（割り勘はしない。#116 の返事「おすすめで」）。
  const COST_MAX_TOKENS = 6000;   // 考える分もここから使うので、返事の長さより多めに取る
  const COST_MAX = 300;          // 1 つの旅に残す記録の数
  const COST_ITEMS_MAX = 40;     // 1 枚の品目の数
  // 費用の種類。4 つ目は、予定の値段と比べるときに数える予定のジャンル（予定で足したジャンルは「そのほか」に数える）
  const COST_CATS = [
    ["meal", "ごはん・おやつ", "🍚", ["meal", "snack"]],
    ["move", "交通・駐車場", "🚃", ["move"]],
    ["hotel", "宿", "🏨", ["hotel"]],
    ["fun", "観光・入場・お風呂", "🎟️", ["spot", "event", "bath"]],
    ["shop", "買い物・お土産", "🛒", []],
    ["other", "そのほか", "💴", ["other"]]   // いつも最後（costCat が知らない種類をここにする）
  ];
  function costCat(id) { return COST_CATS.find((c) => c[0] === id) || COST_CATS[COST_CATS.length - 1]; }
  /** 予定のジャンルを費用の種類に。予定で足したジャンルは other。 */
  function costCatOfKind(kind) { const c = COST_CATS.find((x) => x[3].includes(kind)); return c ? c[0] : "other"; }
  const COST_SYSTEM = [
    "あなたは旅の費用を記録する係です。送られた 1 枚の画像（レシート・領収書・駐車場の精算書・切符・予約サイトや宿の予約画面の写しなど）から、払った費用を読み取ってください。",
    "返事は 1 つの ```json の囲みだけで返してください（前後に文を書かない）。",
    '{"date":"YYYY-MM-DD","time":"HH:MM","store":"店・施設の名前","cat":"meal|move|hotel|fun|shop|other","total":1234,"items":[{"name":"品の名前","yen":300}],"note":"ひとこと"}',
    "決まり:",
    "- total は実際に払った合計（税込・割引のあと）を円の数で。お預かり・お釣り・ポイントの残りは total にしない。予約画面なら支払う（支払った）合計。",
    "- cat は meal（ごはん・カフェ・おやつ・飲み物）、move（電車・バス・タクシー・飛行機・船・レンタカー・ガソリン・駐車場・高速道路）、hotel（宿泊・宿の追加の料金）、fun（観光地・施設の入場・体験・イベント・お風呂）、shop（スーパー・コンビニ・お土産・買い物）、other（そのほか）。",
    "- items は品目と金額（円の数）。" + COST_ITEMS_MAX + " まで。多いときはまとめてよい。読めない金額は yen を省く。",
    "- note には、払い方（現金・カードなど種類だけ）・泊数・人数・駐車した時間など、あとで見て分かる短い一言（40 字まで）。",
    "- 書かない物: カードの番号・会員番号・予約番号・電話番号・住所・人の名前・メールアドレス。",
    "- 日付・時刻が画像に無ければ省く。年が無ければ省かずに、月日だけ分かることを note に書き、date は省く。",
    "- 円でない通貨なら、total と yen は省き、note に通貨と金額を書く。",
    "- 費用の分かる画像でなければ、total を省き、note にわけを書く。",
    "- 値の無い欄は書かずに省く。文は日本語。"
  ].join("\n");
  const COST_CUT_HINT = "もう一度読むか、手で入れてください";
  /** 金額（円）を数に。数・「1,200」「¥1,200」「1,200 円」。読めなければ null。 */
  function yenNum(x) {
    if (typeof x === "number") return isFinite(x) ? Math.round(x) : null;
    const t = String(x == null ? "" : x).replace(/[０-９．，]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[−－]/g, "-").replace(/\s+/g, "");
    if (!t) return null;
    const y = priceYen(t);
    if (y !== null) return t[0] === "-" ? -y : y;   // 値引き（-100 円）
    const m = /^-?[\d,]+(?:\.\d+)?$/.exec(t);
    return m ? Math.round(parseFloat(t.replace(/,/g, ""))) : null;
  }
  function normCostItems(list) {
    const out = [];
    for (const x of Array.isArray(list) ? list : []) {
      if (!x || typeof x !== "object") continue;
      const name = str(x.name, 60);
      if (!name) continue;
      out.push({ name, yen: yenNum(x.yen) });
      if (out.length >= COST_ITEMS_MAX) break;
    }
    return out;
  }
  /** 1 つの費用の記録をそろえる。draft は確かめ待ち（合計に数えない）。 */
  function normCost(x) {
    const v = x && typeof x === "object" ? x : {};
    return {
      id: typeof v.id === "string" && v.id ? v.id.slice(0, 30) : newId(),
      date: ymd(v.date), time: hhmm(v.time), store: str(v.store, 60), cat: costCat(str(v.cat, 20))[0],
      total: yenNum(v.total), items: normCostItems(v.items), note: str(v.note, 200),
      photoId: typeof v.photoId === "string" ? v.photoId.slice(0, 30) : "",
      draft: v.draft === true, at: typeof v.at === "number" && isFinite(v.at) ? v.at : Date.now(),
      src: v.src === "ai" ? "ai" : "hand"
    };
  }
  /** 画像を読む頼み（画像と短い頼みだけ。予定やほかの記録は入れない）。b64 は base64 の JPEG。 */
  function costContent(b64) {
    return [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: String(b64 || "") } },
      { type: "text", text: "この画像の費用を読み取ってください。" }];
  }
  /** 読み取りの返事を、記録の欄（date・time・store・cat・total・items・note）に。JSON が無ければ投げる。 */
  function parseCostReply(text) {
    const v = readJsonBlock(text).value;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("AI の返事に読み取った値がありませんでした。" + COST_CUT_HINT);
    const c = normCost(v);
    return { date: c.date, time: c.time, store: c.store, cat: c.cat, total: c.total, items: c.items, note: c.note };
  }
  /** 品目を、直す欄の文（1 行に「品の名前 金額」）に。 */
  function costItemsText(items) {
    return (Array.isArray(items) ? items : []).map((x) => mdLine(x.name) + (x.yen !== null && x.yen !== undefined ? " " + x.yen : "")).join("\n");
  }
  /** 直す欄の文から品目に。行の終わりの数（「1,200」「¥1,200」「1200円」）を金額、前を名前に。 */
  function parseCostItemsText(text) {
    const out = [];
    for (const raw of String(text || "").split(/\n/)) {
      const line = raw.replace(/[ \t　]+/g, " ").trim();
      if (!line) continue;
      const m = /^(.*?)[\s:：]*([¥￥]?-?[\d,０-９，]+(?:\.\d+)?\s*円?)$/.exec(line);
      const name = m && m[1].trim() ? m[1].trim() : line;
      out.push({ name, yen: m && m[1].trim() ? yenNum(m[2]) : null });
    }
    return normCostItems(out);
  }
  /** 日付の札の名前。予定の日なら「1 日目」など、ほかは日付、無ければ「日付なし」。 */
  function costDayLabel(plan, date) {
    if (!date) return "日付なし";
    const days = plan && Array.isArray(plan.days) ? plan.days : [];
    const i = days.findIndex((d, k) => dayDate(plan, k) === date);
    return i >= 0 ? (days[i].label || (i + 1) + " 日目") : "旅の日のほか";
  }
  /** 精算のまとめ。確かめ待ち（draft）は数えない。
      返すのは { total, count, unknown（金額の無い記録の数）, drafts, planTotal（予定の値段の合計。無ければ null）,
      cats: [{ id, label, icon, yen, count, plan（予定の値段。無ければ null） }]（記録か予定の値段のある種類だけ）,
      days: [{ date, label, yen, count, list }]（日付の順。日付なしは最後。list は時刻の順） } */
  function costSummary(costs, plan) {
    const all = (Array.isArray(costs) ? costs : []).filter((c) => c && typeof c === "object");
    const list = all.filter((c) => !c.draft);
    const ps = plan && Array.isArray(plan.days) ? planSummary(plan) : null;
    const planYen = {};
    if (ps) ps.kinds.forEach((k, i) => {
      const c = ps.kindTotal[i];
      if (c.count > c.unknown) { const id = costCatOfKind(k[0]); planYen[id] = (planYen[id] || 0) + c.yen; }
    });
    const cats = COST_CATS.map(([id, label, icon]) => {
      const mine = list.filter((c) => costCat(c.cat)[0] === id);
      return { id, label, icon, yen: mine.reduce((s, c) => s + (c.total || 0), 0), count: mine.length, plan: id in planYen ? planYen[id] : null };
    }).filter((c) => c.count || c.plan !== null);
    const byDate = new Map();
    for (const c of list) { const k = c.date || ""; if (!byDate.has(k)) byDate.set(k, []); byDate.get(k).push(c); }
    const days = [...byDate.keys()].sort((a, b) => (!a) - (!b) || a.localeCompare(b)).map((date) => {
      const l = byDate.get(date).slice().sort((a, b) => toMin(a.time) - toMin(b.time) || a.at - b.at);
      return { date, label: costDayLabel(plan, date), yen: l.reduce((s, c) => s + (c.total || 0), 0), count: l.length, list: l };
    });
    const planTotal = Object.keys(planYen).length ? Object.values(planYen).reduce((s, y) => s + y, 0) : null;
    return { total: list.reduce((s, c) => s + (c.total || 0), 0), count: list.length, unknown: list.filter((c) => c.total === null).length,
      drafts: all.length - list.length, planTotal, cats, days };
  }
  /** 予定との差の文。「+1,200 円」「−300 円」「±0 円」。どちらかが無ければ ""。 */
  function diffYen(actual, planned) {
    if (actual === null || actual === undefined || planned === null || planned === undefined) return "";
    const d = Math.round(actual - planned);
    return (d > 0 ? "+" : d < 0 ? "−" : "±") + Math.abs(d).toLocaleString("en-US") + " 円";
  }
  /** 金額の文（0 は「0 円」。yenText は 0 を「無料」と書くので、合計ではこちらを使う）。 */
  function sumYen(n) { return n === null || n === undefined || !isFinite(n) ? "" : Math.round(n).toLocaleString("en-US") + " 円"; }
  /** 精算を Markdown に（合計・種類ごとの表・日ごとの一覧と品目）。 */
  function costMarkdown(title, costs, plan, o) {
    const s = costSummary(costs, plan);
    const out = ["# " + mdLine(title || "旅の予定") + " — 💴 精算", "", "合計: **" + sumYen(s.total) + "**（" + s.count + " 件" + (s.unknown ? "。金額の無い記録 " + s.unknown + " 件" : "") + "）"];
    if (s.planTotal !== null) out.push("", "予定の値段の合計: " + sumYen(s.planTotal) + "（差 " + diffYen(s.total, s.planTotal) + "）");
    if (!s.count) out.push("", "（費用の記録はまだありません）");
    else {
      out.push("", "## 種類ごと", "", ...mdTable(["種類", "実際", "件数", "予定", "差"],
        s.cats.map((c) => [c.icon + " " + c.label, sumYen(c.yen), c.count + " 件", c.plan === null ? "" : sumYen(c.plan), diffYen(c.yen, c.plan)])));
      out.push("", "## 日ごと");
      for (const d of s.days) {
        out.push("", "### " + mdLine(d.label) + (d.date ? "（" + mdDate(d.date) + "）" : "") + " — " + sumYen(d.yen), "");
        for (const c of d.list) {
          const k = costCat(c.cat);
          out.push("- " + (c.time ? c.time + " " : "") + k[2] + " " + (mdLine(c.store) || k[1]) + " — " + (c.total === null ? "金額なし" : sumYen(c.total)) + (c.note ? "（" + mdLine(c.note) + "）" : ""));
          for (const x of c.items) out.push("  - " + mdLine(x.name) + (x.yen !== null ? " " + sumYen(x.yen) : ""));
        }
      }
    }
    if (s.drafts) out.push("", "確かめ待ちの " + s.drafts + " 件は入れていません。");
    out.push("", "---", "", "たびすけで作った精算" + (o && o.today ? "（" + o.today + " に書き出した）" : "") + "。予定の値段は予定に書いてある円の金額です。");
    return out.join("\n") + "\n";
  }

  const api = {
    COST_MAX_TOKENS, COST_MAX, COST_ITEMS_MAX, COST_CATS, COST_SYSTEM, COST_CUT_HINT, costCat, costCatOfKind, yenNum, normCostItems, normCost, costContent, parseCostReply,
    costItemsText, parseCostItemsText, costDayLabel, costSummary, diffYen, sumYen, costMarkdown,
    PACK_MAX_TOKENS, PACK_MAX, PACK_CATS, PACK_NEEDS, PACK_SYSTEM, PACK_CUT_HINT, packCat, packKey, packUserMessage, normPackItems, parsePackReply, mergePack, packAddItem, packStats, packGroups, packMarkdown, planSig,
    PICK_MAX, pickKey, pickable, resolvePicks, togglePick, pickMessage,
    APP_VERSION, parseSwVersion, shortVersion, isOlder, SWIPE_MIN, swipeStep, stepId, waitText, clip, waitPct,
    MAX_RESEND, shouldResend, LOST_MESSAGE, chatGroups, currentChat,
    ENDPOINT, PLAN_MAX_TOKENS, BLOG_MAX_TOKENS, MAX_MESSAGE, DEFAULT_MODEL, MODELS, validModel, validKey, buildRequest, streamReader, planProgress, readReply, readJsonBlock,
    MAX_CONTINUE, CONTINUE_PROMPT, CUT_MESSAGE, PLAN_CUT_HINT, BLOG_CUT_HINT, continueMessages, joinContinuation,
    SEARCH_MAX_USES, SEARCH_USD, WEB_SEARCH_TOOL, searchOn, safeUrl, readSources,
    TRACK_INTERVALS, TRACK_DEFAULT, TRACK_MAX, trackOn, trackMinutes, trackDue, addTrack, trackOfDay, trackTrip,
    KINDS, GENRES, RESERVED_IDS, normGenres, planKinds, planGenres, kindLabel, kindIcon, PLACEHOLDERS, PLAN_SYSTEM, PLAN_SEARCH_NOTE, PLAN_NOSEARCH_NOTE, planSystem, normPlan, compactJson, numberDays, mergePlanPatch, planUserMessage, parsePlanReply,
    dayDate, hasDates, addDays, localDate, localTime, pickDay, toMin, nowIndex, itemKey, arriveKey, arrivedOf, compare, diffLabel,
    project, mapUrl, routeUrl, readExif,
    BLOG_SYSTEM, newRecords, blogContent, parseBlogReply, esc, blogHtml, exportHtml, mdLine, planMarkdown, planFileName, priceYen, compareCols, yenText,
    MODES, modeLabel, normOption, optMinutes, durText, optParts, genreMarkdown, itemYen, CMP_SORTS, optionCols, optionRows, planSummary, sumText, compareMarkdown,
    tripDate, sortTrips, searchTrips, tripText, PRICES, costOf, usd, newId
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CL_TRAVEL = api;
})(typeof window !== "undefined" ? window : globalThis);
