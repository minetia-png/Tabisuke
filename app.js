// たびすけ（Issue #53）の画面。決まりは core.js（window.CL_TRAVEL）。
// 設定（API キーを含む）・旅・メモ・写真・ブログは、この端末のブラウザの IndexedDB（crypto_lab_travel）にだけ置く。
// AI へはこのブラウザから Anthropic の API へ直接送る（予定の欄のメッセージと、ブログ・持ち物リスト〔#115〕を作るとき、精算〔#116〕で選んだ画像を読み取るときだけ）。「今日」のメモは送らない。
"use strict";
(function () {
  const C = window.CL_TRAVEL;
  const M = window.CL_CLAUDE;   // モデルの系統と版（claude_models.js）
  const $ = (id) => document.getElementById(id);
  const esc = C.esc;

  // ---- IndexedDB（kv・trips・records・photos・blogs）。開けないときは開いている間だけ覚える（ゲーム工房と同じ形） ----
  const STORES = ["kv", "trips", "records", "photos", "blogs"];
  const mem = Object.fromEntries(STORES.map((s) => [s, new Map()]));
  let dbp = null, memOnly = false;
  function db() {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        if (!window.indexedDB) { reject(new Error("IndexedDB がありません")); return; }
        const req = indexedDB.open("crypto_lab_travel", 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
          for (const s of STORES.slice(1)) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, { keyPath: "id" });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error("IndexedDB が開けません（ほかのタブが使っています）"));
        // iPhone の Safari で open の返事が来ないことがある（ゲーム工房 #38）。4 秒で見切る
        setTimeout(() => reject(new Error("IndexedDB の返事がありません")), 4000);
      }).catch((e) => { memOnly = true; throw e; });
    }
    return dbp;
  }
  async function tx(store, mode, fn) {
    let d;
    try { d = await db(); } catch (e) { return undefined; }
    return new Promise((resolve, reject) => {
      const t = d.transaction(store, mode);
      const r = fn(t.objectStore(store));
      t.oncomplete = () => resolve(r && "result" in r ? r.result : undefined);
      // 1 つの書き込みが失敗したときは t.error がまだ null のことがある。null で断ると、知らせが「null」になる（#82）
      t.onerror = (ev) => reject(t.error || (ev && ev.target && ev.target.error) || new Error("この端末に書き込めませんでした（IndexedDB）"));
      t.onabort = () => reject(t.error || new Error("この端末への書き込みが取り消されました（IndexedDB）"));
    });
  }
  const keyOf = (store, v, k) => (store === "kv" ? k : v.id);
  async function put(store, v, k) {
    mem[store].set(keyOf(store, v, k), v);
    await tx(store, "readwrite", (s) => (store === "kv" ? s.put(v, k) : s.put(v)));
  }
  async function get(store, k) {
    const v = await tx(store, "readonly", (s) => s.get(k));
    return memOnly ? mem[store].get(k) : v;
  }
  async function del(store, k) {
    mem[store].delete(k);
    await tx(store, "readwrite", (s) => s.delete(k));
  }
  async function all(store) {
    const v = await tx(store, "readonly", (s) => s.getAll());
    return memOnly ? [...mem[store].values()] : v || [];
  }

  // ---- 状態 ----
  let settings = { apiKey: "", model: C.DEFAULT_MODEL, modelV: M.MODEL_V, webSearch: true, track: true, trackMin: C.TRACK_DEFAULT };
  let spend = { usd: 0, calls: 0 };
  let trips = [];          // 全部の旅
  let records = [];        // 全部のメモと写真の記録（中身は小さい。写真の本体は photos）
  let blogs = [];          // 全部のブログ
  let tripId = null;       // 選んでいる旅
  // planCmp: 予定の札を比較の表で出すか（#98）。cmpSort: 表の並べ方（time 日時の順・price 安い順）
  const ui = { tab: "plan", planGenre: "all", planCmp: false, cmpSort: "time", day: 0, genre: 0, idx: 0, logTrip: null, logQ: "", logSort: "new" };
  const trip = () => trips.find((t) => t.id === tripId) || null;
  const plan = () => (trip() && trip().plan) || null;

  async function saveTrip(t) { t.updatedAt = Date.now(); await put("trips", t); }

  // ---- 写真の URL（blob から作り、使い回す） ----
  const urlCache = new Map();
  async function photoUrl(id) {
    if (urlCache.has(id)) return urlCache.get(id);
    const p = await get("photos", id);
    if (!p || !p.blob) return "";
    const u = URL.createObjectURL(p.blob);
    urlCache.set(id, u);
    return u;
  }

  // ---- 写真を小さくする（JPEG）。EXIF の向きはブラウザが直して描く ----
  async function loadBitmap(blob) {
    if (window.createImageBitmap) {
      try { return await createImageBitmap(blob, { imageOrientation: "from-image" }); } catch (e) { /* 下の形で */ }
    }
    return new Promise((resolve, reject) => {
      const u = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { resolve(img); setTimeout(() => URL.revokeObjectURL(u), 1000); };
      img.onerror = () => { URL.revokeObjectURL(u); reject(new Error("写真が読めませんでした")); };
      img.src = u;
    });
  }
  async function resize(blob, max, quality) {
    const img = await loadBitmap(blob);
    const w0 = img.width, h0 = img.height;
    const k = Math.min(1, max / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    cv.getContext("2d").drawImage(img, 0, 0, w, h);
    if (img.close) img.close();
    return new Promise((resolve, reject) => cv.toBlob((b) => (b ? resolve(b) : reject(new Error("写真を小さくできませんでした"))), "image/jpeg", quality));
  }
  function blobToDataUrl(b) {
    return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = () => reject(r.error); r.readAsDataURL(b); });
  }

  // ---- 位置（GPS）。許されない・取れないときは null ----
  function getPos() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) { resolve(null); return; }
      let done = false;
      const fin = (v) => { if (!done) { done = true; resolve(v); } };
      setTimeout(() => fin(null), 8000);
      navigator.geolocation.getCurrentPosition(
        (p) => fin({ lat: p.coords.latitude, lng: p.coords.longitude }),
        () => fin(null),
        { enableHighAccuracy: true, timeout: 7000, maximumAge: 60000 }
      );
    });
  }

  // ---- 位置の自動の記録（足あと。#79）----
  // たびすけを開いている（画面に出ている）間だけ、今日が旅の日の旅に、決めた間隔で今の位置を残す。
  // ブラウザは閉じている間・ほかのアプリの裏では位置を取れないので、戻ってきたときにすぐ 1 回取る。
  // 置き場は kv の "track:<旅の id>"（[{at, lat, lng}]）。この端末にだけ置き、AI にも書き出しにも入れない。
  let tracks = {};
  let trackBusy = false, trackTried = 0, trackNote = "", trackGen = 0;   // trackGen: 足あとを全部消すたびに 1 増える
  async function trackTick() {
    if (trackBusy || !C.trackOn(settings) || document.visibilityState !== "visible") return;
    const now = Date.now();
    const t = C.trackTrip(trips, tripId, now);
    if (!t) return;
    const list = tracks[t.id] || [];
    const min = C.trackMinutes(settings);
    const last = list.length ? list[list.length - 1].at : 0;
    if (!C.trackDue(last, now, min) || !C.trackDue(trackTried, now, min)) return;
    trackBusy = true;
    trackTried = now;
    const gen = trackGen;
    try {
      const pos = await getPos();
      if (gen !== trackGen || !C.trackOn(settings)) return;   // 待つ間に全部消した・切った（前は消した足あとが戻った。#201）
      if (!pos) { trackNote = "⚠️ " + C.localTime(now) + " は位置を取れませんでした（端末かブラウザの位置情報の許可を確かめてください）"; return; }
      tracks[t.id] = C.addTrack(tracks[t.id] || [], { at: Date.now(), lat: pos.lat, lng: pos.lng }, C.TRACK_MAX);
      trackNote = "";
      await put("kv", tracks[t.id], "track:" + t.id);
      if (ui.tab === "today" && t.id === tripId && plan() && genre() === "map") renderCard();
    } catch (e) { /* 残せなくても、次の回にまた試す */ } finally {
      trackBusy = false;
      if (ui.tab === "settings") renderTrack();
    }
  }
  function renderTrack() {
    const on = C.trackOn(settings);
    $("trackOn").checked = on;
    $("trackMin").innerHTML = C.TRACK_INTERVALS.map((m) => '<option value="' + m + '">' + m + " 分ごと</option>").join("");
    $("trackMin").value = String(C.trackMinutes(settings));
    $("trackMin").disabled = !on;
    const total = Object.values(tracks).reduce((n, l) => n + l.length, 0);
    const t = on ? C.trackTrip(trips, tripId, Date.now()) : null;
    let s;
    if (!on) s = "切っています。";
    else if (!t) s = "今日が旅の日の予定が無いので、今は記録していません。";
    else {
      const today = C.trackOfDay(tracks[t.id] || [], C.localDate(Date.now()));
      s = "📍 「" + t.title + "」に記録しています。今日は " + today.length + " 点" + (today.length ? "（最後は " + C.localTime(today[today.length - 1].at) + "）" : "") + "。";
    }
    $("trackNow").textContent = s + "　この端末にある足あとは全部で " + total + " 点。" + (on && trackNote ? "　" + trackNote : "");
    $("trackClear").disabled = !total;
  }

  // ---- AI に送る ----
  // 返事は文。o.withSources のときは { text, sources }（ウェブで調べたときの出典。#68）
  /** 送る時に使うモデルの版（系統を選んでいれば、いちばん新しい版）。 */
  const pickModel = () => M.resolve(settings.model, settings.apiKey);
  async function callAi(o) {
    const model = o.model || await pickModel();   // 続きを頼む間も同じ版のまま（前の返事の考えは、同じモデルにしか返せない）
    let base = o.messages.slice(), messages = base;
    let text = "", sources = [], done = [];   // done: 止まるまでに返ってきた中身（続きを頼むときに、そのまま付けて返す）
    let cuts = 0, pauses = 0;
    // 検索が長いと、サーバーが途中で止めて（pause_turn）続きを待つ。止まった返事をそのまま付けて 2 回まで続きを頼む。
    // 返事が出力の上限で切れたら（max_tokens）、そこまでの文を付けて続きを頼み、つなぐ（C.MAX_CONTINUE 回まで。#94）
    let resends = 0;   // 画面が隠れた間に通信が切れて、送り直した回数（#95）
    let searches = [];   // ウェブで調べた語（書きながら受け取る間に o.onStream へ渡す。#100）
    for (;;) {
      const r = C.buildRequest(Object.assign({}, settings, { model }), Object.assign({}, o, { messages, stream: true }));
      const sr = C.streamReader();
      // ほかのアプリへ切り替えている間に通信が切れたら、戻ってきてから同じ頼みを送り直す（#95。ゲーム工房の #74 を元にした 2026-12-05）
      let hid = document.hidden;
      const onHide = () => { if (document.hidden) hid = true; };
      document.addEventListener("visibilitychange", onHide);
      let res, v, lost = null;
      try {
        res = await fetch(r.url, { method: "POST", headers: r.headers, body: JSON.stringify(r.body), credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
        if (!res.ok) {
          try { v = await res.json(); } catch (e) { v = {}; }
        } else {
          // 書きながら受け取る（#100）。届いた分ごとに、そこまでの文と調べている語を o.onStream に渡す（返事の一言を先に出す）
          const before = text, seen = searches;
          const tell = () => { if (o.onStream) { searches = seen.concat(sr.searches()); o.onStream({ text: before + sr.text(), searches }); } };
          if (res.body && res.body.getReader) {
            const rd = res.body.getReader(), dec = new TextDecoder();
            for (;;) {
              const { done: end, value } = await rd.read();   // 読んでいる途中で切れたら投げる（下の catch で lost）
              if (end) break;
              sr.push(dec.decode(value, { stream: true }));
              tell();
            }
            sr.push(dec.decode());
          } else sr.push(await res.text());
          sr.end();
          tell();
          if (!sr.stopped() && !sr.error()) throw new Error("返事の途中で通信が切れました");
          v = sr.message();
        }
      } catch (e) {
        lost = e;
      } finally {
        document.removeEventListener("visibilitychange", onHide);
      }
      if (lost) {
        if (C.shouldResend(hid, resends)) {
          resends++;
          if (o.onResend) o.onResend(resends);
          await untilVisible();
          await new Promise((ok) => setTimeout(ok, 1000));   // 戻ってすぐは、通信がまだ使えないことがある
          continue;
        }
        if (hid) throw new Error(C.LOST_MESSAGE);
        throw new Error("AI に届きませんでした。ネットにつながっていないか、このページを配ったサイトの決まり（CSP）が Anthropic への通信を許していません: " + lost.message);
      }
      if (res.ok && v.usage) {
        spend = { usd: spend.usd + C.costOf(r.body.model, v.usage), calls: spend.calls + 1 };
        await put("kv", spend, "spend").catch(() => {});   // 使った額を残せなくても、届いた返事は捨てない（#82）
      }
      // 書いている途中で API がエラーを返した（混み合っている など。#100）
      if (res.ok && sr.error()) throw new Error("AI の返事が途中でエラーになりました: " + sr.error() + "。少し待って、もう一度送ってください");
      if (!res.ok) {
        const hint = r.body.tools ? "（ウェブで調べるのに対応していないモデルか、組織の設定で検索が止められているときは、⚙️ 設定の「ウェブで調べる」を切ると送れます）" : "";
        throw new Error("AI の返事がエラーでした（" + res.status + "）: " + ((v.error && v.error.message) || "（説明なし）") + hint);
      }
      const rep = C.readReply(v);
      // 切れた続きの 1 つ目の返事は、囲みの書き出しや重なりを外してつなぐ。止まった返事（pause_turn）の続きは、そのまま足す
      text = cuts && !done.length ? C.joinContinuation(text, rep.text) : text + rep.text;
      for (const s of rep.sources) if (!sources.some((x) => x.url === s.url) && sources.length < 8) sources.push(s);
      if (rep.cut) {
        // 文が 1 字も無いまま切れたら（調べものだけで上限に着いた）、付けて返す文が無いので続きは頼めない
        if (!text.trim()) throw new Error("AI の返事が、文を書き始める前に長さの上限で切れました。" + (o.cutHint || ""));
        if (cuts >= C.MAX_CONTINUE) throw new Error(C.CUT_MESSAGE + (o.cutHint || ""));
        cuts++;
        base = C.continueMessages(o.messages, text);
        messages = base;
        done = [];
        if (o.onContinue) o.onContinue(cuts);
        continue;
      }
      if (!rep.paused) break;
      if (++pauses > 2) throw new Error("AI が調べものの途中で止まりました。もう一度送ってください");
      if (o.onPause) o.onPause(pauses);   // 調べものが長くて続きを頼んでいる（待ちのカードに出す。#95）
      done = done.concat(Array.isArray(v.content) ? v.content : []);
      messages = base.concat([{ role: "assistant", content: done }]);
    }
    if (!text.trim()) throw new Error("AI の返事に文がありませんでした");
    return o.withSources ? { text, sources } : text;
  }
  // 画面が見えるようになるまで待つ（見えていればすぐ）
  function untilVisible() {
    return new Promise((ok) => {
      if (!document.hidden) { ok(); return; }
      const f = () => { if (!document.hidden) { document.removeEventListener("visibilitychange", f); ok(); } };
      document.addEventListener("visibilitychange", f);
    });
  }

  // ---- タブ ----
  function show(tab) {
    ui.tab = tab;
    for (const b of document.querySelectorAll(".tabs button")) b.classList.toggle("on", b.dataset.tab === tab);
    $("planView").hidden = tab !== "plan";
    $("todayView").hidden = tab !== "today";
    $("logView").hidden = tab !== "log";
    $("settingsView").hidden = tab !== "settings";
    $("top").hidden = !(tab === "plan" || tab === "today");
    $("sendBar").hidden = !(tab === "plan" || tab === "today");
    $("sendErr").textContent = "";
    const memo = tab === "today";
    $("camBtn").hidden = !memo;
    $("photoMenu").hidden = true;
    $("camBtn").setAttribute("aria-expanded", "false");
    setHint();
    // 予定を開いたら、AI の返事・失敗の印（下のタブ）は見たことにする。失敗して戻せていない文は、欄が空なら戻す（#93）
    if (tab === "plan" && pend && pend.state !== "wait") {
      pend.seen = true;
      if (pend.state === "done") pend = null;
      else restorePend();
    }
    syncSend();
    syncAiTab();
    if (tab === "plan") renderPlan();
    if (tab === "today") { pickToday(); renderToday(); }
    if (tab === "log") renderLog();
    if (tab === "settings") renderSettings();
    document.getElementById("main").scrollTop = 0;
  }
  for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => show(b.dataset.tab));
  $("aiFloat").addEventListener("click", () => show("plan"));
  // 送る欄のヒント（短い文。#69）。読み上げには長い説明を渡す
  function setHint() {
    const k = ui.tab === "today" ? "memo" : plan() ? "plan" : "newPlan";
    $("msg").placeholder = C.PLACEHOLDERS[k];
    $("msg").setAttribute("aria-label", k === "memo" ? "メモ（この画面に紐づけて残す。AI には送りません）" : k === "plan" ? "AI に直してほしいこと（例: 2 日目の昼を海鮮に）" : "旅のメモ（タイトル・日数・行きたい所・ホテル・交通など）。送ると AI が予定を作ります");
  }

  // ---- 旅の選ぶ欄 ----
  function renderTripPick() {
    const sel = $("tripPick");
    const list = C.sortTrips(trips, "new");
    sel.innerHTML = list.length ? list.map((t) => '<option value="' + esc(t.id) + '">' + esc(t.title) + "</option>").join("") : '<option value="">（旅がまだありません）</option>';
    sel.value = tripId || "";
  }
  $("tripPick").addEventListener("change", async () => {
    tripId = $("tripPick").value || null;
    await put("kv", tripId, "current");
    ui.planGenre = "all";
    show(ui.tab);
  });
  $("newTrip").addEventListener("click", async () => {
    const t = { id: C.newId(), title: "新しい旅（" + C.localDate(Date.now()) + "）", createdAt: Date.now(), updatedAt: Date.now(), plan: null, chat: [], actual: {} };
    trips.push(t);
    await saveTrip(t);
    tripId = t.id;
    await put("kv", tripId, "current");
    renderTripPick();
    show("plan");
    $("msg").focus();
  });

  // ---- 予定 ----
  // 札: スケジュール・決まったジャンル・予定で追加したジャンル（#69）・マップ・名物とメモ
  // 「🎒 持ち物」（#115）は名物・メモのあと、「💴 精算」（#116）はそのあと（いちばん右。左右にはらうと端から回る）
  const planChips = (p) => [["all", "🗓️ スケジュール"], ...C.planKinds(p).filter((k) => k[0] !== "other").map((k) => [k[0], k[2] + " " + k[1]]), ["map", "🗺️ マップ"], ["more", "🍱 名物・メモ"], ["pack", "🎒 持ち物"], ["cost", "💴 精算"]];
  function chipsHtml(list, on, attr) {
    return list.map((c) => '<button type="button" class="chip' + (c[0] === on ? " on" : "") + '" ' + attr + '="' + esc(c[0]) + '">' + esc(c[1]) + "</button>").join("");
  }
  // 項目のくわしい中身（予定の並びと「今日」のカードで同じ）: 営業時間・営業日・値段・ショー・ひとこと・候補（交通の案は乗り物・区間・時間・料金と時刻表）（#98）
  // pk は選ぶ鍵（#102。予定の並びのときだけ）。候補が 2 つ以上なら、案ごとに「選ぶ」を付ける
  function itemDetailHtml(it, pk) {
    const shows = Array.isArray(it.shows) ? it.shows : [];
    const opts = Array.isArray(it.options) ? it.options : [];
    const canPick = !!pk && C.pickable(it);
    const picked = canPick ? picks()[pk] : undefined;
    return (it.hours || it.price ? '<div class="itSub">' + (it.hours ? "🕘 " + esc(it.hours) + " " : "") + (it.price ? "💴 " + esc(it.price) : "") + "</div>" : "") +
      (it.openDays ? '<div class="itSub">📅 ' + esc(it.openDays) + "</div>" : "") +
      (shows.length ? '<div class="itShows">🎭 ' + shows.map((s) => "<span>" + (s.time ? "<b>" + esc(s.time) + "</b> " : "") + esc(s.name) + "</span>").join("") + "</div>" : "") +
      (it.note ? '<div class="itNote">' + esc(it.note) + "</div>" : "") +
      (opts.length ? '<ul class="opts' + (canPick ? " pickOpts" : "") + '">' + opts.map((o, k) => {
        const parts = C.optParts(o);
        const tt = Array.isArray(o.timetable) ? o.timetable : [];
        return "<li" + (picked === k ? ' class="picked"' : "") + ">" + (canPick ? pickBtn(pk, k, o.name) : "") + "<b>" + esc(o.name) + "</b>" + (parts.length ? ' <span class="optParts">' + parts.map(esc).join("・") + "</span>" : "") + (o.note ? " " + esc(o.note) : "") +
          (tt.length ? '<details class="tt"><summary>🕘 時刻表（' + tt.length + " 本）</summary><p>" + tt.map((x) => "<span>" + esc(x) + "</span>").join("") + "</p></details>" : "") + "</li>";
      }).join("") + "</ul>" : "");
  }
  // 「選ぶ」のボタン（#102）。押すたびに 選ぶ ⇔ 選んだ。同じ項目のほかの案を押すと入れ替わる
  function pickBtn(pk, k, name) {
    const on = picks()[pk] === k;
    return '<button type="button" class="pickBtn' + (on ? " on" : "") + '" data-pick="' + esc(pk) + '" data-opt="' + k + '" aria-pressed="' + on + '" aria-label="' + esc(name) + "を" + (on ? "選ぶのをやめる" : "選ぶ") + '">' + (on ? "✅ 選んだ" : "☐ 選ぶ") + "</button>";
  }
  // 選んでいる案（#102）。予定が変わったら（作り直した・旅を替えた）消す。開いている間だけ覚える
  function picks() {
    const p = plan();
    if (ui.picksPlan !== p) { ui.picksPlan = p; ui.picks = {}; }
    return ui.picks;
  }
  // 選んだ案の帯（#102）。選んでいるときは、選んだ物の一覧と「🔄 選んだ案で作り直す」「選ぶのをやめる」。
  // 選んでいないときは、選べる項目があれば一行の案内だけ
  function pickBarHtml(p) {
    const list = C.resolvePicks(p, picks());
    if (!list.length) {
      const n = p.days.reduce((s, d) => s + d.items.filter(C.pickable).length, 0);
      return n ? '<p class="note pickHint">💡 交通・宿・ごはんなどの候補の「☐ 選ぶ」を押して、選んだ案で予定を作り直せます（候補のある項目 ' + n + " つ）。</p>" : "";
    }
    const wait = !!pend && pend.state === "wait";
    return '<div class="pickBar" role="region" aria-label="選んだ案"><p class="pbHead">✅ 選んだ案 <b>' + list.length + "</b> つ</p>" +
      '<ul class="pbList">' + list.map((x) => '<li><span class="pbWhere">' + esc(x.dayLabel) + " " + esc(x.item.time || "--:--") + " " + esc(C.kindIcon(x.item.kind, p)) + " " + esc(C.clip(x.item.title, 20)) + "</span> → <b>" + esc(x.opt.name) + "</b>" +
        '<button type="button" class="small pbDel" data-pick="' + esc(x.key) + '" data-opt="' + x.k + '" aria-label="' + esc(x.opt.name) + 'を選ぶのをやめる">✖</button></li>').join("") + "</ul>" +
      '<div class="row"><button type="button" class="pbGo" data-pick-go' + (wait ? " disabled" : "") + ">🔄 選んだ案で予定を作り直す</button>" +
      '<button type="button" class="small" data-pick-clear>選ぶのをやめる</button></div>' +
      '<p class="note">AI が、選んだ案を予定で使う案にして、前後の時刻や移動をつなぎ直します（選ばなかった案は候補に残ります）。下の欄に書いた文があれば、いっしょに頼みます。</p></div>';
  }
  function itemHtml(it, prev, day) {
    const links = '<a href="' + esc(C.mapUrl(it)) + '" target="_blank" rel="noopener noreferrer">📍 地図</a>' +
      (prev ? ' <a href="' + esc(C.routeUrl(prev, it)) + '" target="_blank" rel="noopener noreferrer">🚃 ここへの道</a>' : "");
    return '<li class="item k-' + esc(it.kind) + '"><div class="itTime">' + esc(it.time || "--:--") + (it.end ? "<small>〜" + esc(it.end) + "</small>" : "") + "</div>" +
      '<div class="itBody"><div class="itTitle">' + esc(C.kindIcon(it.kind, plan())) + " " + esc(it.title) + "</div>" +
      (it.place ? '<div class="itSub">' + esc(it.place) + "</div>" : "") +
      itemDetailHtml(it, day === undefined ? null : C.pickKey(day, it)) + '<div class="itLinks">' + links + "</div></div></li>";
  }
  function dayHead(p, i) {
    const date = C.dayDate(p, i);
    return "<h3>" + esc(p.days[i].label) + (date ? ' <small>' + esc(date) + "</small>" : "") + "</h3>";
  }
  // 比較の表（#98）。スケジュール・マップ・名物とメモのほかの札（交通・宿・ごはん・おやつ・スポット・足したジャンル）の上に「⚖️ 比べる」を出し、
  // 押すとそのジャンルの項目を 1 列ずつ横に並べる。左の見出しの列（日時・場所…）は止めておき、列は横に動かして見る。
  // 表の上で始めた横の指の動きは、札の切り替えに数えない（表を横に動かすため。touchstart の .cmpWrap）
  // 書き出しの 2 つのボタン（#98）。scope は genre（そのジャンルの一覧）・cmp（比較の表）。押したあとの知らせは、同じ帯の [data-md-msg] に出す
  function mdButtons(scope, what) {
    return '<span class="mdBtns"><button type="button" class="small" data-md="copy" data-md-scope="' + scope + '" title="' + esc(what) + 'を文でコピー">📋 コピー</button>' +
      '<button type="button" class="small" data-md="file" data-md-scope="' + scope + '" title="' + esc(what) + 'を Markdown のファイルに">📤 .md</button></span>';
  }
  // 札の上の帯。リストのときは「⚖️ 比べる」と書き出し、表のときは「リストに戻る」・並べ方・書き出し（#98）。
  // スケジュールの札では「⚖️ 全体を比べる」（プラン全体の比較）。全体の書き出しは、これまでどおり予定の下にある
  function cmpBar(on, kind) {
    const all = kind === "all";
    const name = all ? "プラン全体の比較" : C.kindLabel(kind, plan()).replace(/^\S+ /, "");
    if (!on) return '<div class="cmpBar"><button type="button" data-cmp="on" class="cmpBtn">⚖️ ' + (all ? "全体を比べる" : "比べる（表にする）") + "</button>" +
      (all ? "" : mdButtons("genre", name + "の一覧")) + '<p class="note cmpMsg" data-md-msg role="status"></p></div>';
    const sorts = all ? [] : C.CMP_SORTS;
    return '<div class="cmpBar"><button type="button" data-cmp="off">📋 リストに戻る</button>' + mdButtons("cmp", all ? name : name + "の比較") +
      (sorts.length ? '<span class="cmpSort" role="group" aria-label="並べ方">' + sorts.map(([id, label]) =>
        '<button type="button" data-cmp-sort="' + id + '" class="small' + (ui.cmpSort === id ? " on" : "") + '" aria-pressed="' + (ui.cmpSort === id) + '">' + esc(label) + "</button>").join("") + "</span>" : "") +
      '<p class="note cmpMsg" data-md-msg role="status"></p></div>';
  }
  // 表を 1 つ作る。cols は列の並び、head(c, k) は列の見出しの HTML、rows は [見出し, (c, k) => 中身の HTML, いつも出すか]。
  // mark(k) は列の印のクラス（best いちばん安い・fast いちばん早い）。どの列にも中身の無い行は出さない
  function tableHtml(label, corner, cols, head, rows, mark) {
    const cls = (k) => { const m = mark(k); return m ? ' class="' + m + '"' : ""; };
    const thead = '<tr><th scope="col" class="cmpCorner">' + corner + "</th>" + cols.map((c, k) => '<th scope="col"' + cls(k) + ">" + head(c, k) + "</th>").join("") + "</tr>";
    const body = rows.map(([name, f, always]) => {
      const cells = cols.map((c, k) => f(c, k));
      if (!always && cells.every((x) => !x)) return "";
      return '<tr><th scope="row">' + esc(name) + "</th>" + cells.map((x, k) => "<td" + cls(k) + ">" + (x || '<span class="cmpNone">—</span>') + "</td>").join("") + "</tr>";
    }).join("");
    return '<div class="cmpWrap" tabindex="0" aria-label="' + esc(label) + '"><table class="cmp"><thead>' + thead + "</thead><tbody>" + body + "</tbody></table></div>";
  }
  const badge = (best, fast) => (best ? '<span class="cmpBest">💰 いちばん安い</span>' : "") + (fast ? '<span class="cmpBest cmpFast">⏱️ いちばん早い</span>' : "");
  function compareHtml(p, kind) {
    if (kind === "all") return summaryHtml(p);
    const r = C.compareCols(p, kind, ui.cmpSort);
    const cols = r.cols;
    if (!cols.length) return '<p class="note">このジャンルの予定はありません。</p>';
    const best = new Set(r.cheapest), fast = new Set(r.fastest);
    const link = (href, s) => '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + s + "</a>";
    const rows = [
      ["🗓️ 日時", (c) => esc(c.dayLabel) + (c.date ? "<small>" + esc(c.date) + "</small>" : "") + "<b>" + esc(c.item.time || "--:--") + (c.item.end ? "〜" + esc(c.item.end) : "") + "</b>", true],
      ["💴 値段", (c, k) => (c.item.price ? esc(c.item.price) : "") + (!c.item.price && c.yen !== null ? "<small>候補で " + esc(C.yenText(c.yen)) + " から</small>" : "") + badge(best.has(k), false)],
      ["⏱️ かかる時間", (c, k) => (c.minutes ? esc(C.durText(c.minutes)) : "") + badge(false, fast.has(k))],
      ["📍 場所", (c) => (c.item.place ? esc(c.item.place) + "<br>" : "") + (c.item.place || c.item.lat !== null ? link(C.mapUrl(c.item), "地図") : "")],
      ["🕘 営業時間", (c) => esc(c.item.hours)],
      ["📅 営業日", (c) => esc(c.item.openDays || "")],
      ["🎭 ショー", (c) => (c.item.shows || []).map((s) => (s.time ? "<b>" + esc(s.time) + "</b>" : "") + esc(s.name)).join("")],
      [kind === "move" ? "🚃 移動の案" : "🍽️ 候補", (c) => (c.item.options || []).length ? '<ul class="cmpOpts">' + c.item.options.map((o) => "<li><b>" + esc(o.name) + "</b>" + (o.price ? ' <span class="cmpPrice">' + esc(o.price) + "</span>" : "") + "</li>").join("") + "</ul>" : ""],
      ["📝 ひとこと", (c) => esc(c.item.note)]
    ];
    let h = '<p class="note cmpHint">' + (cols.length > 2 ? "表を横に動かすと、ほかの列が見えます。" : "") + "値段は書いてある円の金額で比べています（変わることがあります）。</p>" +
      tableHtml(C.kindLabel(kind, p) + "の比較の表", esc(C.kindLabel(kind, p)) + "<small>" + cols.length + " 件</small>", cols, (c) => esc(c.item.title), rows,
        (k) => [best.has(k) ? "best" : "", fast.has(k) ? "fast" : ""].filter(Boolean).join(" "));
    // 候補が 2 つ以上ある項目は、その下に案どうしの表（電車・バス・飛行機…、レンタカーの貸出・返却の場所と時間の組み合わせ、ごはんの候補）
    const multi = cols.filter((c) => (c.item.options || []).length >= 2);
    if (multi.length) h += "<h3>" + (kind === "move" ? "🚃 移動の案の比較" : "🍽️ 候補の比較") + "</h3>" + multi.map((c) => optionTableHtml(c)).join("");
    return h;
  }
  function optionTableHtml(c) {
    const it = c.item, r = C.optionCols(it, ui.cmpSort);
    const best = new Set(r.cheapest), fast = new Set(r.fastest);
    const rows = C.optionRows(it).map(([name, f]) => {
      if (name === "時刻表") return ["🕘 時刻表", (x) => (x.opt.timetable || []).length ? '<details class="tt"><summary>' + x.opt.timetable.length + " 本</summary><p>" + x.opt.timetable.map((t) => "<span>" + esc(t) + "</span>").join("") + "</p></details>" : ""];
      if (name === "値段") return ["💴 値段", (x, k) => esc(f(x.opt)) + badge(best.has(k), false)];
      if (/時間$/.test(name)) return ["⏱️ " + name, (x, k) => esc(f(x.opt)) + badge(false, fast.has(k))];
      return [name, (x) => esc(f(x.opt))];
    });
    // 表の上でも案を選べる（#102）。選んだ列は緑の地
    const pk = C.pickKey(c.day, it), on = picks()[pk];
    rows.unshift(["✅ 選ぶ", (x) => pickBtn(pk, x.k, x.opt.name), true]);
    return '<div class="optCmp"><p class="optHead"><b>' + esc(c.item.time || "--:--") + " " + esc(it.title) + "</b> <small>" + esc(c.dayLabel) + "</small></p>" +
      tableHtml(it.title + "の案の比較の表", "案<small>" + r.cols.length + " つ</small>", r.cols, (x) => esc(x.opt.name), rows,
        (k) => [best.has(k) ? "best" : "", fast.has(k) ? "fast" : "", r.cols[k].k === on ? "picked" : ""].filter(Boolean).join(" ")) + "</div>";
  }
  // プラン全体の比較（#98）: ジャンル × 日 の件数と値段の合計。いちばん下が日ごとの合計、いちばん右がジャンルごとの合計
  function summaryHtml(p) {
    const s = C.planSummary(p);
    if (!s.kinds.length) return '<p class="note">予定がありません。</p>';
    const cell = (c) => (!c || !c.count ? "" : "<b>" + esc(c.count - c.unknown ? C.yenText(c.yen) || "0 円" : "—") + "</b><small>" + c.count + " 件" + (c.unknown ? "（値段不明 " + c.unknown + "）" : "") + "</small>");
    const cols = [...s.days.map((d, i) => ({ head: esc(d.label) + (d.date ? "<small>" + esc(d.date) + "</small>" : ""), get: (k) => (k < 0 ? s.dayTotal[i] : s.cells[k][i]) })),
      { head: "合計", get: (k) => (k < 0 ? s.total : s.kindTotal[k]) }];
    const rows = [...s.kinds.map((k, i) => [k[2] + " " + k[1], (c) => cell(c.get(i))]), ["🧮 合計", (c) => cell(c.get(-1)), true]];
    return '<p class="note cmpHint">ジャンルごと・日ごとの件数と、書いてある円の金額の合計です（候補しか値段の無い項目は、いちばん安い候補で数えます）。</p>' +
      tableHtml("プラン全体の比較の表", "ジャンル", cols, (c) => c.head, rows, (k) => (k === cols.length - 1 ? "sum" : ""));
  }
  // ---- 持ち物リスト（#115）----
  // 予定の札「🎒 持ち物」。「🤖 予定から持ち物リストを作る」で、今の予定を AI に送り、旅に合わせた持ち物を挙げてもらう
  // （❗ 必ず要る物・💡 あったら便利な物を分類ごとに。わけ〔どの予定のためか〕つき）。チェックで詰めた物に印、✍️ 自分で足す、✖ で外す。
  // 作り直しても、チェックと自分で足した物は残す（C.mergePack）。置き場は旅（trip.pack）。予定を頼む道（askPlan・pend）とは別に動く。
  // ui.packJob: いま頼んでいる持ち物リスト { tripId, at, state: "wait"・"fail", err }（開いている間だけ覚える）
  function packHtml(t, p) {
    const pk = t && t.pack && Array.isArray(t.pack.items) ? t.pack : null;
    const items = pk ? pk.items : [];
    const job = ui.packJob || null;
    const waitAny = !!job && job.state === "wait";
    const mine = job && job.tripId === t.id ? job : null;
    const hasAi = items.some((x) => x.need !== "own");
    let h = '<div class="cmpBar packBar"><button type="button" class="cmpBtn" data-pack="make"' + (waitAny ? " disabled" : "") + ">" +
      (hasAi ? "🔄 予定に合わせて作り直す" : "🤖 予定から持ち物リストを作る") + "</button>" +
      (items.length ? mdButtons("pack", "持ち物リスト") : "") + '<p class="note cmpMsg" data-md-msg role="status"></p></div>';
    if (mine && mine.state === "wait") {
      h += '<p class="aiSay aiNow packWait" role="status">🤖 AI が予定を読んで、持ち物を考えています… <b data-pack-sec aria-hidden="true">' + esc(C.waitText(Date.now() - mine.at)) + "</b>" +
        "<small>目安 20 秒〜1 分。ほかの札やタブを見ていても続きます（たびすけを閉じると止まります）。</small></p>";
    } else if (waitAny) {
      h += '<p class="note">別の旅の持ち物リストを作っています。終わってから押してください。</p>';
    } else if (mine && mine.state === "fail") {
      h += '<p class="aiSay aiFail" role="alert">⚠️ 持ち物リストを作れませんでした: ' + esc(mine.err) + "<small>前のリストとチェックはそのままです。</small></p>";
    } else if (pk && pk.say) h += '<p class="aiSay">💬 ' + esc(pk.say) + "</p>";
    if (hasAi && pk.sig && pk.sig !== C.planSig(p) && !(mine && mine.state === "wait")) {
      h += '<p class="note packStale">🗓️ 持ち物リストを作ったあとに予定が変わりました。「🔄 予定に合わせて作り直す」で合わせられます（チェックと自分で足した物は残ります）。</p>';
    }
    if (!items.length && !(mine && mine.state === "wait")) {
      h += '<div class="empty packEmpty"><p>🎒 まだ持ち物リストがありません。</p>' +
        "<p>上のボタンを押すと、AI が予定（行き先・日数・季節・温泉やテーマパークなどの予定）を読んで、「❗ 必ず要る物」と「💡 あったら便利な物」を、どの予定のためかを添えて挙げます。</p>" +
        (settings.apiKey ? "" : '<p class="note">🔑 先に ⚙️ 設定で API キーを入れてください。</p>') + "</div>";
    }
    if (items.length) {
      const s = C.packStats(items), pct = s.total ? Math.round(100 * s.done / s.total) : 0;
      h += '<div class="packProg"><span>✅ <b>' + s.done + "</b> / " + s.total + " 詰めた</span>" +
        '<span class="packMeter" role="progressbar" aria-label="詰めた割合" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '"><span style="width:' + pct + '%"></span></span></div>';
      h += C.packGroups(items).map((g) => '<h3 class="packNeed n-' + g.need + '">' + g.icon + " " + esc(g.label) + " <small>" + g.count + "</small></h3>" +
        g.cats.map((c) => (g.need === "own" ? "" : '<h4 class="packCat">' + c.icon + " " + esc(c.label) + "</h4>") +
          '<ul class="packList">' + c.items.map(packItemHtml).join("") + "</ul>").join("")).join("");
    }
    h += '<div class="row packAdd"><input type="text" id="packNew" maxlength="40" enterkeyhint="done" placeholder="持ち物を追加（例: 折りたたみ傘）" aria-label="持ち物を自分で足す">' +
      '<button type="button" data-pack="add">＋ 追加</button></div>';
    if (items.length) h += '<div class="row packTools"><button type="button" class="small" data-pack="uncheck">☐ チェックを全部外す</button>' +
      '<button type="button" class="small danger" data-pack="clear">🗑️ リストを消す</button></div>';
    h += '<p class="note">AI に送るのは、今の予定（日付・時刻・種類・名前・場所・ひとこと・予定のメモ）と、自分で足した物の名前だけです。ウェブでは調べません。チェックはこの端末にだけ残します。</p>';
    return h;
  }
  function packItemHtml(x) {
    return '<li class="packItem' + (x.done ? " done" : "") + '"><label><input type="checkbox" data-pack-id="' + esc(x.id) + '"' + (x.done ? " checked" : "") + ">" +
      '<span class="packName">' + esc(x.name) + (x.qty ? " <small>" + esc(x.qty) + "</small>" : "") + "</span></label>" +
      (x.why ? '<span class="packWhy">' + esc(x.why) + "</span>" : "") +
      '<button type="button" class="small packDel" data-pack="del" data-pack-del="' + esc(x.id) + '" aria-label="' + esc(x.name) + 'をリストから外す">✖</button></li>';
  }
  async function makePack() {
    const t = trip(), p = plan();
    if (!t || !p || (ui.packJob && ui.packJob.state === "wait")) return;
    if (!settings.apiKey) { ui.packJob = { tripId: t.id, at: Date.now(), state: "fail", err: "🔑 先に ⚙️ 設定で API キーを入れてください" }; renderPlan(); return; }
    const job = ui.packJob = { tripId: t.id, at: Date.now(), state: "wait", err: "" };
    const tick = setInterval(() => { for (const el of document.querySelectorAll("[data-pack-sec]")) el.textContent = C.waitText(Date.now() - job.at); }, 1000);
    if (ui.tab === "plan") renderPlan();
    try {
      const own = t.pack && Array.isArray(t.pack.items) ? t.pack.items.filter((x) => x.need === "own") : [];
      const model = await pickModel();
      const text = await callAi({ model, system: C.PACK_SYSTEM, maxTokens: C.PACK_MAX_TOKENS, cutHint: C.PACK_CUT_HINT,
        messages: [{ role: "user", content: C.packUserMessage(p, own, C.localDate(Date.now())) }] });
      const r = C.parsePackReply(text);
      // 待つ間に足した・チェックした物も残す（いまの t.pack と合わせる）
      t.pack = { items: C.mergePack(t.pack && t.pack.items, r.items), say: r.reply, at: Date.now(), sig: C.planSig(p), model };
      ui.packJob = null;
      // 残せなくても、届いたリストは開いている間は見せる
      await saveTrip(t).catch((err) => { $("sendErr").textContent = "持ち物リストをこの端末に残せませんでした（開いている間だけ覚えています）: " + ((err && err.message) || err); });
    } catch (err) {
      job.state = "fail";
      job.err = (err && err.message) || String(err);
    } finally {
      clearInterval(tick);
      if (ui.tab === "plan") renderPlan();
    }
  }
  // 持ち物を変えたら残して、同じ位置のまま出し直す
  async function savePack(t) {
    const main = $("main"), top = main.scrollTop;
    try { await saveTrip(t); $("sendErr").textContent = ""; }
    catch (err) { $("sendErr").textContent = "持ち物をこの端末に残せませんでした（開いている間だけ覚えています）: " + ((err && err.message) || err); }
    renderPlan();
    main.scrollTop = top;
  }

  // ---- 精算（#116）----
  // 予定の札「💴 精算」。レシート・予約画面の写しなどの画像を撮る・読み込むと、画像をこの端末に残し、確かめてから 1 枚ずつ AI に送って
  // 日付・時刻・店・種類・合計・品目を読み取ってもらう。読んだ値は「確かめ待ち」の下書きにし、人が直して「✅ 残す」を押したものだけを合計に数える。
  // 置き場は旅（trip.costs）と photos。AI に送るのは画像と読み方の指示だけ（C.costContent）。
  // ui.costJob: いま読んでいる画像 { tripId, at, n（全部の枚数）, k（読み終えた枚数）, state: "wait"・"fail", err }（開いている間だけ覚える）
  // ui.costEdit: 直している記録の id（開いている間だけ）
  const costsOf = (t) => (t && Array.isArray(t.costs) ? t.costs : []);
  function costHtml(t, p) {
    const costs = costsOf(t);
    const job = ui.costJob || null;
    const mine = job && job.tripId === t.id ? job : null;
    const s = C.costSummary(costs, p);
    let h = '<div class="cmpBar costBar"><button type="button" class="cmpBtn" data-cost="cam">📷 レシートを撮る</button>' +
      '<button type="button" data-cost="file">🖼️ 画像から読む</button><button type="button" class="small" data-cost="hand">✍️ 手で追加</button>' +
      (s.count ? mdButtons("cost", "精算") : "") + '<p class="note cmpMsg" data-md-msg role="status"></p></div>';
    if (mine && mine.state === "wait") {
      h += '<p class="aiSay aiNow costWait" role="status">🤖 AI が画像を読んでいます… ' + mine.k + " / " + mine.n + ' 枚 <b data-cost-sec aria-hidden="true">' + esc(C.waitText(Date.now() - mine.at)) + "</b>" +
        "<small>1 枚 10〜30 秒ほど。ほかの札やタブを見ていても続きます（たびすけを閉じると止まります）。</small></p>";
    } else if (job && job.state === "wait") {
      h += '<p class="note">別の旅の画像を読んでいます。終わってから追加してください。</p>';
    } else if (mine && mine.state === "fail") {
      h += '<p class="aiSay aiFail" role="alert">⚠️ ' + esc(mine.err) + "<small>画像は「確かめ待ち」に残しました。手で入れるか、🔄 でもう一度読めます。</small></p>";
    }
    const drafts = costs.filter((c) => c.draft);
    if (drafts.length) {
      h += '<h3 class="costHead">📝 確かめ待ち <small>' + drafts.length + " 件（合計には入れていません）</small></h3>" +
        drafts.slice().sort((a, b) => a.at - b.at).map((c) => costFormHtml(c, mine && mine.state === "wait" && mine.reading === c.id)).join("");
    }
    if (!costs.length && !(mine && mine.state === "wait")) {
      h += '<div class="empty costEmpty"><p>💴 まだ費用の記録がありません。</p>' +
        "<p>ごはん・駐車場・スーパーのレシートや、宿の予約画面の写しを撮る・読み込むと、AI が日付・店・金額・品目を読み取ります。確かめて「✅ 残す」を押すと、日ごと・種類ごとの合計に入ります。</p>" +
        (settings.apiKey ? "" : '<p class="note">🔑 AI で読むには、先に ⚙️ 設定で API キーを入れてください（キーが無くても、画像を付けて手で入れられます）。</p>') + "</div>";
    }
    if (s.count) {
      // 合計と予定の値段との比べ
      h += '<div class="costTotal"><p class="ctMain">🧮 合計 <b>' + esc(C.sumYen(s.total)) + "</b><small>" + s.count + " 件" + (s.unknown ? "（金額の無い記録 " + s.unknown + " 件）" : "") + "</small></p>" +
        (s.planTotal !== null ? '<p class="ctPlan">🗓️ 予定の値段 ' + esc(C.sumYen(s.planTotal)) + ' → 実際 ' + esc(C.sumYen(s.total)) + ' <span class="' + (s.total > s.planTotal ? "over" : "under") + '">（' + esc(C.diffYen(s.total, s.planTotal)) + "）</span></p>" : "") + "</div>";
      // 種類ごと（横の棒。いちばん大きい種類を幅いっぱいに）
      const max = Math.max(1, ...s.cats.map((c) => Math.max(c.yen, c.plan || 0)));
      h += '<h3 class="costHead">📊 種類ごと</h3><ul class="costCats">' + s.cats.map((c) =>
        '<li><span class="ccName">' + c.icon + " " + esc(c.label) + "</span>" +
        '<span class="ccBar" aria-hidden="true"><span style="width:' + Math.round(100 * Math.max(0, c.yen) / max) + '%"></span>' + (c.plan !== null ? '<i style="left:' + Math.round(100 * c.plan / max) + '%" title="予定の値段"></i>' : "") + "</span>" +
        '<span class="ccYen"><b>' + esc(C.sumYen(c.yen)) + "</b><small>" + c.count + " 件" + (c.plan !== null ? "・予定 " + esc(C.sumYen(c.plan)) + " " + esc(C.diffYen(c.yen, c.plan)) : "") + "</small></span></li>").join("") + "</ul>" +
        (s.planTotal !== null ? '<p class="note">細い縦の線は、予定に書いてある値段の合計です（予定で追加したジャンルは「そのほか」に数えます）。</p>' : "");
      // 日ごと
      h += '<h3 class="costHead">🗓️ 日ごと</h3>' + s.days.map((d) => '<div class="costDay"><p class="cdHead"><b>' + esc(d.label) + "</b>" + (d.date ? " <small>" + esc(d.date) + "</small>" : "") +
        '<span class="cdSum">' + esc(C.sumYen(d.yen)) + "<small>" + d.count + " 件</small></span></p>" +
        '<ul class="costList">' + d.list.map((c) => (ui.costEdit === c.id ? "<li>" + costFormHtml(c, false) + "</li>" : costRowHtml(c))).join("") + "</ul></div>").join("");
    }
    h += '<p class="note">📷・🖼️ で選んだ画像は、送る前に確かめてから、1 枚ずつ AI（Anthropic）に送って読み取ります。送るのは画像だけで、予定・メモ・ほかの記録は送りません。カードの番号・電話番号・人の名前などは書き出さないよう AI に頼んでいます。画像と記録はこの端末にだけ置きます。</p>';
    return h;
  }
  function costRowHtml(c) {
    const k = C.costCat(c.cat);
    return '<li class="costRow"><span class="crTime">' + esc(c.time || "--:--") + "</span>" +
      '<span class="crBody"><b>' + k[2] + " " + esc(c.store || k[1]) + "</b>" + (c.note ? '<small class="crNote">' + esc(c.note) + "</small>" : "") +
      (c.items.length ? '<details class="crItems"><summary>品目 ' + c.items.length + "</summary><ul>" + c.items.map((x) => "<li>" + esc(x.name) + (x.yen !== null ? " <span>" + esc(C.sumYen(x.yen)) + "</span>" : "") + "</li>").join("") + "</ul></details>" : "") + "</span>" +
      '<span class="crYen">' + (c.total === null ? '<span class="cmpNone">金額なし</span>' : esc(C.sumYen(c.total))) + "</span>" +
      '<span class="crBtns">' + (c.photoId ? '<button type="button" class="small" data-cost="img" data-cost-id="' + esc(c.id) + '" aria-label="元の画像を見る">🧾</button>' : "") +
      '<button type="button" class="small" data-cost="edit" data-cost-id="' + esc(c.id) + '" aria-label="直す">✏️</button>' +
      '<button type="button" class="small" data-cost="del" data-cost-id="' + esc(c.id) + '" aria-label="消す">✖</button></span></li>';
  }
  // 直す欄（確かめ待ちの下書きと、残した記録を直すとき）。reading は AI が読んでいる間（押せなくする）
  function costFormHtml(c, reading) {
    const dis = reading ? " disabled" : "";
    const f = (name, label, input) => '<label class="cfRow"><span>' + label + "</span>" + input + "</label>";
    return '<div class="costForm' + (c.draft ? " draft" : "") + '" data-cost-form="' + esc(c.id) + '">' +
      (c.photoId ? '<button type="button" class="cfImg" data-cost="img" data-cost-id="' + esc(c.id) + '" aria-label="元の画像を大きく見る"><img data-cost-thumb="' + esc(c.photoId) + '" alt=""></button>' : "") +
      (reading ? '<p class="note">🤖 読んでいます…</p>' : c.draft && c.src === "ai" ? '<p class="note">🤖 AI が読んだ値です。画像と見比べて、違う所を直してください。</p>' : "") +
      f("date", "日付", '<input type="date" data-cf="date" value="' + esc(c.date) + '"' + dis + ">") +
      f("time", "時刻", '<input type="time" data-cf="time" value="' + esc(c.time) + '"' + dis + ">") +
      f("store", "店", '<input type="text" data-cf="store" maxlength="60" value="' + esc(c.store) + '" placeholder="店・施設の名前"' + dis + ">") +
      f("cat", "種類", '<select data-cf="cat"' + dis + ">" + C.COST_CATS.map(([id, label, icon]) => '<option value="' + id + '"' + (c.cat === id ? " selected" : "") + ">" + icon + " " + esc(label) + "</option>").join("") + "</select>") +
      f("total", "合計（円）", '<input type="text" inputmode="numeric" data-cf="total" value="' + esc(c.total === null ? "" : String(c.total)) + '" placeholder="1200"' + dis + ">") +
      f("items", "品目", '<textarea data-cf="items" rows="3" placeholder="1 行に「品の名前 金額」（例: ラーメン 900）"' + dis + ">" + esc(C.costItemsText(c.items)) + "</textarea>") +
      f("note", "ひとこと", '<input type="text" data-cf="note" maxlength="200" value="' + esc(c.note) + '" placeholder="払い方・泊数・駐車した時間など"' + dis + ">") +
      '<div class="row cfBtns"><button type="button" data-cost="save" data-cost-id="' + esc(c.id) + '"' + dis + ">✅ 残す</button>" +
      (c.draft && c.photoId ? '<button type="button" class="small" data-cost="reread" data-cost-id="' + esc(c.id) + '"' + dis + ">🔄 AI で読み直す</button>" : "") +
      (c.draft ? '<button type="button" class="small danger" data-cost="drop" data-cost-id="' + esc(c.id) + '"' + dis + ">🗑️ 捨てる</button>"
        : '<button type="button" class="small" data-cost="cancel">やめる</button>') + "</div></div>";
  }
  // 直す欄の中身を読む（残すとき）
  function costFormValues(id) {
    const box = document.querySelector('[data-cost-form="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
    if (!box) return null;
    const v = (k) => { const el = box.querySelector('[data-cf="' + k + '"]'); return el ? el.value : ""; };
    return { date: v("date"), time: v("time"), store: v("store"), cat: v("cat"), total: v("total"), items: C.parseCostItemsText(v("items")), note: v("note") };
  }
  // 中身を作り直しても、直す欄に書きかけの文を残す（読み終わった・ほかを残した などで作り直すため）
  function keepCostForms() {
    const keep = [];
    for (const el of document.querySelectorAll("[data-cost-form] [data-cf]")) {
      if (el.disabled) continue;
      keep.push([el.closest("[data-cost-form]").dataset.costForm, el.dataset.cf, el.value]);
    }
    return () => {
      for (const [id, k, val] of keep) {
        const box = document.querySelector('[data-cost-form="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
        const el = box && box.querySelector('[data-cf="' + k + '"]');
        if (el && !el.disabled) el.value = val;
      }
    };
  }
  // 小さな画像（確かめ待ちの欄）
  async function fillCostThumbs() {
    for (const img of document.querySelectorAll("img[data-cost-thumb]")) {
      if (!img.src) img.src = await photoUrl(img.dataset.costThumb);
    }
  }
  async function saveCosts(t) {
    const main = $("main"), top = main.scrollTop;
    try { await saveTrip(t); $("sendErr").textContent = ""; }
    catch (err) { $("sendErr").textContent = "精算をこの端末に残せませんでした（開いている間だけ覚えています）: " + ((err && err.message) || err); }
    if (ui.tab === "plan") { renderPlan(); main.scrollTop = top; }
  }
  // 画像の撮った日（EXIF）。読めなければ、撮ったもの・ファイルの日付
  async function costDateOf(f, camera) {
    if (camera) return C.localDate(Date.now());
    let ex = {};
    try { ex = C.readExif(await f.slice(0, 256 * 1024).arrayBuffer()); } catch (e) { /* 読めなければ下で */ }
    return C.localDate(ex.at || f.lastModified || Date.now());
  }
  // 画像を足す。each 画像は確かめ待ちの下書きにして残し、送ってよいと言われたら 1 枚ずつ AI で読む
  async function addCostImages(files, camera) {
    const t = trip();
    if (!t || !files.length) return;
    if (ui.costJob && ui.costJob.state === "wait") { $("sendErr").textContent = "画像を読んでいます。終わってから追加してください"; return; }
    if (costsOf(t).length + files.length > C.COST_MAX) { $("sendErr").textContent = "1 つの旅に残せる費用の記録は " + C.COST_MAX + " 件までです"; return; }
    const send = !!settings.apiKey && window.confirm("選んだ " + files.length + " 枚の画像を AI（Anthropic）に送って、日付・店・金額・品目を読み取ります。\n送るのは画像だけで、予定・メモ・ほかの記録は送りません。\nよいですか？（やめると、画像を付けた下書きにして手で入れられます）");
    t.costs = costsOf(t);
    const made = [];
    $("sendErr").textContent = "🧾 画像を残しています…";
    try {
      for (const f of files) {
        const ph = { id: C.newId(), blob: await resize(f, 1600, 0.82), at: Date.now() };
        await put("photos", ph);
        const c = C.normCost({ photoId: ph.id, date: await costDateOf(f, camera), draft: true, src: "hand" });
        t.costs.push(c);
        made.push(c);
      }
      $("sendErr").textContent = settings.apiKey ? "" : "🔑 API キーが無いので、画像を付けた下書きにしました。手で入れてください（⚙️ 設定でキーを入れると AI で読めます）";
    } catch (err) {
      $("sendErr").textContent = "画像を残せませんでした: " + ((err && err.message) || err);
    }
    await saveCosts(t);
    if (send && made.length) await readCosts(t, made);
  }
  // 下書きを 1 枚ずつ AI で読む。読めた値を下書きに入れる（日付が読めなければ撮った日のまま）
  async function readCosts(t, list) {
    const job = ui.costJob = { tripId: t.id, at: Date.now(), n: list.length, k: 0, state: "wait", err: "", reading: null };
    const tick = setInterval(() => { for (const el of document.querySelectorAll("[data-cost-sec]")) el.textContent = C.waitText(Date.now() - job.at); }, 1000);
    const fails = [];
    try {
      for (const c of list) {
        job.reading = c.id;
        if (ui.tab === "plan") renderPlan();
        try {
          const ph = await get("photos", c.photoId);
          if (!ph || !ph.blob) throw new Error("画像がこの端末にありません");
          // 字が読めるよう、長い辺 1568px（API が縮めずに読む大きさ）で送る
          const b64 = String(await blobToDataUrl(await resize(ph.blob, 1568, 0.85))).replace(/^data:[^,]*,/, "");
          const text = await callAi({ system: C.COST_SYSTEM, maxTokens: C.COST_MAX_TOKENS, cutHint: C.COST_CUT_HINT, messages: [{ role: "user", content: C.costContent(b64) }] });
          const r = C.parseCostReply(text);
          const now = costsOf(t).find((x) => x.id === c.id);
          if (now && now.draft) Object.assign(now, r, { date: r.date || now.date, src: "ai" });
        } catch (err) {
          fails.push((err && err.message) || String(err));
        }
        job.k++;
        await saveTrip(t).catch(() => {});
      }
    } finally {
      clearInterval(tick);
      job.reading = null;
      if (fails.length) { job.state = "fail"; job.err = (list.length > 1 ? fails.length + " 枚を読めませんでした: " : "読めませんでした: ") + fails[0]; }
      else if (ui.costJob === job) ui.costJob = null;
      if (ui.tab === "plan") renderPlan();
    }
  }
  async function removeCost(t, id) {
    const c = costsOf(t).find((x) => x.id === id);
    if (!c) return;
    t.costs = costsOf(t).filter((x) => x.id !== id);
    if (c.photoId) {
      await del("photos", c.photoId).catch(() => {});
      const u = urlCache.get(c.photoId);
      if (u) { URL.revokeObjectURL(u); urlCache.delete(c.photoId); }
    }
  }
  $("planBody").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-cost]");
    const t = trip();
    if (!b || !t) return;
    const act = b.dataset.cost, id = b.dataset.costId;
    if (act === "cam" || act === "file") {
      if (ui.costJob && ui.costJob.state === "wait") { $("sendErr").textContent = "画像を読んでいます。終わってから追加してください"; return; }
      $(act === "cam" ? "costCamInput" : "costFileInput").click();
      return;
    }
    if (act === "hand") {
      t.costs = costsOf(t);
      if (t.costs.length >= C.COST_MAX) { $("sendErr").textContent = "1 つの旅に残せる費用の記録は " + C.COST_MAX + " 件までです"; return; }
      t.costs.push(C.normCost({ date: C.localDate(Date.now()), time: C.localTime(Date.now()), draft: true, src: "hand" }));
      await saveCosts(t);
      return;
    }
    if (act === "cancel") { ui.costEdit = null; renderPlan(); return; }
    const c = costsOf(t).find((x) => x.id === id);
    if (!c) return;
    if (act === "img") {
      if (c.photoId) openImage(c.photoId, (c.store || C.costCat(c.cat)[1]) + (c.total !== null ? "　" + C.sumYen(c.total) : ""));
      return;
    }
    if (act === "edit") { ui.costEdit = c.id; renderPlan(); return; }
    if (act === "save") {
      const v = costFormValues(c.id);
      if (!v) return;
      Object.assign(c, C.normCost(Object.assign({}, c, v, { draft: false })));
      if (ui.costEdit === c.id) ui.costEdit = null;
      if (ui.costJob && ui.costJob.state === "fail" && !costsOf(t).some((x) => x.draft)) ui.costJob = null;
      await saveCosts(t);
      return;
    }
    if (act === "reread") {
      if (!settings.apiKey) { $("sendErr").textContent = "🔑 先に ⚙️ 設定で API キーを入れてください"; return; }
      if (ui.costJob && ui.costJob.state === "wait") return;
      if (!window.confirm("この画像を AI（Anthropic）に送って、もう一度読み取ります。送るのは画像だけです。よいですか？（いま欄に書いた値は、読んだ値に置き換わります）")) return;
      await readCosts(t, [c]);
      return;
    }
    if (act === "drop" || act === "del") {
      if (!window.confirm(act === "drop" ? "この下書きと画像を捨てますか？" : "「" + (c.store || C.costCat(c.cat)[1]) + "」の記録と画像を消しますか？")) return;
      await removeCost(t, c.id);
      if (ui.costEdit === c.id) ui.costEdit = null;
      await saveCosts(t);
    }
  });
  for (const [id, camera] of [["costCamInput", true], ["costFileInput", false]]) {
    $(id).addEventListener("change", async () => {
      const files = [...$(id).files];
      $(id).value = "";
      if (files.length) await addCostImages(files, camera);
    });
  }

  function renderPlan() {
    renderTripPick();
    const p = plan(), t = trip();
    // 予定を直して、選んでいた足したジャンルが無くなったらスケジュールへ
    if (p && !planChips(p).some((c) => c[0] === ui.planGenre)) ui.planGenre = "all";
    $("planChips").innerHTML = p ? chipsHtml(planChips(p), ui.planGenre, "data-g") : "";
    const last = t && t.chat.length ? t.chat[t.chat.length - 1] : null;
    // AI に頼んでいる間・頼めなかったときは、どの札でもいちばん上に知らせを出す（#93）。秒は読み上げない（1 秒ごとに変わるため）
    // 待っている間と、できた直後（予定を見ていたとき、少しの間）は、ゲーム工房と同じ形の大きなカードを出す（#95）
    const mine = pend && t && pend.tripId === t.id && (pend.state !== "done" || pend.showDone) ? pend : null;
    const say = mine && mine.state !== "fail"
      ? aiCardHtml(mine)
      : mine
        ? '<p class="aiSay aiFail" role="alert">⚠️ AI に頼めませんでした: ' + esc(mine.err) +
          "<small>" + (mine.fromPicks ? "選んだ案はそのまま残っています。もう一度「🔄 選んだ案で予定を作り直す」を押せます。" : mine.restored ? "送った文は下の欄に戻しました。もう一度送れます。" : "送った文は、下の「💬 AI とのやりとり」に残っています。") + "</small></p>"
        : last && last.role === "assistant" && last.text ? '<p class="aiSay">💬 ' + esc(last.text) + "</p>" + sourcesHtml(last.sources) : "";
    let h = "";
    if (!p) {
      h = '<div class="empty"><p>🧳 まだ予定がありません。</p><p>下の欄に、旅のメモを書いて送ってください。AI が予定を作ります。</p>' +
        '<p class="note">例: 「京都 2 泊 3 日、11/20 から。清水寺と伏見稲荷に行きたい。ホテルは京都駅の近く。電車で移動。朝昼晩のごはん候補と、近くの観光地の営業時間、名物も」</p>' +
        (settings.apiKey ? "" : '<p class="note">🔑 先に ⚙️ 設定で API キーを入れてください。</p>') + "</div>";
    } else if (ui.planGenre === "map") {
      h = p.days.map((d, i) => dayHead(p, i) + mapSvg(d.items, [], 340, 220) + '<ul class="items">' + d.items.filter((it) => it.lat !== null || it.place).map((it, k, arr) => itemHtml(it, arr[k - 1])).join("") + "</ul>").join("");
    } else if (ui.planGenre === "more") {
      h = "<h3>🍱 名物</h3>" + (p.specialties.length ? "<ul>" + p.specialties.map((s) => "<li><b>" + esc(s.name) + "</b> " + esc(s.note) + "</li>").join("") + "</ul>" : '<p class="note">（なし）</p>') +
        "<h3>📝 メモ</h3>" + (p.notes.length ? "<ul>" + p.notes.map((n) => "<li>" + esc(n) + "</li>").join("") + "</ul>" : '<p class="note">（なし）</p>');
    } else if (ui.planGenre === "pack") {
      h = packHtml(t, p);
    } else if (ui.planGenre === "cost") {
      h = costHtml(t, p);
    } else if (ui.planCmp) {
      h = cmpBar(true, ui.planGenre) + compareHtml(p, ui.planGenre) + pickBarHtml(p);
    } else {
      h = cmpBar(false, ui.planGenre);
      h += p.days.map((d, i) => {
        const items = d.items.map((it, k) => [it, d.items[k - 1]]).filter(([it]) => ui.planGenre === "all" || it.kind === ui.planGenre);
        return items.length ? dayHead(p, i) + '<ul class="items">' + items.map(([it, prev]) => itemHtml(it, prev, i)).join("") + "</ul>" : "";
      }).join("") || '<p class="note">このジャンルの予定はありません。</p>';
      h += pickBarHtml(p);
    }
    if (p && !C.hasDates(p)) h = '<p class="aiSay">🗓️ 旅の日付がまだ決まっていません。下の欄で AI に伝えてください（例: 「12/20 から」）。日付が入ると、その日に「今日」に出ます。</p>' + h;
    // 予定を Markdown で書き出す（#96）。どの札でも、予定の全部（日・項目・名物・メモ）を出す
    if (p) h += '<div class="mdOut"><div class="row"><button type="button" data-md="file">📤 Markdown で書き出す</button>' +
      '<button type="button" data-md="copy">📋 文をコピー</button></div>' +
      '<p class="note" id="mdMsg" role="status">' + "予定の全部を Markdown（.md）にします。ファイルはメールに添付でき、コピーした文はメールの本文に貼れます。やりとり・メモ・写真は入れません。" + "</p></div>";
    if (p) h += '<p class="note">左右にはらうと、スケジュール・スポット・宿などの札を切り替えられます。</p><p class="note">下の欄から AI に直してもらえます（例: 「2 日目の昼を海鮮に」「温泉をまとめたジャンルを足して」）。別の旅は、上の ＋ で新しい旅を作ってから頼むと、予定とやりとりが旅ごとに分かれます。</p>' +
      (ui.planGenre === "pack" ? "" : '<p class="note">🎒 「持ち物」の札で、予定に合わせた持ち物リストを AI に作ってもらえます（<button type="button" class="small" data-g-go="pack">🎒 持ち物を開く</button>）。</p>') +
      (ui.planGenre === "cost" ? "" : '<p class="note">💴 いちばん右の「精算」の札で、レシートや予約画面の写しから旅の費用をまとめられます（<button type="button" class="small" data-g-go="cost">💴 精算を開く</button>）。</p>');
    // 持ち物の欄・精算の直す欄に書きかけの文は、作り直しても残す（#115・#116。返事が届いた・チェックした などで中身を作り直すため）
    const packKeep = $("packNew") ? $("packNew").value : "";
    const costKeep = keepCostForms();
    $("planBody").innerHTML = say + h;
    if (packKeep && $("packNew")) $("packNew").value = packKeep;
    costKeep();
    if (ui.planGenre === "cost") fillCostThumbs();
    $("chatBox").hidden = !t || (!t.chat.length && !mine);
    // 送った文は、返事が来る前からやりとりの最後に出す。待っている間は「考え中」、頼めなかったときはそのわけを続ける（#93）
    const now = !mine || mine.state === "done" ? "" : '<p class="bubble me">' + esc(mine.text) + "</p>" + (mine.state === "wait"
      ? '<p class="bubble ai wait">🤖 考え中… <span data-ai-sec aria-hidden="true">' + esc(C.waitText(Date.now() - mine.at)) + "</span>" + (mine.more ? "（続き " + mine.more + "/" + C.MAX_CONTINUE + "）" : "") + "</p>"
      : '<p class="bubble ai fail">⚠️ 頼めませんでした: ' + esc(mine.err) + "</p>");
    $("chatLog").innerHTML = chatHtml(t ? t.chat : []) + now;
  }
  // やりとりを予定ごとにまとめる（#95）。いちばん新しい塊（今の予定）はそのまま出し、前の予定の塊は閉じた欄にする
  function chatHtml(chat) {
    const bubbles = (items) => items.map((c) => '<p class="bubble ' + (c.role === "user" ? "me" : "ai") + '">' + esc(c.text) + "</p>" + (c.role === "user" ? "" : sourcesHtml(c.sources))).join("");
    const gs = C.chatGroups(chat);
    if (!gs.length) return "";
    const cur = gs[gs.length - 1];
    const old = gs.slice(0, -1).reverse().map((g) =>
      '<details class="chatOld"><summary>🗂️ ' + (g.title ? "前の予定「" + esc(C.clip(g.title, 24)) + "」" : "前のやりとり") + "（" + g.items.length + " 件）</summary>" + bubbles(g.items) + "</details>").join("");
    const head = gs.length > 1 || cur.title ? '<p class="chatHead">🗓️ ' + (cur.title ? "「" + esc(C.clip(cur.title, 24)) + "」のやりとり" : "これまでのやりとり") + "</p>" : "";
    return old + head + bubbles(cur.items);
  }
  // AI に頼んでいる間のカード（#95。ゲーム工房の作っている間のカードを元にした 2026-12-05）。
  // 何を頼んだか・段（送った → 調べて作っている → できた）・秒・目安の棒。秒と棒は pendTick が 1 秒ごとに動かす
  function aiCardHtml(m) {
    const done = m.state === "done", ms = Date.now() - m.at;
    const verb = m.isNew ? "作って" : "直して";
    const extra = [m.more ? "➕ 返事が長いので続きを受け取っています " + m.more + "/" + C.MAX_CONTINUE : "",
      m.pauses ? "🔎 調べものが長いので続けています " + m.pauses + "/2" : "",
      m.resent ? "🔁 通信が切れたので送り直しました " + m.resent + "/" + C.MAX_RESEND : ""].filter(Boolean);
    return '<div class="aiCard' + (done ? " done" : "") + '" role="status">' +
      '<div class="acScene" aria-hidden="true"><span class="acBot">' + (done ? "🎉" : "🤖") + '</span><span class="acPen">' + (m.search ? "🔎" : "✏️") + "</span>" +
      '<span class="acSpark s1">✨</span><span class="acSpark s2">🗺️</span><span class="acSpark s3">✨</span></div>' +
      '<p class="acWhat">「' + esc(C.clip(m.text, 60)) + "」</p>" +
      '<p class="acTitle">' + (done ? "予定ができました" : "AI が予定を" + verb + "います") + "</p>" +
      '<ol class="acSteps" aria-label="進み具合"><li class="ok">📨 送った</li><li class="' + (done ? "ok" : "on") + '">' + (m.search ? "🔎 調べて" + verb + "いる" : "🗓️ " + verb + "いる") + '</li><li class="' + (done ? "ok" : "") + '">✅ できた</li></ol>' +
      // 返事の一言（書きながら受け取った分。#100）と、いま何をしているか。pendLive が書き換える
      (done ? "" : '<p class="acSay" data-ai-say aria-hidden="true"' + (m.say ? "" : " hidden") + ">" + (m.say ? "💬 " + esc(m.say) : "") + "</p>" +
        '<p class="acLive" data-ai-live aria-hidden="true"' + (liveText(m) ? "" : " hidden") + ">" + esc(liveText(m)) + "</p>") +
      '<div class="acBar" title="かかった時間と書いた項目の数からの目安"><span data-ai-bar style="width:' + (done ? 100 : barPct(m)) + '%"></span></div>' +
      '<p class="acTime"><b data-ai-sec aria-hidden="true">' + esc(C.waitText(ms)) + '</b> <span class="acHint">' + (done ? "" : m.search ? "目安 1〜3 分" : "目安 30 秒〜2 分") + "</span></p>" +
      (extra.length ? '<p class="acExtra">' + extra.map(esc).join("<br>") + "</p>" : "") +
      (done ? "" : '<p class="note acNote">止まってはいません。ほかのタブや札を見ていても続きます。ほかのアプリへ切り替えて通信が切れたら、戻ったときに送り直します（たびすけを閉じると止まります）。</p>') +
      "</div>";
  }
  // 「AI とのやりとり」を開いて、最後（いま送った文）が見える所へ動かす（#93）。PC の幅では右の列の中だけを動かす
  function showChatEnd() {
    const box = $("chatBox");
    if (ui.tab !== "plan" || box.hidden) return;
    box.open = true;
    if (wideMq && wideMq.matches) box.scrollTop = box.scrollHeight;
    else { const m = document.getElementById("main"); m.scrollTop = m.scrollHeight; }
  }
  // PC の幅（style.css の 900px 以上と同じ）では、予定の右の列に「AI とのやりとり」を開いて出す（#84）。
  // 幅が変わって PC の幅になったときだけ開く（人が閉じたら、そのまま）。スマホの幅では前と同じく閉じたまま。
  const wideMq = window.matchMedia ? window.matchMedia("(min-width: 900px)") : null;
  const openChatIfWide = () => { if (wideMq && wideMq.matches) $("chatBox").open = true; };
  if (wideMq && wideMq.addEventListener) wideMq.addEventListener("change", openChatIfWide);
  openChatIfWide();
  // AI がウェブで調べたときの出典（#68）。押すと別のタブで開く（このページからは通信しない）
  function sourcesHtml(list) {
    const ok = (Array.isArray(list) ? list : []).map((s) => ({ url: C.safeUrl(s && s.url), title: s && s.title })).filter((s) => s.url);
    if (!ok.length) return "";
    return '<details class="sources"><summary>🔎 調べたページ（' + ok.length + "）</summary><ul>" +
      ok.map((s) => '<li><a href="' + esc(s.url) + '" target="_blank" rel="noopener noreferrer">' + esc(s.title || s.url) + "</a></li>").join("") + "</ul></details>";
  }
  $("planChips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-g]");
    if (!b) return;
    ui.planGenre = b.dataset.g;
    renderPlan();
  });
  // 予定も左右にはらって札（スケジュール・スポット・宿…）を切り替える（#92。「今日」の左右と同じ向き: 左へはらう＝次）。
  // 予定は縦に動かして読むので、横にはっきりはらったときだけ数える（C.swipeStep）。縦の動きはブラウザに任せる（style.css の touch-action: pan-y）。
  // マウスは数えない（PC で字を選ぶ動きと重なるため）。PC は札を押すか、札の上で ← → のキー。
  function movePlan(step) {
    const p = plan();
    if (!p || !step) return;
    ui.planGenre = C.stepId(planChips(p).map((c) => c[0]), ui.planGenre, step);
    renderPlan();
    const main = document.getElementById("main");
    main.scrollTop = 0;
    main.scrollLeft = 0;
    // 選んだ札は、札の並びの中だけを動かして真ん中へ寄せる（#97）。前は scrollIntoView を使い、端の札（名物・メモ）を真ん中へ寄せようとして
    // 中身の枠（main）ごと横へ動かし、画面が右へずれて半分消えていた
    const chips = $("planChips"), on = chips.querySelector(".chip.on");
    if (on) chips.scrollLeft = Math.max(0, on.offsetLeft - chips.offsetLeft - (chips.clientWidth - on.offsetWidth) / 2);
    const body = $("planBody");
    if (body.animate) body.animate([{ opacity: 0.2, transform: "translateX(" + step * 24 + "px)" }, { opacity: 1, transform: "none" }], { duration: 180, easing: "ease-out" });
    return on;
  }
  // 指の動きは touch のイベントで数える（#97）。前は pointer のイベントで、少しでも縦に動き出すとブラウザが縦の動きと決めて pointercancel を出し、
  // はらいが数えられないことがあった。touchend は縦に動いたあとも届くので、終わりの位置で横か縦かを C.swipeStep が決める。
  // 受けるのは中身の枠（main）全体（予定のタブの間だけ）。前は予定の中身（#planBody）だけで、やりとりの欄や下の空いた所から始めると効かなかった。
  // 札の並び（横に動く）から始めた指は数えない。2 本以上の指も数えない
  let psw = null;
  $("main").addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    // 精算の直す欄（#116）の中で始めた指も数えない（字を選ぶ・欄を動かす動きと重なるため）
    psw = ui.tab === "plan" && e.touches.length === 1 && !e.target.closest(".chips, #aiFloat, .cmpWrap, .costForm") ? { x: t.clientX, y: t.clientY } : null;
  }, { passive: true });
  $("main").addEventListener("touchend", (e) => {
    const t = e.changedTouches[0];
    if (!psw || !t || e.touches.length) { if (!e.touches.length) psw = null; return; }
    const step = C.swipeStep(t.clientX - psw.x, t.clientY - psw.y);
    psw = null;
    if (ui.tab === "plan") movePlan(step);
  }, { passive: true });
  $("main").addEventListener("touchcancel", () => { psw = null; }, { passive: true });

  // 予定を Markdown で書き出す（#96）。共有できる端末（iPhone など）は共有の画面を出し、メールなどに添付できる。できなければダウンロード。
  // 「コピー」はメールの本文に貼る用。送り先へは、この端末の共有・メールのアプリを通して利用者が送る（このページからは送らない）
  // 比較の表の「⚖️ 比べる」「📋 リストに戻る」と並べ方（#98）。表のまま札を切り替えても表で出す
  // 候補を選ぶ・やめる・選んだ案で作り直す（#102）。作り直しは、下の欄から送るのと同じ道（askPlan）で頼む
  $("planBody").addEventListener("click", (e) => {
    const b = e.target.closest("[data-pick], [data-pick-go], [data-pick-clear]");
    const p = plan();
    if (!b || !p) return;
    if (b.hasAttribute("data-pick-clear")) { ui.picks = {}; renderPlan(); return; }
    if (b.hasAttribute("data-pick-go")) {
      const extra = $("msg").value.trim();
      const text = C.pickMessage(p, picks(), extra);
      if (!text) return;
      // 下の欄の文は、作り直せたときだけ消す（頼めなかったら欄に残っている）
      askPlan(text, { fromPicks: true, extra });
      return;
    }
    const k = +b.dataset.opt;
    if (!Number.isInteger(k)) return;
    ui.picks = C.togglePick(picks(), b.dataset.pick, k);
    // 押した所が動かないよう、作り直す前の位置を覚えて戻す
    const main = document.getElementById("main"), top = main.scrollTop;
    renderPlan();
    main.scrollTop = top;
  });
  $("planBody").addEventListener("click", (e) => {
    const b = e.target.closest("[data-cmp], [data-cmp-sort]");
    if (!b) return;
    if (b.dataset.cmp) ui.planCmp = b.dataset.cmp === "on";
    else ui.cmpSort = C.CMP_SORTS.some((x) => x[0] === b.dataset.cmpSort) ? b.dataset.cmpSort : "time";
    renderPlan();
  });
  // 書き出す中身（#98）: plan（予定の下。予定の全部）・genre（札の上。そのジャンルの一覧）・cmp（比較の表。今の並べ方で。スケジュールの札ではプラン全体の比較）
  function mdOf(scope, p) {
    const o = { today: C.localDate(Date.now()) };
    if (scope === "genre") return { text: C.genreMarkdown(p, ui.planGenre, o), suffix: C.kindLabel(ui.planGenre, p).replace(/^\S+ /, "") };
    if (scope === "cmp") return { text: C.compareMarkdown(p, ui.planGenre, ui.cmpSort, o), suffix: ui.planGenre === "all" ? "全体の比較" : C.kindLabel(ui.planGenre, p).replace(/^\S+ /, "") + "_比較" };
    // 持ち物リスト（#115）。チェックは - [x]
    if (scope === "pack") { const t = trip(); return { text: C.packMarkdown(p.title || (t && t.title), t && t.pack ? t.pack.items : [], o), suffix: "持ち物" }; }
    // 精算（#116）。確かめ待ちは入れない
    if (scope === "cost") { const t = trip(); return { text: C.costMarkdown(p.title || (t && t.title), costsOf(t), p, o), suffix: "精算" }; }
    return { text: C.planMarkdown(p, { today: C.localDate(Date.now()) }), suffix: "予定" };
  }
  $("planBody").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-md]");
    const t = trip(), p = plan();
    if (!b || !t || !p) return;
    // 知らせは押したボタンの帯の中（札の上の帯・予定の下）に出す
    const box = b.closest(".cmpBar, .mdOut");
    const msg = (box && box.querySelector("[data-md-msg], #mdMsg")) || $("mdMsg");
    const say = (s) => { if (msg) msg.textContent = s; };
    const out = mdOf(b.dataset.mdScope || "plan", p);
    const text = out.text;
    if (b.dataset.md === "copy") {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
        else {
          const ta = document.createElement("textarea");
          ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
          document.body.appendChild(ta); ta.select();
          const ok = document.execCommand("copy");
          ta.remove();
          if (!ok) throw new Error("この端末ではコピーできませんでした");
        }
        say("📋 コピーしました。メールの本文などに貼れます");
      } catch (err) { say("コピーできませんでした: " + ((err && err.message) || err)); }
      return;
    }
    const name = C.planFileName(p.title || t.title, out.suffix);
    try {
      // .md を共有の画面で受けない端末もあるので、だめなら同じ名前の text/plain で試す
      for (const type of ["text/markdown", "text/plain"]) {
        const file = new File([text], name, { type });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          try { await navigator.share({ files: [file], title: p.title }); say("📤 共有の画面を出しました"); return; }
          catch (err) { if (err && err.name === "AbortError") { say("やめました"); return; } break; }
        }
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
      say("📥 " + name + " を保存しました。メールに添付して送れます");
    } catch (err) { say("書き出せませんでした: " + ((err && err.message) || err)); }
  });
  // 持ち物リスト（#115）: 作る・足す・外す・チェックを外す・消す、チェック（詰めた）
  $("planBody").addEventListener("click", async (e) => {
    const go = e.target.closest("[data-g-go]");
    if (go) {
      // 予定の下の「🎒 持ち物を開く」。札を押したのと同じにして、札の並びの中で見える所へ寄せる
      ui.planGenre = go.dataset.gGo;
      renderPlan();
      $("main").scrollTop = 0;
      const chips = $("planChips"), on = chips.querySelector(".chip.on");
      if (on) chips.scrollLeft = Math.max(0, on.offsetLeft - chips.offsetLeft - (chips.clientWidth - on.offsetWidth) / 2);
      return;
    }
    const b = e.target.closest("[data-pack]");
    const t = trip();
    if (!b || !t) return;
    const act = b.dataset.pack;
    if (act === "make") { makePack(); return; }
    const pk = t.pack && Array.isArray(t.pack.items) ? t.pack : (t.pack = { items: [] });
    if (act === "add") {
      const inp = $("packNew");
      const it = C.packAddItem(pk.items, inp ? inp.value : "");
      if (!it) {
        if (inp && inp.value.trim()) $("sendErr").textContent = "「" + inp.value.trim() + "」はもうリストにあります";
        if (inp) inp.focus();
        return;
      }
      pk.items = pk.items.concat([it]);
      if (inp) inp.value = "";
      await savePack(t);
      if ($("packNew")) $("packNew").focus();
      return;
    }
    if (act === "del") pk.items = pk.items.filter((x) => x.id !== b.dataset.packDel);
    else if (act === "uncheck") pk.items = pk.items.map((x) => Object.assign({}, x, { done: false }));
    else if (act === "clear") {
      if (!window.confirm("持ち物リストを消しますか？（自分で足した物とチェックも消えます）")) return;
      t.pack = null;
    } else return;
    await savePack(t);
  });
  $("planBody").addEventListener("change", (e) => {
    const c = e.target.closest("[data-pack-id]");
    const t = trip();
    if (!c || !t || !t.pack || !Array.isArray(t.pack.items)) return;
    const x = t.pack.items.find((i) => i.id === c.dataset.packId);
    if (!x) return;
    x.done = c.checked;
    savePack(t).then(() => { const again = document.querySelector('[data-pack-id="' + (window.CSS && CSS.escape ? CSS.escape(x.id) : x.id) + '"]'); if (again) again.focus({ preventScroll: true }); });
  });
  // 持ち物の欄で Enter を押したら「＋ 足す」（変換を決める Enter は数えない）
  $("planBody").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || !e.target || e.target.id !== "packNew") return;
    e.preventDefault();
    const b = document.querySelector('[data-pack="add"]');
    if (b) b.click();
  });
  $("planChips").addEventListener("keydown", (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const on = movePlan(step);
    if (on) on.focus();
  });

  // 地図の図（点と線だけ）。plan は予定の場所、act は実際の位置（記録・着いた）
  // track は自動で記録した足あと（#79。細い線と小さい点）
  function mapSvg(items, act, w, h, track) {
    track = track || [];
    const pts = C.project([...items.map((it, i) => ({ lat: it.lat, lng: it.lng, n: i + 1, kind: "plan" })), ...act.map((a) => ({ ...a, kind: "act" })), ...track.map((a) => ({ ...a, kind: "track" }))], w, h, 22);
    if (!pts.length) return '<p class="note">位置の分かる場所がありません（予定の場所は 📍 地図 で開けます）。</p>';
    const pl = pts.filter((p) => p.kind === "plan"), ac = pts.filter((p) => p.kind === "act"), tr = pts.filter((p) => p.kind === "track");
    const line = (arr, cls) => (arr.length > 1 ? '<polyline class="' + cls + '" points="' + arr.map((p) => p.x.toFixed(1) + "," + p.y.toFixed(1)).join(" ") + '"/>' : "");
    return '<svg class="mapSvg" viewBox="0 0 ' + w + " " + h + '" role="img" aria-label="予定の場所と実際の位置の図">' +
      line(pl, "planLine") + line(tr, "trackLine") +
      tr.map((p) => '<circle class="trackPt" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="2.5"><title>足あと ' + esc(C.localTime(p.at || 0)) + "</title></circle>").join("") +
      line(ac, "actLine") +
      pl.map((p) => '<g><circle class="planPt" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="10"/><text x="' + p.x.toFixed(1) + '" y="' + (p.y + 4).toFixed(1) + '" text-anchor="middle">' + p.n + "</text></g>").join("") +
      ac.map((p) => '<circle class="actPt" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="6"><title>実際 ' + esc(C.localTime(p.at || 0)) + "</title></circle>").join("") +
      "</svg>" + '<p class="legend"><span class="lgPlan">●</span> 予定の場所（番号は時間の順） ' + (act.length ? '<span class="lgAct">●</span> 実際の位置 ' : "") + (track.length ? '<span class="lgTrack">●</span> 足あと（自動の記録）' : "") + "</p>";
  }

  // 予定の欄から AI に送る
  let busy = false;
  // いま AI に頼んでいる文（#93）。{ tripId, text, at, state: "wait"・"done"・"fail", err, seen, restored }。
  // 開いている間だけ覚える（保存しない）。done は、予定のタブで見たら消す。fail は、次に送るまでやりとりに残す。
  let pend = null, pendTimer = null;
  // 送るボタン: 予定では、待っている間は押せない「考え中…」。今日のメモは AI を使わないので、待っている間も残せる
  function syncSend() {
    const wait = !!pend && pend.state === "wait" && ui.tab !== "today";
    $("sendBtn").disabled = wait;
    $("sendBtn").textContent = ui.tab === "today" ? "残す" : wait ? "考え中…" : "送る";
  }
  // 下の「予定」のタブに、AI の様子を出す（どのタブを見ていても、動いているか・返事が来たか・失敗したかが分かる）
  function syncAiTab() {
    const b = document.querySelector('.tabs button[data-tab="plan"]');
    if (!b) return;
    const st = !pend ? "" : pend.state === "wait" ? "wait" : pend.seen ? "" : pend.state;
    b.querySelector(".tabIcon").textContent = { wait: "🤖", done: "✅", fail: "⚠️" }[st] || "🗓️";
    b.querySelector(".tabName").textContent = st === "wait" ? "考え中 " + C.waitText(Date.now() - pend.at) : { done: "返事あり", fail: "失敗" }[st] || "予定";
    b.setAttribute("aria-label", "予定" + ({ wait: "（AI が考えています）", done: "（AI の返事が届きました）", fail: "（AI に頼めませんでした）" }[st] || ""));
    b.classList.toggle("aiWait", st === "wait");
    syncFloat(st);
  }
  // 予定のほかのタブ（今日・旅の記録・設定）のいちばん上に、AI の様子の細い帯を出す（#95）。押すと予定へ移る
  function syncFloat(st) {
    const f = $("aiFloat");
    if (!f) return;
    f.hidden = !st || ui.tab === "plan";
    // 中身は様子が変わったときだけ作り直す（毎秒作り直すと棒の動きが途切れる。秒と棒は pendTick が動かす）
    if (f.hidden || f.dataset.st === st) { if (f.hidden) f.dataset.st = ""; return; }
    f.dataset.st = st;
    f.className = "aiFloat " + st;
    f.innerHTML = st === "wait"
      ? '<span class="afIcon" aria-hidden="true">🤖</span><span class="afText">AI が予定を' + (pend.isNew ? "作って" : "直して") + 'います <b data-ai-sec aria-hidden="true">' + esc(C.waitText(Date.now() - pend.at)) + "</b></span>" +
        '<span class="afGo">見る ▸</span><span class="afBar" aria-hidden="true"><span data-ai-bar style="width:' + barPct(pend) + '%"></span></span>'
      : st === "done" ? '<span class="afIcon" aria-hidden="true">✅</span><span class="afText">予定ができました</span><span class="afGo">見る ▸</span>'
        : '<span class="afIcon" aria-hidden="true">⚠️</span><span class="afText">AI に頼めませんでした</span><span class="afGo">見る ▸</span>';
  }
  // 目安の棒（%）。かかった秒からの目安と、予定を直すときは書いた項目の数 ÷ 前の予定の項目の数（#100）の大きいほう
  function barPct(m) {
    const t = C.waitPct(Date.now() - m.at, m.search ? 70 : 40);
    // 変わった日だけを書いているとき（#103）は全体の長さが分からないので、秒からの目安だけ
    return m.writing && m.prevItems && !m.patch ? Math.max(t, Math.min(95, Math.round(20 + 75 * m.items / m.prevItems))) : t;
  }
  // 書きながら受け取った分（#100）。返事の一言と、いま何をしているか（調べている語・書いた日と項目の数）
  function liveText(m) {
    if (m.writing && m.patch) return "✍️ 変わった日だけを書いています: " + (m.dayNo ? m.dayNo + " 日目" : "はじめ") + "・項目 " + m.items;
    if (m.writing) return "✍️ 予定を書いています: " + (m.days ? m.days + " 日目" : "はじめ") + "・項目 " + m.items + (m.prevItems ? "（前の予定は " + m.prevItems + "）" : "");
    if (m.searches && m.searches.length) return "🔎 調べています（" + m.searches.length + " 回目）: " + C.clip(m.searches[m.searches.length - 1], 40);
    return "";
  }
  // カードの一言・様子・棒だけを書き換える（書きながら受け取るたびに予定の全部を作り直さない。0.3 秒に 1 回まで）
  let liveAt = 0, liveTimer = null;
  function pendLive() {
    if (liveTimer) return;
    const wait = Math.max(0, 300 - (Date.now() - liveAt));
    liveTimer = setTimeout(() => {
      liveTimer = null;
      liveAt = Date.now();
      if (!pend || pend.state !== "wait") return;
      for (const el of document.querySelectorAll("[data-ai-say]")) { el.textContent = pend.say ? "💬 " + pend.say : ""; el.hidden = !pend.say; }
      const l = liveText(pend);
      for (const el of document.querySelectorAll("[data-ai-live]")) { el.textContent = l; el.hidden = !l; }
      for (const el of document.querySelectorAll("[data-ai-bar]")) el.style.width = barPct(pend) + "%";
    }, wait);
  }
  function pendTick() {
    if (!pend || pend.state !== "wait") return;
    const ms = Date.now() - pend.at, s = C.waitText(ms), w = barPct(pend) + "%";
    for (const el of document.querySelectorAll("[data-ai-sec]")) el.textContent = s;
    for (const el of document.querySelectorAll("[data-ai-bar]")) el.style.width = w;
    syncAiTab();
  }
  // 頼めなかった文を下の欄に戻す（予定を開いていて、欄が空のときだけ。「今日」のメモの欄には入れない）
  function restorePend() {
    if (!pend || pend.state !== "fail" || pend.restored || pend.tripId !== tripId || ui.tab !== "plan" || $("msg").value.trim()) return;
    $("msg").value = pend.text;
    $("msg").dispatchEvent(new Event("input"));
    pend.restored = true;
  }
  async function ensureTrip() {
    let t = trip();
    if (!t) {
      t = { id: C.newId(), title: "新しい旅", createdAt: Date.now(), updatedAt: Date.now(), plan: null, chat: [], actual: {} };
      trips.push(t);
      tripId = t.id;
      await saveTrip(t);
      await put("kv", tripId, "current");
    }
    return t;
  }
  async function sendPlan(t, text, job) {
    const search = C.searchOn(settings);
    const reply = await callAi({
      system: C.planSystem(search), maxTokens: C.PLAN_MAX_TOKENS, tools: search ? [C.WEB_SEARCH_TOOL] : [], withSources: true,
      cutHint: C.PLAN_CUT_HINT,
      // 返事が切れて続きを頼んでいる間は、待ちの知らせに「続き n/3」を添える（#94）
      onContinue: (n) => { if (job && pend === job && job.state === "wait") { job.more = n; renderPlan(); } },
      // 調べものの続き・通信が切れて送り直したことも、待ちのカードに出す（#95）
      onPause: (n) => { if (job && pend === job && job.state === "wait") { job.pauses = n; renderPlan(); } },
      onResend: (n) => { if (job && pend === job && job.state === "wait") { job.resent = n; renderPlan(); } },
      // 書きながら受け取った分から、返事の一言・調べている語・書いた日と項目の数を待ちのカードに出す（#100）
      onStream: (s) => {
        if (!job || pend !== job || job.state !== "wait") return;
        const g = C.planProgress(s.text);
        Object.assign(job, { say: g.say, writing: g.writing, days: g.days, items: g.items, patch: g.patch, dayNo: g.dayNo, searches: s.searches });
        pendLive();
      },
      messages: [{ role: "user", content: C.planUserMessage(t.plan, t.chat, text, C.localDate(Date.now())) }]
    });
    // 変わった日だけの返事（#103）は今の予定に重ねる
    const r = C.parsePlanReply(reply.text, t.plan);
    t.plan = r.plan;
    t.title = r.plan.title;
    const fallback = r.patch ? (r.changed.length ? r.changed.map((i) => (i + 1) + " 日目").join("・") + "を直しました。" : "予定は変えていません。") : "予定を直しました。";
    const ai = { role: "assistant", text: r.reply || fallback, at: Date.now() };
    if (reply.sources.length) ai.sources = reply.sources;
    // どの予定のやりとりかを残す（予定の名前。やりとりを予定ごとにまとめるのに使う。#95）
    ai.plan = r.plan.title;
    t.chat.push({ role: "user", text, at: Date.now(), plan: r.plan.title }, ai);
    t.chat = t.chat.slice(-40);
    await saveTrip(t);
  }

  // ---- 今日 ----
  // 日付の無い予定で、まだ「日付なしのまま見る」を押していない（#70）
  const undatedHold = () => !!plan() && !C.hasDates(plan()) && ui.undatedOk !== tripId;
  function pickToday() {
    const p = plan();
    if (!p) return;
    const now = C.localDate(Date.now());   // 開いたまま日付が変わったら、その日を選び直す（前は前の日のままで、「着いた」やメモが前の日に付いた。#201）
    if (ui.dayTrip !== tripId || ui.dayAt !== now) { ui.dayTrip = tripId; ui.dayAt = now; ui.day = C.pickDay(p, now); ui.genre = 0; resetIdx(); }
    if (ui.day >= p.days.length) ui.day = 0;
  }
  // めくるジャンルは予定ごと（予定で追加したジャンルが入る。#69）。予定を直して数が減ったら「いま」へ
  // いちばん後ろに「ブログ」のカードを足す（#77）。「いま」から右へはらうと 1 回で着く。
  // id を # で始めて、予定で足すジャンルの id（英小文字で始まる）と重ならないようにする
  const BLOG_GENRE = ["#blog", "ブログ", "✍️"];
  const genreList = () => [...C.planGenres(plan()), BLOG_GENRE];
  function genreRow() {
    const gs = genreList();
    if (ui.genre >= gs.length) ui.genre = 0;
    return gs[ui.genre];
  }
  const genre = () => genreRow()[0];
  const genreHead = () => esc(genreRow()[2]) + " " + esc(genreRow()[1]);
  function dayItems() {
    const p = plan();
    if (!p || !p.days[ui.day]) return [];
    const g = genre();
    return p.days[ui.day].items.filter((it) => g === "all" || it.kind === g);
  }
  function resetIdx() {
    const p = plan();
    const items = dayItems();
    const isToday = p && C.dayDate(p, ui.day) === C.localDate(Date.now());
    const d = new Date();
    ui.idx = isToday ? C.nowIndex(items, d.getHours() * 60 + d.getMinutes()) : 0;
  }
  // 今の画面の鍵（メモと写真を紐づける）。項目のカードなら項目の鍵、マップ・比べるならその名前
  function screenKey() {
    const g = genre();
    if (g === "map" || g === "compare") return "#" + g;
    if (g === "#blog") return g;
    const it = dayItems()[ui.idx];
    return it ? C.itemKey(it) : "#" + g;
  }
  const dayRecords = (day) => records.filter((r) => r.tripId === tripId && r.day === day).sort((a, b) => a.at - b.at);

  function renderToday() {
    renderTripPick();
    const p = plan();
    if (!p) {
      $("dayChips").innerHTML = "";
      $("genreBar").innerHTML = "";
      $("card").innerHTML = '<div class="empty"><p>🗓️ まだ予定がありません。</p><p>「予定」で AI に作ってもらうと、ここに今の時間の予定が出ます。</p></div>';
      return;
    }
    // 日付の無い予定は、今日の予定として出さない（#70）。「このまま見る」で、日付なしのまま 1 日目から見られる
    if (undatedHold()) {
      $("dayChips").innerHTML = "";
      $("genreBar").innerHTML = "";
      $("card").innerHTML = '<div class="empty"><p>🗓️ この旅は日付がまだ決まっていません。</p><p>「予定」の欄で AI に旅の日付を伝えると（例: 「12/20 から」）、その日にここに今の時間の予定が出ます。</p>' +
        '<p><button type="button" data-act="undatedOk">日付なしのまま見る</button></p></div>';
      return;
    }
    $("dayChips").innerHTML = p.days.map((d, i) => {
      const date = C.dayDate(p, i);
      return '<button type="button" class="chip' + (i === ui.day ? " on" : "") + '" data-day="' + i + '">' + esc(d.label) + (date ? "<small>" + esc(date.slice(5).replace("-", "/")) + "</small>" : "") + "</button>";
    }).join("");
    genreRow();
    // ジャンルの印は押してもそこへ移れる（#77。はらわなくても「✍️ ブログ」へ 1 回で行ける）
    $("genreBar").innerHTML = genreList().map((g, i) => '<button type="button" data-genre="' + i + '" class="' + (i === ui.genre ? "on" : "") + '" aria-label="' + esc(g[1]) + '"' + (i === ui.genre ? ' aria-current="true"' : "") + ">" + esc(g[2]) + (i === ui.genre ? " " + esc(g[1]) : "") + "</button>").join("");
    renderCard();
  }
  $("genreBar").addEventListener("click", (e) => {
    const b = e.target.closest("[data-genre]");
    if (!b || !plan() || undatedHold()) return;
    ui.genre = +b.dataset.genre;
    resetIdx();
    renderToday();
  });
  $("dayChips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-day]");
    if (!b) return;
    ui.day = +b.dataset.day;
    resetIdx();
    renderToday();
  });

  async function renderCard() {
    if (undatedHold()) { renderToday(); return; }
    const p = plan(), t = trip(), g = genre();
    const date = C.dayDate(p, ui.day);
    const recs = dayRecords(ui.day);
    const key = screenKey();
    let h = "";
    if (g === "map") {
      const items = p.days[ui.day].items;
      const act = [
        ...items.map((it) => C.arrivedOf(t.actual, it, ui.day, date)).filter((a) => a && a.lat !== null && a.lat !== undefined),
        ...recs.filter((r) => r.lat !== null && r.lat !== undefined)
      ].sort((a, b) => a.at - b.at);
      h = '<div class="cardHead">🗺️ マップ <small>予定と実際の位置</small></div>' + mapSvg(items, act, 340, 260, C.trackOfDay(tracks[t.id], date)) + routeLink(items);
    } else if (g === "compare") {
      const rows = C.compare(p.days[ui.day].items, t.actual, date, ui.day);
      h = '<div class="cardHead">⚖️ 予定と実際 <small>「✅ 着いた」で記録した時刻</small></div><table class="cmp"><tr><th>予定</th><th>実際</th><th></th><th>ずれ</th></tr>' +
        rows.map((r) => "<tr><td>" + esc(r.item.time || "--:--") + "</td><td>" + (r.actual ? esc(C.localTime(r.actual.at)) : "—") + "</td><td>" + esc(C.kindIcon(r.item.kind, p)) + " " + esc(r.item.title) +
          '</td><td class="' + (r.diff > 15 ? "late" : r.diff !== null && r.diff < -15 ? "early" : "") + '">' + esc(C.diffLabel(r.diff)) + "</td></tr>").join("") + "</table>";
    } else if (g === "#blog") {
      // ブログのカード（#77）: この日に残した数・前のブログ・作るボタンを 1 枚に。前は画面のいちばん下にボタンがあり、カードの上をはらっても届かなかった
      const prev = blogs.filter((b) => b.tripId === t.id && b.day === ui.day).sort((a, b) => b.at - a.at)[0] || null;
      const fresh = C.newRecords(recs, prev);
      const nMemo = recs.filter((r) => r.text).length, nPhoto = recs.filter((r) => r.photoId).length;
      const note = blogNote && blogNote.trip === tripId && blogNote.day === ui.day ? blogNote.text : "";
      h = '<div class="cardHead">✍️ ブログ <small>' + esc(p.days[ui.day].label) + (date ? " " + esc(date.slice(5).replace("-", "/")) : "") + "</small></div>" +
        '<div class="blogCard"><p class="blogCount">📝 メモ <b>' + nMemo + "</b>　📷 写真 <b>" + nPhoto + "</b></p>" +
        '<p class="note">' + (prev ? "前のブログ「" + esc(prev.title) + "」（" + esc(C.localTime(prev.at)) + " に作成）から、新しく増えたのは " + fresh.length + " 件です。" :
          recs.length ? "この日のメモと写真から、AI がブログを書きます。" : "この日のメモと写真がまだありません。下の欄で残すと、ここから作れます。") + "</p>" +
        '<button type="button" class="primary" data-act="makeBlog"' + (busy || !fresh.length ? " disabled" : "") + ">📝 この日のブログを作る</button>" +
        '<p class="note" id="blogMsg" role="status">' + esc(note) + "</p>" +
        (prev ? '<button type="button" data-act="openLog">📖 旅の記録で読む</button>' : "") + "</div>";
    } else {
      const items = dayItems();
      if (!items.length) {
        h = '<div class="cardHead">' + genreHead() + '</div><p class="note">この日の予定に、このジャンルはありません。左右にはらうとほかのジャンルへ。</p>';
      } else {
        if (ui.idx >= items.length) ui.idx = items.length - 1;
        const it = items[ui.idx];
        const all = p.days[ui.day].items, k = all.indexOf(it);
        const a = C.arrivedOf(t.actual, it, ui.day, date);
        const diff = a ? C.compare([it], t.actual, date, ui.day)[0].diff : null;
        h = '<div class="cardHead">' + genreHead() + " <small>" + (ui.idx + 1) + " / " + items.length + "</small></div>" +
          '<div class="bigTime">' + esc(it.time || "--:--") + (it.end ? "<small> 〜 " + esc(it.end) + "</small>" : "") + "</div>" +
          '<div class="bigTitle">' + esc(C.kindIcon(it.kind, p)) + " " + esc(it.title) + "</div>" +
          (it.place ? '<div class="itSub">' + esc(it.place) + "</div>" : "") +
          itemDetailHtml(it) +
          '<div class="itLinks"><a href="' + esc(C.mapUrl(it)) + '" target="_blank" rel="noopener noreferrer">📍 地図</a>' +
          (k > 0 ? ' <a href="' + esc(C.routeUrl(all[k - 1], it)) + '" target="_blank" rel="noopener noreferrer">🚃 ここへの道</a>' : "") + "</div>" +
          '<div class="arrive">' + (a ? "✅ 実際 " + esc(C.localTime(a.at)) + (diff !== null ? "（" + esc(C.diffLabel(diff)) + "）" : "") +
            ' <button type="button" class="small" data-act="unarrive">取り消す</button>' : '<button type="button" data-act="arrive">✅ 着いた（今の時刻と位置を残す）</button>') + "</div>";
      }
    }
    // この画面に紐づけたメモと写真。写真は右上の小さな帯、メモは下に小さく
    const mine = recs.filter((r) => r.item === key);
    const photos = mine.filter((r) => r.photoId), memos = mine.filter((r) => r.text);
    const card = $("card");
    card.innerHTML = '<div class="thumbs" id="cardThumbs"></div>' + h +
      (memos.length ? '<ul class="memos">' + memos.map((r) => "<li>" + esc(C.localTime(r.at)) + " " + esc(r.text) + ' <button type="button" class="small" data-del="' + esc(r.id) + '" aria-label="メモを消す">🗑️</button></li>').join("") + "</ul>" : "");
    const strip = $("cardThumbs");
    for (const r of photos) {
      const u = await photoUrl(r.photoId);
      if (!u || !strip.isConnected) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "thumb";
      b.dataset.rec = r.id;
      b.setAttribute("aria-label", "写真を大きく見る");
      b.innerHTML = '<img src="' + u + '" alt="">';
      strip.appendChild(b);
    }
  }
  function routeLink(items) {
    const q = (it) => (it.lat !== null ? it.lat + "," + it.lng : it.place || it.title);
    const pts = items.filter((it) => it.lat !== null || it.place);
    if (pts.length < 2) return "";
    const mid = pts.slice(1, -1).slice(0, 8).map(q).join("|");
    const u = "https://www.google.com/maps/dir/?api=1&origin=" + encodeURIComponent(q(pts[0])) + "&destination=" + encodeURIComponent(q(pts[pts.length - 1])) + (mid ? "&waypoints=" + encodeURIComponent(mid) : "");
    return '<div class="itLinks"><a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">🗺️ この日の道のりを地図のアプリで開く</a></div>';
  }

  $("card").addEventListener("click", async (e) => {
    const th = e.target.closest("[data-rec]");
    if (th) { openViewer(th.dataset.rec); return; }
    const d = e.target.closest("[data-del]");
    if (d) {
      if (!confirm("このメモを消しますか？")) return;
      await removeRecord(d.dataset.del);
      renderCard();
      return;
    }
    const act = e.target.closest("[data-act]");
    if (!act) return;
    if (act.dataset.act === "undatedOk") { ui.undatedOk = tripId; renderToday(); return; }
    if (act.dataset.act === "makeBlog") { makeBlog(); return; }
    if (act.dataset.act === "openLog") { ui.logTrip = tripId; show("log"); return; }
    const t = trip(), it = dayItems()[ui.idx];
    if (!t || !it) return;
    const day = ui.day;   // 位置を待つ間にほかの日へめくっても、押した日に付ける
    if (act.dataset.act === "unarrive") {
      if (t.actual[C.arriveKey(day, it)]) delete t.actual[C.arriveKey(day, it)];
      else delete t.actual[C.itemKey(it)];   // 日を入れる前（v29 まで）の記録
    } else {
      act.disabled = true;
      const at = Date.now();   // 押した時刻（位置を待つ間に進めない）
      const pos = await getPos();
      t.actual[C.arriveKey(day, it)] = { at, lat: pos ? pos.lat : null, lng: pos ? pos.lng : null };
    }
    await saveTrip(t);
    renderCard();
  });

  // めくる: 上下で時間、左右でジャンル
  function move(dy, dx) {
    if (!plan() || undatedHold()) return;
    if (dx) {
      const n = genreList().length;
      ui.genre = (ui.genre + dx + n) % n;
      resetIdx();
      renderToday();
    } else if (dy) {
      const n = dayItems().length;
      const g = genre();
      if (g === "map" || g === "compare" || g === "#blog" || !n) return;
      const k = ui.idx + dy;
      if (k < 0 || k >= n) return;
      ui.idx = k;
      renderCard();
    }
    const card = $("card");
    if (card.animate) card.animate([{ opacity: 0.2, transform: "translate(" + dx * 24 + "px," + dy * 24 + "px)" }, { opacity: 1, transform: "none" }], { duration: 180, easing: "ease-out" });
  }
  let sw = null;
  $("card").addEventListener("pointerdown", (e) => { sw = { x: e.clientX, y: e.clientY }; });
  $("card").addEventListener("pointerup", (e) => {
    if (!sw) return;
    const dx = e.clientX - sw.x, dy = e.clientY - sw.y;
    sw = null;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 40) return;
    if (Math.abs(dx) > Math.abs(dy)) move(0, dx < 0 ? 1 : -1);   // 左へはらう＝次
    else move(dy < 0 ? 1 : -1, 0);                                 // 上へはらう＝次の時間
  });
  $("card").addEventListener("pointercancel", () => { sw = null; });
  $("card").addEventListener("keydown", (e) => {
    const k = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
    if (k) { e.preventDefault(); move(k[0], k[1]); }
  });
  $("cardUp").addEventListener("click", () => move(-1, 0));
  $("cardDown").addEventListener("click", () => move(1, 0));
  $("cardLeft").addEventListener("click", () => move(0, -1));
  $("cardRight").addEventListener("click", () => move(0, 1));

  // メモを残す（AI には送らない）
  // 先に残してから、位置が取れたら足す（位置を待つと、残すまでに数秒かかるため）
  async function addMemo(text) {
    const r = { id: C.newId(), tripId, day: ui.day, item: screenKey(), at: Date.now(), text, photoId: null, lat: null, lng: null };
    records.push(r);
    await put("records", r);
    getPos().then((pos) => { if (pos) { r.lat = pos.lat; r.lng = pos.lng; put("records", r).catch(() => {}); } });
  }
  // 写真を残す。camera は今撮ったもの（時刻と位置は今）。読み込んだものは EXIF の時刻と位置を使い、旅の日と時刻の合う予定に紐づける
  async function addPhotos(files, camera) {
    const p = plan();
    let n = 0;
    // 紐づける旅・日・カードは、撮った・選んだときのものを覚える（位置や縮小を待つ間にカードをめくると、めくった先に付いていた。#82）
    const tid = tripId, day0 = ui.day, key0 = screenKey();
    const pos = camera ? await getPos() : null;
    for (const f of files) {
      const ex = C.readExif(await f.slice(0, 256 * 1024).arrayBuffer());
      const small = await resize(f, 1600, 0.82);
      const ph = { id: C.newId(), blob: small, at: Date.now() };
      await put("photos", ph);
      const at = camera ? Date.now() : (ex.at || f.lastModified || Date.now());
      let day = day0, item = key0;
      if (!camera && p) {
        const date = C.localDate(at);
        const i = p.days.findIndex((d, k) => C.dayDate(p, k) === date);
        if (i >= 0) {
          day = i;
          const items = p.days[i].items;
          const d = new Date(at);
          if (items.length) item = C.itemKey(items[C.nowIndex(items, d.getHours() * 60 + d.getMinutes())]);
        }
      }
      const where = camera ? pos : (ex.lat !== undefined ? { lat: ex.lat, lng: ex.lng } : null);
      const r = { id: C.newId(), tripId: tid, day, item, at, text: "", photoId: ph.id, lat: where ? where.lat : null, lng: where ? where.lng : null };
      records.push(r);
      await put("records", r);
      n++;
    }
    return n;
  }
  async function removeRecord(id) {
    const r = records.find((x) => x.id === id);
    if (!r) return;
    records = records.filter((x) => x.id !== id);
    await del("records", id);
    if (r.photoId) {
      await del("photos", r.photoId);
      const u = urlCache.get(r.photoId);
      if (u) { URL.revokeObjectURL(u); urlCache.delete(r.photoId); }
    }
  }
  // 写真のボタンは 📷 の 1 つ（#78）。押すと「撮る」「読み込む」の窓を開き、選んだほうの input を開く。
  // 撮る＝今の時刻と位置で残す、読み込む＝EXIF の時刻と位置で残す、の違いがあるので input は 2 つのまま。
  function photoMenu(open) {
    $("photoMenu").hidden = !open;
    $("camBtn").setAttribute("aria-expanded", open ? "true" : "false");
  }
  $("camBtn").addEventListener("click", () => {
    if (!$("photoMenu").hidden) { photoMenu(false); return; }
    if (needPlan()) photoMenu(true);
  });
  $("camPick").addEventListener("click", () => { photoMenu(false); $("camInput").click(); });
  $("filePick").addEventListener("click", () => { photoMenu(false); $("fileInput").click(); });
  // 窓の外を押す・Esc で閉じる
  document.addEventListener("click", (e) => {
    if ($("photoMenu").hidden) return;
    if (e.target.closest && e.target.closest("#photoMenu, #camBtn")) return;
    photoMenu(false);
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("photoMenu").hidden) { photoMenu(false); $("camBtn").focus(); } });
  function needPlan() {
    if (plan()) return true;
    $("sendErr").textContent = "🗓️ 先に「予定」で旅の予定を作ってください（メモと写真は予定の日に紐づけます）";
    return false;
  }
  for (const [id, camera] of [["camInput", true], ["fileInput", false]]) {
    $(id).addEventListener("change", async () => {
      const files = [...$(id).files];
      $(id).value = "";
      if (!files.length) return;
      $("sendErr").textContent = "📷 写真を残しています…";
      try {
        const n = await addPhotos(files, camera);
        $("sendErr").textContent = "📷 " + n + " 枚残しました";
        renderToday();
      } catch (e) {
        $("sendErr").textContent = "写真を残せませんでした: " + ((e && e.message) || e);
      }
    });
  }

  // 写真を大きく見る・消す
  let viewing = null;
  async function openViewer(recId) {
    const r = records.find((x) => x.id === recId);
    if (!r) return;
    viewing = r.id;
    $("viewerImg").src = await photoUrl(r.photoId);
    $("viewerText").textContent = C.localTime(r.at) + (r.lat !== null ? "　📍 " + r.lat.toFixed(4) + ", " + r.lng.toFixed(4) : "");
    $("viewerDel").hidden = false;
    $("viewer").hidden = false;
  }
  // 精算の元の画像を大きく見る（#116）。消すのは精算の ✖ から（ここでは消さない）
  async function openImage(photoId, text) {
    viewing = null;
    $("viewerImg").src = await photoUrl(photoId);
    $("viewerText").textContent = text || "";
    $("viewerDel").hidden = true;
    $("viewer").hidden = false;
  }
  $("viewerClose").addEventListener("click", () => { $("viewer").hidden = true; viewing = null; });
  $("viewerDel").addEventListener("click", async () => {
    if (!viewing || !confirm("この写真を消しますか？")) return;
    await removeRecord(viewing);
    $("viewer").hidden = true;
    viewing = null;
    renderCard();
  });

  // ブログを作る: その日のメモと写真が前のブログより増えたときだけ
  // ボタンと知らせはブログのカードの中にある（#77）。知らせは覚えておき、ほかのカードへめくって戻っても出す
  let blogNote = null;   // { trip, day, text }
  let blogTimer = null;  // ブログを書いている間の秒の時計（#95）
  async function makeBlog() {
    const t = trip(), p = plan();
    if (!t || !p || busy) return;
    const day = ui.day, tid = t.id;
    const onCard = () => ui.tab === "today" && tripId === tid && ui.day === day && genre() === "#blog";
    const msg = {
      set textContent(text) {
        blogNote = { trip: tid, day, text };
        const el = document.getElementById("blogMsg");
        if (el && onCard()) el.textContent = text;
      }
    };
    const recs = dayRecords(day);
    const prev = blogs.filter((b) => b.tripId === t.id && b.day === day).sort((a, b) => b.at - a.at)[0] || null;
    const fresh = C.newRecords(recs, prev);
    if (!fresh.length) { msg.textContent = prev ? "メモと写真が前のブログから増えていないので、作りませんでした" : "この日のメモと写真がまだありません（下の欄で残せます）"; return; }
    if (!settings.apiKey) { msg.textContent = "🔑 先に ⚙️ 設定で API キーを入れてください"; return; }
    busy = true;
    msg.textContent = "📝 写真を小さくしています…";
    if (onCard()) renderCard();
    try {
      // 送る写真は新しく増えた分だけ（前の分は前のブログの中の印で残す）。長い辺 512px に小さくして送る
      const photos = {};
      for (const r of fresh.filter((x) => x.photoId).slice(0, 20)) {
        const ph = await get("photos", r.photoId);
        if (!ph) continue;
        const small = await resize(ph.blob, 512, 0.6);
        photos[r.photoId] = String(await blobToDataUrl(small)).replace(/^data:[^,]*,/, "");
      }
      // 書いている間は秒を数えて出す（止まっていないことが分かるように。#95）
      const at = Date.now();
      let extra = "";
      const say = () => { msg.textContent = "📝 AI がブログを書いています… " + C.waitText(Date.now() - at) + extra; };
      say();
      blogTimer = setInterval(say, 1000);
      const content = C.blogContent({ title: t.title, day, date: C.dayDate(p, day), dayLabel: p.days[day].label, items: p.days[day].items, plan: p, actual: t.actual, prev, records: recs, fresh, photos });
      const model = await pickModel();
      const text = await callAi({ model, system: C.BLOG_SYSTEM, maxTokens: C.BLOG_MAX_TOKENS, cutHint: C.BLOG_CUT_HINT, messages: [{ role: "user", content }],
        onContinue: (n) => { extra = "（➕ 続き " + n + "/" + C.MAX_CONTINUE + "）"; say(); },
        onResend: (n) => { extra = "（🔁 送り直し " + n + "/" + C.MAX_RESEND + "）"; say(); } });
      clearInterval(blogTimer);   // 下の「作りました」を、時計が上書きしないように先に止める
      const r = C.parseBlogReply(text);
      const b = { id: C.newId(), tripId: t.id, day, date: C.dayDate(p, day), at: Date.now(), title: r.title, body: r.body, recordIds: recs.map((x) => x.id), model };
      blogs.push(b);
      await put("blogs", b);
      msg.textContent = "📖 ブログを作りました（下の「旅の記録で読む」で見られます）";
    } catch (e) {
      msg.textContent = "作れませんでした: " + ((e && e.message) || e);
    } finally {
      clearInterval(blogTimer);
      busy = false;
      if (onCard()) renderCard();
    }
  }

  // ---- 下の送る欄 ----
  $("sendBar").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("msg").value.trim();
    $("sendErr").textContent = "";
    if (!text) { $("msg").focus(); return; }
    // メモは AI を使わないので、AI の返事を待つ間（ブログを作っている間など）も残せる（前は、何も言わずに捨てていた。#82）
    if (ui.tab === "today") {
      if (!needPlan()) return;
      try { await addMemo(text); }
      catch (err) { $("sendErr").textContent = "メモをこの端末に残せませんでした（開いている間だけ覚えています）: " + ((err && err.message) || err); }
      $("msg").value = "";
      renderCard();
      return;
    }
    await askPlan(text, {});
  });
  // AI に予定を作る・直すよう頼む。下の欄から送るときと、選んだ案で作り直すとき（#102。o.fromPicks）で同じ道を通る。
  // 選んだ案のときは、下の欄は作り直せたときだけ空にし（o.extra を頼みに入れた）、頼めなかったら選んだ案を残す（欄には戻さない）
  async function askPlan(text, o) {
    o = o || {};
    $("sendErr").textContent = "";
    if (busy) { $("sendErr").textContent = "AI の返事を待っています。終わってから送ってください"; return; }
    if (!settings.apiKey) { $("sendErr").textContent = "🔑 先に ⚙️ 設定で API キーを入れてください"; return; }
    busy = true;
    // 送ったらすぐ、欄を空にして、送った文と「考え中」をやりとりの最後に出す（#93。前は、返事が来るまで欄に残り、
    // タブを替えるとボタンが「送る」に戻って、動いているのかが分からなかった）
    let job = null;
    try {
      const t = await ensureTrip();
      job = pend = { tripId: t.id, text, at: Date.now(), state: "wait", err: "", seen: false, restored: !!o.fromPicks, fromPicks: !!o.fromPicks,
        isNew: !t.plan, search: C.searchOn(settings), more: 0, pauses: 0, resent: 0, showDone: false,
        say: "", writing: false, days: 0, items: 0, searches: [], prevItems: t.plan ? t.plan.days.reduce((n, d) => n + d.items.length, 0) : 0 };
      if (!o.fromPicks) {
        $("msg").value = "";
        $("msg").dispatchEvent(new Event("input"));
      }
      pendTimer = setInterval(pendTick, 1000);
      syncSend();
      syncAiTab();
      renderPlan();
      showChatEnd();
      await sendPlan(t, text, job);
      job.state = "done";
      ui.planGenre = "all";
      if (o.fromPicks) ui.planCmp = false;   // 作り直した予定は、スケジュールの並びで見せる
      ui.dayTrip = null;
      // 選んだ案で作り直せたら、いっしょに頼んだ下の欄の文を消す（書き足していたら残す）。選んだ案は予定が変わったので picks() が消す
      if (o.extra && $("msg").value.trim() === o.extra) { $("msg").value = ""; $("msg").dispatchEvent(new Event("input")); }
    } catch (err) {
      const m = (err && err.message) || String(err);
      if (job) { job.state = "fail"; job.err = m; }
      else $("sendErr").textContent = m;
    } finally {
      busy = false;
      clearInterval(pendTimer);
      pendTimer = null;
      // 予定を見ているときに終わったら、その場で見たことにする。ほかのタブにいたら、下の「予定」のタブに印を残す
      if (job && pend === job) {
        job.seen = ui.tab === "plan";
        if (job.state === "done" && job.seen) {
          // できたことを少しの間カードで見せてから消す（#95。ゲーム工房の「できた！」と同じ）
          job.showDone = true;
          setTimeout(() => { if (pend === job) { pend = null; if (ui.tab === "plan") renderPlan(); } }, 1800);
        } else restorePend();
      }
      // 待つ間に「今日」へ移っていたら、ボタンの字とカードを今の画面に合わせる（前は「送る」に戻り、カードは前の予定のままだった。#82）
      syncSend();
      syncAiTab();
      renderPlan();
      if (ui.tab === "today") { pickToday(); renderToday(); }
      setHint();
    }
  }
  // 欄は書くにつれて高くなる（4 行まで）
  $("msg").addEventListener("input", () => { const m = $("msg"); m.style.height = "auto"; m.style.height = Math.min(m.scrollHeight, 120) + "px"; });

  // ---- 旅の記録 ----
  const latestBlogs = (tid) => {
    const by = new Map();
    for (const b of blogs.filter((x) => x.tripId === tid).sort((a, b) => a.at - b.at)) by.set(b.day, b);
    return [...by.values()].sort((a, b) => a.day - b.day);
  };
  function renderLog() {
    $("logList").hidden = !!ui.logTrip;
    $("logDetail").hidden = !ui.logTrip;
    if (ui.logTrip) { renderLogDetail(); return; }
    const list = C.searchTrips(C.sortTrips(trips, ui.logSort), ui.logQ, (t) => C.tripText(t, blogs.filter((b) => b.tripId === t.id), records.filter((r) => r.tripId === t.id)));
    $("tripList").innerHTML = list.length ? list.map((t) => {
      const n = latestBlogs(t.id).length, ph = records.filter((r) => r.tripId === t.id && r.photoId).length;
      const p = t.plan;
      const span = p && p.days.length ? (C.dayDate(p, 0) || "") + (p.days.length > 1 && C.dayDate(p, p.days.length - 1) ? " 〜 " + C.dayDate(p, p.days.length - 1) : "") : C.localDate(t.createdAt);
      return '<li><button type="button" data-trip="' + esc(t.id) + '"><b>' + esc(t.title) + "</b><small>" + esc(span) + "　📝 " + n + " 日分　📷 " + ph + "</small></button></li>";
    }).join("") : '<li class="note">' + (trips.length ? "見つかりませんでした" : "まだ旅がありません") + "</li>";
  }
  $("tripList").addEventListener("click", (e) => {
    const b = e.target.closest("[data-trip]");
    if (!b) return;
    ui.logTrip = b.dataset.trip;
    renderLog();
  });
  $("logSearch").addEventListener("input", () => { ui.logQ = $("logSearch").value; renderLog(); });
  $("logSort").addEventListener("change", () => { ui.logSort = $("logSort").value; renderLog(); });
  $("logBack").addEventListener("click", () => { ui.logTrip = null; renderLog(); });
  async function renderLogDetail() {
    const t = trips.find((x) => x.id === ui.logTrip);
    if (!t) { ui.logTrip = null; renderLog(); return; }
    $("logTitle").textContent = t.title;
    const list = latestBlogs(t.id);
    // 写真の URL を先に用意する（本文の印を <img> にする）
    const ids = new Set();
    for (const b of blogs.filter((x) => x.tripId === t.id)) for (const m of b.body.matchAll(/\[\[photo:([A-Za-z0-9_-]+)\]\]/g)) ids.add(m[1]);
    const urls = {};
    for (const id of ids) urls[id] = await photoUrl(id);
    if (ui.logTrip !== t.id) return;   // 写真を待つ間に、ほかの旅を開いた・一覧へ戻った（#201）
    const photo = (id) => (urls[id] ? '<img src="' + urls[id] + '" alt="" loading="lazy">' : "");
    $("logBlogs").innerHTML = list.length ? list.map((b) => {
      const older = blogs.filter((x) => x.tripId === t.id && x.day === b.day && x.id !== b.id).sort((x, y) => y.at - x.at);
      return '<article class="blog"><h3>' + esc(b.title) + '</h3><p class="note">' + esc(b.date || "") + "　" + esc(new Date(b.at).toLocaleString("ja-JP")) + "に作成</p>" + C.blogHtml(b.body, photo) +
        (older.length ? "<details><summary>前の版（" + older.length + "）</summary>" + older.map((o) => '<div class="older"><p class="note">' + esc(new Date(o.at).toLocaleString("ja-JP")) + "</p>" + C.blogHtml(o.body, photo) + "</div>").join("") + "</details>" : "") + "</article>";
    }).join("") : '<p class="note">この旅のブログはまだありません。「今日」の「✍️ ブログ」のカード（上の印を押すか、右へはらう）で作れます。</p>';
  }

  // ---- 設定 ----
  function renderSettings() {
    $("apiKey").value = settings.apiKey ? "••••••••" + settings.apiKey.slice(-4) : "";
    const known = C.MODELS.some((m) => m[0] === settings.model);
    $("model").innerHTML = C.MODELS.map((m) => '<option value="' + m[0] + '">' + esc(m[1]) + "</option>").join("") + '<option value="__other">その他（名前を書く）</option>';
    $("model").value = known ? settings.model : "__other";
    $("modelOther").hidden = known;
    if (!known) $("modelOther").value = settings.model;
    $("webSearch").checked = C.searchOn(settings);
    const list = C.sortTrips(trips, "new");
    $("exportTrip").innerHTML = list.length ? list.map((t) => '<option value="' + esc(t.id) + '">' + esc(t.title) + "</option>").join("") : '<option value="">（旅がまだありません）</option>';
    $("spendNow").textContent = C.usd(spend.usd) + "（" + spend.calls + " 回。返事に付く使ったトークン数から、この端末で数えた概算）";
    $("verNow").textContent = C.shortVersion(C.APP_VERSION);
    renderTrack();
  }
  // 位置の自動の記録（#79）
  $("trackOn").addEventListener("change", async () => {
    settings.track = $("trackOn").checked;
    await saveSettings();
    trackTried = 0;
    renderTrack();
    trackTick();
  });
  $("trackMin").addEventListener("change", async () => {
    settings.trackMin = C.trackMinutes({ trackMin: $("trackMin").value });
    await saveSettings();
    renderTrack();
  });
  $("trackClear").addEventListener("click", async () => {
    if (!confirm("自動で記録した足あとを、この端末から全部消します。よいですか？（メモ・写真・「着いた」の位置は消しません）")) return;
    const ids = Object.keys(tracks);
    trackGen++;
    tracks = {};
    for (const id of ids) await del("kv", "track:" + id).catch(() => {});
    renderTrack();
  });
  async function saveSettings() { await put("kv", settings, "settings"); }
  $("saveKey").addEventListener("click", async () => {
    const v = $("apiKey").value.trim();
    if (v.startsWith("••••")) return;
    if (!C.validKey(v)) { alert("API キーの形が違います"); return; }
    settings.apiKey = v;
    await saveSettings();
    renderSettings();
  });
  $("clearKey").addEventListener("click", async () => {
    if (!confirm("API キーをこの端末から消しますか？")) return;
    settings.apiKey = "";
    await saveSettings();
    renderSettings();
  });
  $("apiKey").addEventListener("focus", () => { if ($("apiKey").value.startsWith("••••")) $("apiKey").value = ""; });
  $("model").addEventListener("change", async () => {
    const v = $("model").value;
    $("modelOther").hidden = v !== "__other";
    if (v !== "__other") { settings.model = v; await saveSettings(); }
    else $("modelOther").focus();
  });
  $("webSearch").addEventListener("change", async () => {
    settings.webSearch = $("webSearch").checked;
    await saveSettings();
  });
  $("modelOther").addEventListener("change", async () => {
    const v = $("modelOther").value.trim();
    if (!C.validModel(v)) { alert("モデルの名前は、英数字と - . _ だけです"); return; }
    settings.model = v;
    await saveSettings();
  });

  // ブログを 1 枚の HTML に書き出す。共有できる端末（iPhone など）は共有の画面を出し、メールなどに添付できる。できなければダウンロード
  $("exportBtn").addEventListener("click", async () => {
    const t = trips.find((x) => x.id === $("exportTrip").value);
    const msg = $("exportMsg");
    if (!t) return;
    const list = latestBlogs(t.id);
    if (!list.length) { msg.textContent = "この旅のブログがまだありません"; return; }
    msg.textContent = "📤 写真を入れています…";
    try {
      const urls = {};
      for (const b of list) {
        for (const m of b.body.matchAll(/\[\[photo:([A-Za-z0-9_-]+)\]\]/g)) {
          const ph = await get("photos", m[1]);
          if (ph && !urls[m[1]]) urls[m[1]] = await blobToDataUrl(await resize(ph.blob, 1024, 0.75));
        }
      }
      const html = C.exportHtml(t, list, urls);
      const name = (t.title.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40) || "travel") + ".html";
      const file = new File([html], name, { type: "text/html" });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: t.title }); msg.textContent = "📤 共有の画面を出しました"; return; }
        catch (e) { if (e && e.name === "AbortError") { msg.textContent = "やめました"; return; } }
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(file);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
      msg.textContent = "📥 " + name + " を保存しました。メールに添付して送れます";
    } catch (e) {
      msg.textContent = "書き出せませんでした: " + ((e && e.message) || e);
    }
  });

  $("resetAll").addEventListener("click", async () => {
    if (!confirm("API キー・旅・メモ・写真・ブログを、この端末から全部消します。よいですか？")) return;
    for (const s of STORES) mem[s].clear();
    try { (await db()).close(); } catch (e) { /* 開けていなければそのまま */ }
    await new Promise((resolve) => { const r = indexedDB.deleteDatabase("crypto_lab_travel"); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
    location.reload();
  });

  // ---- 最新か確かめる（ゲーム工房と同じ形）----
  const PAGE_FILES = ["./", "index.html", "claude_models.js", "core.js", "app.js", "style.css", "manifest.webmanifest", "icon.svg", "icon-maskable.svg"];
  $("checkVer").addEventListener("click", async () => {
    const msg = $("verMsg");
    if (location.protocol === "file:") { msg.textContent = "📁 ファイルから開いているので確かめられません"; return; }
    $("checkVer").disabled = true;
    msg.textContent = "🔄 確かめています…";
    try {
      const res = await fetch("sw.js?fresh=" + Date.now(), { cache: "no-store", credentials: "omit" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const latest = C.parseSwVersion(await res.text());
      if (!latest) throw new Error("バージョンを読めませんでした");
      if (latest === C.APP_VERSION) { msg.textContent = "✅ 最新です（" + C.shortVersion(latest) + "）"; return; }
      // 出した直後は、配るサイトが前のファイルを返すことがある。古いほうへ「更新」しない（#196）
      if (C.isOlder(latest, C.APP_VERSION)) {
        msg.textContent = "⏳ 今動いているのは " + C.shortVersion(C.APP_VERSION) + " です。サイトからは前の " + C.shortVersion(latest) + " が返ってきたので、更新しませんでした。10 分ほどおいて、もう一度確かめてください";
        return;
      }
      msg.textContent = "🆕 " + C.shortVersion(latest) + " があります。更新しています…";
      await Promise.all(PAGE_FILES.map((u) => fetch(u, { cache: "reload", credentials: "omit" }).catch(() => null)));
      const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration().catch(() => null) : null;
      if (reg) await new Promise((resolve) => { navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }); setTimeout(resolve, 5000); reg.update().catch(resolve); });
      location.reload();
    } catch (e) {
      msg.textContent = "⚠️ 確かめられませんでした（" + ((e && e.message) || e) + "）";
    } finally {
      $("checkVer").disabled = false;
    }
  });

  // ---- iPhone のホーム画面のアイコン ----
  // iPhone の Safari は apple-touch-icon に SVG を使わない（画面の写しになる）。icon.svg を 180px の PNG に描き、data: の URL で差し替える。
  function touchIcon() {
    const img = new Image();
    img.onload = () => {
      try {
        const cv = document.createElement("canvas");
        cv.width = cv.height = 180;
        const g = cv.getContext("2d");
        g.fillStyle = "#1d8a7a";
        g.fillRect(0, 0, 180, 180);
        g.drawImage(img, -12, -12, 204, 204);   // 角の丸い地の外の余白を切って、四角いっぱいにする（角は iPhone が丸める）
        $("touchIcon").href = cv.toDataURL("image/png");
      } catch (e) { /* 描けなければ SVG のまま */ }
    };
    img.src = "icon.svg";
  }

  // ---- 新しい版を自分で見つける（#88。ゲーム工房と同じ形）----
  // iPhone のホーム画面から開いた app は、裏から戻るだけでページを読み直さないので、新しい版を見に行くきっかけが無い。
  // 開いたとき・表に戻ったときに自分の sw.js を見に行き（同じ住所だけ）、新しい Service Worker に入れ替わったら「更新」のボタンを出す。
  // 書いている途中で勝手に開き直さないよう、開き直すのはボタンを押したときだけ。
  function showUpdateBar() {
    if (document.getElementById("updateBar")) return;
    const b = document.createElement("button");
    b.type = "button";
    b.id = "updateBar";
    b.className = "updateBar";
    b.textContent = "🆕 新しいバージョンがあります。押すと更新します";
    b.addEventListener("click", () => location.reload());
    document.body.appendChild(b);
  }
  function watchUpdate() {
    if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
    const sw = navigator.serviceWorker;
    let had = !!sw.controller;   // はじめて入れたときの入れ替わりでは知らせない
    sw.addEventListener("controllerchange", () => { if (had) showUpdateBar(); had = true; });
    sw.register("sw.js").then((reg) => {
      const look = () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); };
      document.addEventListener("visibilitychange", look);
      window.addEventListener("pageshow", look);
    }).catch(() => {});
  }

  // ---- はじめ ----
  async function start() {
    watchUpdate();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});   // 写真を勝手に消されにくくする
    touchIcon();
    const s = await get("kv", "settings").catch(() => null);
    if (s && typeof s === "object") settings = { apiKey: typeof s.apiKey === "string" ? s.apiKey : "", model: M.loadModel(s), modelV: M.MODEL_V, webSearch: C.searchOn(s), track: C.trackOn(s), trackMin: C.trackMinutes(s) };
    const sp = await get("kv", "spend").catch(() => null);
    if (sp && typeof sp === "object") spend = { usd: +sp.usd || 0, calls: +sp.calls || 0 };
    trips = (await all("trips").catch(() => [])) || [];
    for (const t of trips) { t.chat = t.chat || []; t.actual = t.actual || {}; }
    records = (await all("records").catch(() => [])) || [];
    blogs = (await all("blogs").catch(() => [])) || [];
    for (const t of trips) {
      const l = await get("kv", "track:" + t.id).catch(() => null);
      if (Array.isArray(l) && l.length) tracks[t.id] = l;
    }
    const cur = await get("kv", "current").catch(() => null);
    tripId = trips.some((t) => t.id === cur) ? cur : (C.sortTrips(trips, "new")[0] || {}).id || null;
    // 旅の日に開いたら「今日」から
    const p = plan();
    show(p && p.days.some((d, i) => C.dayDate(p, i) === C.localDate(Date.now())) ? "today" : "plan");
    // 位置の自動の記録（#79）: 開いたとき・画面へ戻ったときにすぐ 1 回、あとは 30 秒ごとに「時間が来たか」を見る
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      if (ui.tab === "today" && plan() && ui.dayAt !== C.localDate(Date.now())) { pickToday(); renderToday(); }   // 日付が変わっていた（#201）
      trackTick();
    });
    setInterval(trackTick, 30000);
    trackTick();
  }
  start().catch((err) => { document.body.textContent = "起動できませんでした: " + err; });
})();
