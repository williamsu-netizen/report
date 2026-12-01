/* V42.8：雲端（Firebase）存取。登入用 Email＋密碼；資料放在 Firestore。
 * - 設定（班表、人員有效期間、事件、班表待確認月份）：v42_settings/{key}，內容存成 JSON 文字。
 * - 電話資料：依月份切塊，v42_call_chunks/{月份}_{序號}；目錄在 v42_meta/calls。
 *   存的時候拿掉 shift／shiftSource（讀回來時依班表重算），所以改班表不用重寫電話資料。
 * 沒有載入 Firebase（離線、直接開檔案）時 available() 是 false，系統照舊只在本機使用。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.CloudStore = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const CONFIG = {
    apiKey: "AIzaSyCAgwkGMvOUHD6phhPelyUdBGY0Ad1jdD0",
    authDomain: "office-e266d.firebaseapp.com",
    projectId: "office-e266d",
    storageBucket: "office-e266d.firebasestorage.app",
    messagingSenderId: "16014909954",
    appId: "1:16014909954:web:1c064a871ed00fb33e3d1b",
  };
  const SETTINGS = "v42_settings", CHUNKS = "v42_call_chunks", META = "v42_meta";
  const CHUNK_BYTES = 600000; // Firestore 每份文件上限約 1MB，留一半當安全範圍

  // ── 純計算（可在 node 測試）────────────────────────────────────────────
  function stripRow(row) {
    const out = {};
    Object.keys(row || {}).forEach(function (k) { if (k !== "shift" && k !== "shiftSource") out[k] = row[k]; });
    return out;
  }
  function byteLength(text) {
    let n = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      n += c < 0x80 ? 1 : c < 0x800 ? 2 : (c >= 0xd800 && c <= 0xdbff) ? (i++, 4) : 3;
    }
    return n;
  }
  function hashText(text) { // FNV-1a，只用來判斷「這個月有沒有變」
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16) + ":" + text.length;
  }
  // rows → { "2026-08": { hash, count, chunks: ["[...]", "[...]"] } }
  function packByMonth(rows, chunkBytes) {
    const limit = chunkBytes || CHUNK_BYTES;
    const groups = Object.create(null); // 沒有原型，月份叫 toString 之類的名字也不會出事（V42.8.22）
    (rows || []).forEach(function (r) { const m = r.monthKey || "unknown"; (groups[m] = groups[m] || []).push(stripRow(r)); });
    const out = Object.create(null);
    Object.keys(groups).sort().forEach(function (m) {
      const chunks = [];
      let cur = [], size = 2;
      groups[m].forEach(function (r) {
        const t = JSON.stringify(r), b = byteLength(t) + 1;
        if (cur.length && size + b > limit) { chunks.push("[" + cur.join(",") + "]"); cur = []; size = 2; }
        cur.push(t); size += b;
      });
      if (cur.length) chunks.push("[" + cur.join(",") + "]");
      out[m] = { hash: hashText(chunks.join("|")), count: groups[m].length, chunks: chunks };
    });
    return out;
  }
  // V42.8.12～14：把雲端讀回來的切塊依目錄組回電話資料，並檢查完整性。
  // months＝目錄 { "2026-08": { hash, chunks: 3, count: 12000 } }；docs＝讀回來的切塊 [{ month, index, data }]
  // 回傳 { rows, problems }；只要有 problems，呼叫的人就不該使用 rows。
  // 檢查順序：目錄本身是物件 → 每個月的目錄格式（切塊數、指紋、筆數都要有）→ 切塊齊全 → 內容指紋（hash）
  //           → 內容是清單、每一筆是物件 → 筆數。
  function isPlainObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function assembleCalls(months, docs) {
    if (!isPlainObject(months)) return { rows: [], problems: [{ month: "（目錄）", reason: "目錄格式不對（沒有月份清單）" }] };
    const meta = months;
    const parts = Object.create(null); // 沒有原型，月份叫 toString 之類的名字也不會出事
    (docs || []).forEach(function (d) {
      if (!d || typeof d.month !== "string" || !hasOwn(meta, d.month) || !isPlainObject(meta[d.month])) return; // 目錄沒有的舊月份
      if (!Number.isInteger(d.index) || d.index < 0 || d.index >= meta[d.month].chunks) return; // 舊的、沒用到的切塊
      (parts[d.month] = parts[d.month] || [])[d.index] = d.data;
    });
    const rows = [], problems = [];
    Object.keys(meta).sort().forEach(function (m) {
      const entry = meta[m];
      if (!isPlainObject(entry) || !Number.isInteger(entry.chunks) || entry.chunks < 1 ||
          typeof entry.hash !== "string" || !entry.hash || !Number.isInteger(entry.count) || entry.count < 0) {
        problems.push({ month: m, reason: "目錄格式不對（缺少切塊數、內容指紋或筆數）" });
        return;
      }
      const need = entry.chunks;
      const have = parts[m] || [];
      const missing = [];
      for (let i = 0; i < need; i++) if (typeof have[i] !== "string") missing.push(i);
      if (missing.length) { problems.push({ month: m, reason: "目錄有 " + need + " 塊，缺第 " + missing.join("、") + " 塊" }); return; }
      if (hashText(have.slice(0, need).join("|")) !== entry.hash) {
        problems.push({ month: m, reason: "內容和目錄的指紋對不上（資料可能被改過或存到一半）" });
        return;
      }
      const monthRows = [];
      let bad = "";
      for (let i = 0; i < need && !bad; i++) {
        let parsed;
        try { parsed = JSON.parse(have[i]); } catch (e) { bad = "資料內容讀不懂"; break; }
        if (!Array.isArray(parsed)) { bad = "資料內容不是清單"; break; }
        for (let j = 0; j < parsed.length; j++) {
          if (!isPlainObject(parsed[j])) { bad = "資料內容格式不對（有一筆不是電話紀錄）"; break; }
          monthRows.push(parsed[j]);
        }
      }
      if (bad) { problems.push({ month: m, reason: bad }); return; }
      if (monthRows.length !== entry.count) { problems.push({ month: m, reason: "目錄記 " + entry.count + " 筆，實際讀到 " + monthRows.length + " 筆" }); return; }
      for (let k = 0; k < monthRows.length; k++) rows.push(monthRows[k]);
    });
    return { rows: rows, problems: problems };
  }
  // 比對目前資料與雲端目錄：哪些月份要寫、哪些月份要刪
  function planCallSync(packed, metaMonths) {
    const old = metaMonths || {};
    const write = Object.keys(packed).filter(function (m) { return !hasOwn(old, m) || !old[m] || old[m].hash !== packed[m].hash; });
    const remove = Object.keys(old).filter(function (m) { return !hasOwn(packed, m); });
    return { write: write, remove: remove };
  }

  // ── Firebase ────────────────────────────────────────────────────────────
  let auth = null, db = null, loadBlocked = true, epoch = 0, loadedUid = null, pendingUid = null; // loadBlocked／epoch：存檔鎖與世代，見 loadCalls
  function available() { return typeof window !== "undefined" && !!window.firebase && typeof window.firebase.initializeApp === "function"; }
  function init() {
    if (db) return true;
    if (!available()) return false;
    const fb = window.firebase;
    const app = fb.apps.length ? fb.app() : fb.initializeApp(CONFIG);
    auth = app.auth();
    db = app.firestore();
    return true;
  }
  function onAuth(callback) {
    if (!init()) { callback(null); return function () {}; }
    // 登出（含別的分頁登出）、或登入的人換了：馬上鎖住存檔，不用等畫面層通知
    return auth.onAuthStateChanged(function (user) {
      const known = loadedUid || pendingUid; // 已載入完成的人，或正在載入中的人（V42.8.22：載入途中換帳號也要鎖）
      if (!user || (known && user.uid !== known)) lockSaves();
      callback(user);
    });
  }
  function signIn(email, password) { init(); lockSaves(); return auth.signInWithEmailAndPassword(String(email || "").trim(), password); }
  function signOut() { lockSaves(); return init() ? auth.signOut() : Promise.resolve(); }
  function stamp() { return { updatedAt: window.firebase.firestore.FieldValue.serverTimestamp(), updatedBy: (auth.currentUser && auth.currentUser.email) || "" }; }

  async function loadSettings() {
    init();
    const snap = await db.collection(SETTINGS).get();
    const out = {};
    snap.forEach(function (doc) { try { out[doc.id] = JSON.parse(doc.data().json); } catch (e) { } });
    return out;
  }
  function saveSetting(key, value) {
    init();
    return db.collection(SETTINGS).doc(key).set(Object.assign({ json: JSON.stringify(value == null ? null : value) }, stamp()));
  }

  let lastMeta = null; // 最近一次「驗證通過」讀到／寫入的雲端目錄
  // V42.8.13／14：存檔鎖。還沒成功載入、載入發現資料不完整、已登出或登入的人換了，都是 loadBlocked＝true，
  // saveCalls 一律拒絕；只有「最新一次」loadCalls 完整驗證通過才會解開。
  // epoch（世代）：每次載入、登入、登出、登入狀態改變都 +1；較舊的載入就算晚一步讀完，也不能解鎖。
  function lockSaves() { epoch++; loadBlocked = true; lastMeta = null; loadedUid = null; pendingUid = null; }
  function superseded() {
    const e = new Error("這次載入已被取消（登入狀態改變，或有另一次載入取代了它），為避免誤存資料，沒有解鎖存檔。請重新整理頁面。");
    e.code = "cloud-load-superseded";
    return e;
  }
  function saveSuperseded() {
    const e = new Error("存檔途中登入狀態改變（登出、換帳號，或重新載入了資料），為避免寫入錯誤的資料，已中止存檔，沒有更新雲端目錄。請重新整理頁面，確認雲端資料後再存一次。");
    e.code = "cloud-save-superseded";
    return e;
  }
  // 目錄 months 的比對用字串：不受欄位順序影響；目錄文件不存在、格式不對也各有固定寫法
  function monthsSignature(exists, months) {
    if (!exists) return "none";
    if (!isPlainObject(months)) return "bad:" + String(JSON.stringify(months));
    return Object.keys(months).sort().map(function (m) {
      const e = months[m];
      return JSON.stringify(isPlainObject(e) ? [m, e.hash, e.count, e.chunks] : [m, e]);
    }).join("|");
  }
  async function loadCalls(options) {
    init();
    const opt = options || {};
    const attemptsWanted = Math.floor(Number(opt.attempts));
    const attempts = Number.isFinite(attemptsWanted) && attemptsWanted >= 1 ? attemptsWanted : 3; // 沒給、或給了不合理的數字（負數、0、非數字、無限大）就用預設 3 輪
    const waitMs = typeof opt.retryWaitMs === "number" && Number.isFinite(opt.retryWaitMs) && opt.retryWaitMs >= 0 ? opt.retryWaitMs : 1500;
    const myEpoch = ++epoch;
    loadBlocked = true;
    lastMeta = null;
    loadedUid = null;
    const uid = auth && auth.currentUser ? auth.currentUser.uid : null;
    pendingUid = uid;
    let last = null;
    for (let n = 1; n <= attempts; n++) {
      if (myEpoch !== epoch) throw superseded();
      const metaDoc = await db.collection(META).doc("calls").get();
      const meta = metaDoc.exists ? metaDoc.data() : { months: {}, fileNames: [] };
      const snap = await db.collection(CHUNKS).get();
      const docs = [];
      snap.forEach(function (doc) { docs.push(doc.data()); });
      // 讀完切塊再讀一次目錄：如果中間有人存檔（目錄變了），這次讀到的是新舊混合，要重讀。
      const metaDoc2 = await db.collection(META).doc("calls").get();
      const stable = monthsSignature(metaDoc2.exists, metaDoc2.exists ? (metaDoc2.data() || {}).months : undefined) ===
        monthsSignature(metaDoc.exists, meta ? meta.months : undefined);
      // 目錄文件存在時，months 要原樣交給檢查（缺了、不是物件都算問題）；文件不存在才當成「還沒有資料」。
      const result = assembleCalls(metaDoc.exists ? (meta || {}).months : {}, docs);
      if (!metaDoc.exists && docs.length) result.problems.push({ month: "（目錄）", reason: "找不到目錄文件，但雲端有 " + docs.length + " 份電話資料切塊" });
      if (myEpoch !== epoch) throw superseded();
      if (stable && !result.problems.length) {
        const nowUid = auth && auth.currentUser ? auth.currentUser.uid : null;
        if (nowUid !== uid) throw superseded(); // 載入途中登入的人換了，這份資料不能拿來解鎖
        pendingUid = null;
        lastMeta = meta;
        loadedUid = uid;
        loadBlocked = false;
        return { rows: result.rows, fileNames: meta.fileNames || [], updatedAt: meta.updatedAt || null, updatedBy: meta.updatedBy || "" };
      }
      last = { stable: stable, problems: result.problems };
      if (n < attempts && waitMs > 0) await new Promise(function (resolve) { setTimeout(resolve, waitMs); });
    }
    if (myEpoch === epoch) pendingUid = null;
    const detail = last.problems.map(function (p) { return p.month + "（" + p.reason + "）"; }).join("、");
    let err;
    if (!last.stable) {
      err = new Error("讀取期間雲端資料一直在變動（可能有人正在同步），為避免讀到新舊混合的資料，已停止載入。請等幾分鐘再按「再試一次」。" + (detail ? "最後一次檢查也發現問題的月份：" + detail + "。" : ""));
      err.code = "cloud-unstable";
    } else {
      err = new Error("雲端資料不完整，已停止載入，避免報表少算。有問題的月份：" + detail + "。如果剛好有同事在同步，請等幾分鐘再按「再試一次」；仍然失敗請通知負責人檢查雲端資料，這段期間請先不要匯入或同步。");
      err.code = "cloud-incomplete";
    }
    err.problems = last.problems;
    throw err;
  }
  // 把目前全部資料存上雲端：只寫有變動的月份，刪掉已經不在的月份。
  // force＝true（手動同步）：每個月份都重寫一次，不管有沒有變動。
  // V42.8.22：①存檔途中如果登出、換帳號、或有新的載入取代了目前狀態，每次寫入前都會中止（不再把舊存檔寫完）；
  //           ②「刪除不再需要的舊切塊／舊月份」改到目錄更新「之後」才做：讀取時本來就會忽略目錄以外的切塊，
  //             所以清理失敗不會弄壞資料；以前是先刪、最後才更新目錄，中途斷線目錄就會指向已被刪掉的月份而鎖死。
  //           （仍然沒做：兩個人同時存檔時的版本比對；覆蓋「既有月份」的切塊仍是原地覆蓋，詳見 VERSION_HISTORY）
  async function saveCalls(rows, fileNames, force) {
    init();
    if (loadBlocked) {
      const blocked = new Error("雲端資料還沒有成功載入，或載入時發現資料不完整，為避免用殘缺資料覆蓋雲端，已拒絕存檔。請先重新整理頁面，讓系統重新從雲端載入資料。");
      blocked.code = "cloud-write-blocked";
      throw blocked;
    }
    const myEpoch = epoch;
    const uid = loadedUid;
    const guard = function () {
      const nowUid = auth && auth.currentUser ? auth.currentUser.uid : null;
      if (loadBlocked || myEpoch !== epoch || nowUid !== uid) throw saveSuperseded();
    };
    if (!lastMeta) {
      const metaDoc = await db.collection(META).doc("calls").get();
      guard();
      lastMeta = metaDoc.exists ? metaDoc.data() : { months: {}, fileNames: [] };
    }
    const packed = packByMonth(rows);
    const oldMonths = isPlainObject(lastMeta.months) ? lastMeta.months : {};
    const plan = planCallSync(packed, force ? {} : oldMonths);
    if (force) plan.remove = Object.keys(oldMonths).filter(function (m) { return !hasOwn(packed, m); });
    for (const m of plan.write) {
      guard();
      const batch = db.batch();
      packed[m].chunks.forEach(function (text, i) { batch.set(db.collection(CHUNKS).doc(m + "_" + i), { month: m, index: i, data: text }); });
      await batch.commit();
    }
    guard();
    const months = {};
    Object.keys(packed).forEach(function (m) { months[m] = { hash: packed[m].hash, count: packed[m].count, chunks: packed[m].chunks.length }; });
    const meta = Object.assign({ months: months, fileNames: fileNames || [], total: (rows || []).length }, stamp());
    await db.collection(META).doc("calls").set(meta);
    if (!loadBlocked && myEpoch === epoch) lastMeta = { months: months, fileNames: fileNames || [] };
    // 目錄已更新，才清理不再需要的舊切塊；清理失敗不影響這次存檔（讀取時會忽略目錄以外的切塊）
    let cleanupFailed = false;
    try {
      const oldChunkCount = function (m) { return oldMonths[m] && Number.isInteger(oldMonths[m].chunks) ? oldMonths[m].chunks : 0; };
      for (const m of plan.write) {
        const from = packed[m].chunks.length, to = oldChunkCount(m);
        if (to > from) {
          const batch = db.batch();
          for (let i = from; i < to; i++) batch.delete(db.collection(CHUNKS).doc(m + "_" + i));
          await batch.commit();
        }
      }
      for (const m of plan.remove) {
        const n = oldChunkCount(m);
        if (n > 0) {
          const batch = db.batch();
          for (let i = 0; i < n; i++) batch.delete(db.collection(CHUNKS).doc(m + "_" + i));
          await batch.commit();
        }
      }
    } catch (e) {
      cleanupFailed = true;
      if (typeof console !== "undefined" && console.warn) console.warn("雲端舊切塊清理失敗（不影響資料，之後會再處理）", e);
    }
    return { written: plan.write.length, removed: plan.remove.length, cleanupFailed: cleanupFailed };
  }

  // 雲端目前的狀況（只讀目錄，不讀電話資料）：共幾筆、幾個月、最後更新時間
  async function cloudSummary() {
    init();
    const doc = await db.collection(META).doc("calls").get();
    if (!doc.exists) return { total: 0, months: 0, updatedAt: null };
    const d = doc.data() || {};
    const months = isPlainObject(d.months) ? d.months : {}; // 壞掉的目錄不會讓摘要當掉（V42.8.22）
    const total = Object.keys(months).reduce(function (n, m) { const e = months[m]; return n + (isPlainObject(e) && Number.isFinite(e.count) ? e.count : 0); }, 0);
    return { total: total, months: Object.keys(months).length, updatedAt: d.updatedAt && d.updatedAt.toDate ? d.updatedAt.toDate() : null };
  }

  function errorText(e) {
    const code = (e && e.code) || "";
    if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found" || code === "auth/invalid-login-credentials") return "Email 或密碼不對，請再確認一次。";
    if (code === "auth/invalid-email") return "Email 格式不對。";
    if (code === "auth/too-many-requests") return "錯太多次了，請過幾分鐘再試。";
    if (code === "auth/network-request-failed" || code === "unavailable") return "連不上網路，請確認網路後再試。";
    if (code === "cloud-incomplete" || code === "cloud-unstable" || code === "cloud-write-blocked" || code === "cloud-load-superseded" || code === "cloud-save-superseded") return e.message;
    if (code === "permission-denied") return "這個帳號沒有權限讀寫雲端資料（請確認 Firebase 的門鎖規則有這個 Email）。";
    return "發生錯誤：" + ((e && e.message) || code || "未知錯誤");
  }

  return { available, onAuth, signIn, signOut, loadSettings, saveSetting, loadCalls, saveCalls, cloudSummary, errorText, stripRow, byteLength, hashText, packByMonth, planCallSync, assembleCalls };
});
