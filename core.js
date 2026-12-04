// 旅アプリ「たびすけ」（travel/。Issue #53）の、DOM に触らない部品。
// 送り先は Anthropic の Messages API だけ（ページの CSP でも connect-src をそこと同じ住所だけに絞る）。キーは URL に入れない。
// 作りはゲーム工房（game_studio/core.js）を元にした（送り方・モデルの並び・使った額の概算）。
// ブラウザでは window.CL_TRAVEL に、Node（テスト）では module.exports に出す。
(function (root) {
  "use strict";

  // アプリのバージョン。sw.js の VERSION と同じ文字にする（テストで確かめる）。中身を変えたら両方を上げる。
  const APP_VERSION = "crypto_lab_travel-v1";
  function parseSwVersion(text) {
    const m = /const VERSION = "([^"]+)"/.exec(String(text || ""));
    return m ? m[1] : null;
  }
  function shortVersion(v) { return String(v || "").replace(/^crypto_lab_travel-/, ""); }

  const ENDPOINT = "https://api.anthropic.com/v1/messages";
  const PLAN_MAX_TOKENS = 12000;
  const BLOG_MAX_TOKENS = 6000;
  const MAX_MESSAGE = 4000;
  const DEFAULT_MODEL = "claude-sonnet-5-5";
  const MODELS = [
    ["claude-sonnet-5-5", "Sonnet 5.5（既定。出来と値段のつり合い）"],
    ["claude-haiku-5-5", "Haiku 5.5（安くて速い）"],
    ["claude-opus-5-5", "Opus 5.5（丁寧。高い）"],
    ["claude-fable-5-2", "Fable 5.2（いちばん高性能。いちばん高い）"]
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
      body: { model: s.model, max_tokens: o.maxTokens, system: o.system, messages: o.messages }
    };
  }

  /** 返事から文と、出力の上限で切れたか（cut）を取り出す。 */
  function readReply(v) {
    v = v || {};
    const text = (Array.isArray(v.content) ? v.content : []).map((b) => (b && b.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
    return { text, cut: v.stop_reason === "max_tokens" };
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
    ["hotel", "宿", "🏨"],
    ["other", "そのほか", "📝"]
  ];
  const KIND_IDS = KINDS.map((k) => k[0]);
  function kindLabel(id) { const k = KINDS.find((x) => x[0] === id) || KINDS[5]; return k[2] + " " + k[1]; }
  function kindIcon(id) { return (KINDS.find((x) => x[0] === id) || KINDS[5])[2]; }

  // 今日の画面で左右にめくるジャンル。all は時間どおりの全部
  const GENRES = [
    ["all", "いま", "⏱️"],
    ["meal", "ごはん", "🍚"],
    ["snack", "おやつ", "🍡"],
    ["spot", "スポット", "📍"],
    ["move", "交通", "🚃"],
    ["hotel", "宿", "🏨"],
    ["map", "マップ", "🗺️"],
    ["compare", "予定と実際", "⚖️"]
  ];

  const PLAN_SYSTEM = [
    "あなたは旅の予定を作り、利用者のメッセージに合わせて直す係です。",
    "返事は、はじめに利用者への短い一言（3 行まで）を書き、そのあとに予定の全体を 1 つの ```json の囲みで返してください。予定を変えないときも全体を返します。",
    "JSON の形:",
    '{"title":"旅のタイトル","startDate":"YYYY-MM-DD か空","days":[{"date":"YYYY-MM-DD か空","label":"1 日目 京都","items":[',
    '{"time":"HH:MM","end":"HH:MM か空","kind":"move|spot|meal|snack|hotel|other","title":"名前","place":"地図で探せる場所の名前","lat":35.0,"lng":135.7,',
    '"hours":"営業時間","price":"目安の値段","note":"ひとこと・名物・注意","options":[{"name":"候補","note":"ひとこと"}]}]}],',
    '"specialties":[{"name":"名物","note":"どこで食べられるか"}],"notes":["持ち物や予約などのメモ"]}',
    "決まり:",
    "- 利用者のメモ（タイトル・日数・行きたい所・ホテル・交通など）に無い所は、あなたが補う。朝・昼・晩のごはんは kind meal にし、候補を options に 2〜3 つ挙げる。おやつは kind snack。",
    "- 観光スポットには営業時間（hours）を、交通（kind move）には乗り物・乗る駅・降りる駅・かかる時間を note に書く。ホテルは kind hotel。",
    "- 時刻は 24 時間の HH:MM。各日の items は時刻の順。lat・lng は分かる範囲のおおよそ（分からなければ省く）。",
    "- 営業時間・値段は変わることがあるので、確かでないものは note に「要確認」と書く。",
    "- 利用者が直してほしいと書いた所だけを変え、ほかは残す。",
    "- 画面の文は日本語。"
  ].join("\n");

  function str(x, max) { return typeof x === "string" ? x.trim().slice(0, max || 300) : (typeof x === "number" && isFinite(x) ? String(x) : ""); }
  function num(x) { const n = typeof x === "string" ? parseFloat(x) : x; return typeof n === "number" && isFinite(n) ? n : null; }
  function hhmm(x) {
    const m = /^(\d{1,2})[:：](\d{2})/.exec(str(x, 10));
    if (!m) return "";
    const h = +m[1], mi = +m[2];
    return h <= 29 && mi < 60 ? String(h).padStart(2, "0") + ":" + m[2] : "";
  }
  function ymd(x) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str(x, 10)); return m ? m[0] : ""; }

  /** AI の予定を、画面で使う形にそろえる。変な値は捨てる。 */
  function normPlan(p) {
    p = p && typeof p === "object" ? p : {};
    const days = (Array.isArray(p.days) ? p.days : []).slice(0, 30).map((d, i) => {
      d = d && typeof d === "object" ? d : {};
      const items = (Array.isArray(d.items) ? d.items : []).slice(0, 60).map((it) => {
        it = it && typeof it === "object" ? it : {};
        const lat = num(it.lat), lng = num(it.lng);
        const ok = lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
        return {
          time: hhmm(it.time), end: hhmm(it.end),
          kind: KIND_IDS.includes(it.kind) ? it.kind : "other",
          title: str(it.title, 120) || "（名前なし）", place: str(it.place, 160),
          lat: ok ? lat : null, lng: ok ? lng : null,
          hours: str(it.hours, 120), price: str(it.price, 80), note: str(it.note, 600),
          options: (Array.isArray(it.options) ? it.options : []).slice(0, 6).map((o) => ({ name: str(o && o.name, 120), note: str(o && o.note, 300) })).filter((o) => o.name)
        };
      });
      items.sort((a, b) => toMin(a.time) - toMin(b.time));
      return { date: ymd(d.date), label: str(d.label, 60) || (i + 1) + " 日目", items };
    });
    return {
      title: str(p.title, 80) || "旅の予定",
      startDate: ymd(p.startDate),
      days,
      specialties: (Array.isArray(p.specialties) ? p.specialties : []).slice(0, 30).map((s) => ({ name: str(s && s.name, 80), note: str(s && s.note, 300) })).filter((s) => s.name),
      notes: (Array.isArray(p.notes) ? p.notes : []).slice(0, 30).map((n) => str(n, 300)).filter(Boolean)
    };
  }

  /** 予定を作る・直すときに送る文。今の予定（無ければ「まだ無い」）と、最近のやりとりと、今のメッセージ。 */
  function planUserMessage(plan, chat, message) {
    const recent = (chat || []).slice(-6).map((c) => (c.role === "user" ? "利用者: " : "あなた: ") + String(c.text).slice(0, 600)).join("\n");
    return [
      "## 今の予定",
      plan && plan.days && plan.days.length ? "```json\n" + JSON.stringify(plan) + "\n```" : "（まだ無い。下のメッセージから新しく作る）",
      recent ? "## 最近のやりとり\n" + recent : "",
      "## 利用者のメッセージ",
      message
    ].filter(Boolean).join("\n\n");
  }

  /** 予定の返事を読む。{ reply: 一言, plan } */
  function parsePlanReply(text) {
    const r = readJsonBlock(text);
    const plan = normPlan(r.value);
    if (!plan.days.length) throw new Error("AI の返事に日ごとの予定（days）がありませんでした");
    return { reply: r.before.replace(/```[\s\S]*$/, "").trim(), plan };
  }

  /** 日の日付。date が無ければ startDate から数える。どちらも無ければ ""。 */
  function dayDate(plan, i) {
    const d = plan && plan.days && plan.days[i];
    if (d && d.date) return d.date;
    if (plan && plan.startDate) return addDays(plan.startDate, i);
    return "";
  }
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

  /** 予定と実際の時刻を比べる。actual は { 鍵: {at, lat, lng} }。diff は分（遅れが +）。 */
  function compare(items, actual, date) {
    return items.map((it) => {
      const a = actual && actual[itemKey(it)];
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
      const a = o.actual && o.actual[itemKey(it)];
      lines.push("- " + (it.time || "--:--") + " " + kindLabel(it.kind) + " " + it.title + (it.place ? "（" + it.place + "）" : "") + (a ? "　実際: " + localTime(a.at) : ""));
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

  // ---- 使った額の概算（ゲーム工房の #45 と同じ値段。100 万トークンあたりのドル。2026-12-03） ----
  const PRICES = { "claude-haiku-5-5": [0.10, 0.50], "claude-sonnet-5-5": [2, 10], "claude-opus-5-5": [4, 20], "claude-fable-5-2": [8, 40] };
  const PRICE_UNKNOWN = [8, 40];
  function costOf(model, usage) {
    const u = usage && typeof usage === "object" ? usage : {};
    const n = (x) => (typeof x === "number" && isFinite(x) && x > 0 ? x : 0);
    let p = PRICES[model] || PRICE_UNKNOWN;
    const inT = n(u.input_tokens), cw = n(u.cache_creation_input_tokens), cr = n(u.cache_read_input_tokens), outT = n(u.output_tokens);
    if (model === "claude-haiku-5-5" && inT + cw + cr > 100000) p = [0.50, 2.50];
    return ((inT + cw * 1.25 + cr * 0.1) * p[0] + outT * p[1]) / 1e6;
  }
  function usd(x) { x = isFinite(x) && x > 0 ? x : 0; return "$" + (x < 1 ? x.toFixed(4) : x.toFixed(2)); }

  /** 短い id（写真・メモ・旅）。 */
  function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  const api = {
    APP_VERSION, parseSwVersion, shortVersion,
    ENDPOINT, PLAN_MAX_TOKENS, BLOG_MAX_TOKENS, MAX_MESSAGE, DEFAULT_MODEL, MODELS, validModel, validKey, buildRequest, readReply, readJsonBlock,
    KINDS, GENRES, kindLabel, kindIcon, PLAN_SYSTEM, normPlan, planUserMessage, parsePlanReply,
    dayDate, addDays, localDate, localTime, pickDay, toMin, nowIndex, itemKey, compare, diffLabel,
    project, mapUrl, routeUrl, readExif,
    BLOG_SYSTEM, newRecords, blogContent, parseBlogReply, esc, blogHtml, exportHtml,
    tripDate, sortTrips, searchTrips, tripText, PRICES, costOf, usd, newId
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CL_TRAVEL = api;
})(typeof window !== "undefined" ? window : globalThis);
