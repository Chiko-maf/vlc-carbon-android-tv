(() => {
  "use strict";

  const Native = window.CarbonNative || null;
  const MAX_SERVERS = 5;
  const CLIENT_HEADER = 'MediaBrowser Client="VLC Carbon TV", Device="Android TV", DeviceId="vlc-carbon-tv-01", Version="1.0.0"';

  const state = {
    view: "view-servers",
    history: [],
    servers: loadJson("vlc_tv_servers", []),
    activeServer: null,
    settings: loadJson("vlc_tv_settings", { overscan: 3, skipper: true, autoNext: true }),
    focusedEl: null,
    pendingReqs: new Map(),
    qcTimer: null,
    qcSecret: null,
    qcServerUrl: null,
    qcDisplayName: "",
    renameTargetId: null,
    detailItem: null,
    detailSeasons: [],
    detailEpisodes: [],
    player: {
      active: false,
      item: null,
      queue: [],
      queueIdx: -1,
      timeMs: 0,
      durationMs: 0,
      isPlaying: false,
      hudVisible: true,
      hudTimer: null,
      segments: [],
      activeSegment: null,
      lastSkipAt: 0,
      lastReportAt: 0,
      tracks: { audio: [], subtitles: [], currentAudio: -1, currentSubtitle: -1 },
      upNextShown: false,
      upNextTimer: null,
      upNextSec: 10
    }
  };

  function loadJson(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
  }
  function saveJson(key, val) {
    localStorage.setItem(key, JSON.stringify(val));
  }
  function uid() {
    return "req_" + Math.random().toString(36).slice(2, 10) + "_" + Date.now();
  }
  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 2800);
  }

  /* ================= NON-BLOCKING NATIVE FETCH ================= */
  function nativeFetch(url, opts = {}) {
    return new Promise((resolve, reject) => {
      const id = uid();
      const method = (opts.method || "GET").toUpperCase();
      const headers = Object.assign({ "Accept": "application/json" }, opts.headers || {});
      const body = opts.body ? (typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body)) : null;
      if (body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";

      if (Native && Native.nativeFetch) {
        state.pendingReqs.set(id, { resolve, reject });
        Native.nativeFetch(id, method, url, JSON.stringify(headers), body);
      } else {
        fetch(url, { method, headers, body })
          .then(async r => ({ ok: r.ok, status: r.status, body: await r.text() }))
          .then(resolve).catch(reject);
      }
    });
  }

  window.__onNativeFetch = (reqId, res) => {
    const p = state.pendingReqs.get(reqId);
    if (!p) return;
    state.pendingReqs.delete(reqId);
    if (res.error) p.reject(new Error(res.error));
    else p.resolve(res);
  };

  function cancelAllPending() {
    for (const [id, p] of state.pendingReqs.entries()) {
      if (Native && Native.cancelRequest) Native.cancelRequest(id);
      p.reject(new Error("Cancelled"));
    }
    state.pendingReqs.clear();
  }

  function jfHeaders(token) {
    const h = { "X-Emby-Authorization": CLIENT_HEADER };
    if (token) h["X-Emby-Token"] = token;
    return h;
  }

  async function jfApi(server, path, opts = {}) {
    const url = server.url.replace(/\/+$/, "") + path;
    const res = await nativeFetch(url, {
      method: opts.method || "GET",
      headers: Object.assign(jfHeaders(server.token), opts.headers || {}),
      body: opts.body
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.body ? JSON.parse(res.body) : {};
  }

  /* ================= VIEW NAVIGATION ================= */
  function showView(id, pushHistory = true) {
    if (state.view === "view-qr-pair" && id !== "view-qr-pair") {
      if (Native && Native.stopPairingServer) Native.stopPairingServer();
    }
    if (state.view === "view-quick-connect" && id !== "view-quick-connect") {
      stopQuickConnectPoll();
    }
    if (pushHistory && state.view && state.view !== id && state.view !== "view-player") {
      state.history.push(state.view);
    }
    document.querySelectorAll(".view").forEach(v => v.classList.remove("active"));
    const target = document.getElementById(id);
    if (target) target.classList.add("active");
    state.view = id;
    document.getElementById("app").classList.toggle("playing-mode", id === "view-player");
    requestAnimationFrame(() => focusFirstInActive());
  }

  function goBack() {
    cancelAllPending();
    const openModal = document.querySelector(".modal:not(.hidden)");
    if (openModal) {
      closeModals();
      return;
    }
    if (state.view === "view-player") {
      stopPlayer();
      return;
    }
    if (state.history.length > 0) {
      const prev = state.history.pop();
      showView(prev, false);
    } else if (state.view !== "view-servers") {
      showView("view-servers", false);
    } else if (Native && Native.exitApp) {
      Native.exitApp();
    }
  }

  /* ================= 10-FOOT SPATIAL D-PAD ENGINE ================= */
  function getFocusScope() {
    const modal = document.querySelector(".modal:not(.hidden)");
    if (modal) return modal;
    return document.getElementById(state.view) || document.body;
  }

  function getFocusableList() {
    const scope = getFocusScope();
    return Array.from(scope.querySelectorAll(".focusable")).filter(el => {
      if (el.classList.contains("hidden") || el.closest(".hidden")) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
  }

  function setFocus(el) {
    if (!el) return;
    if (state.focusedEl) state.focusedEl.classList.remove("tv-focused");
    state.focusedEl = el;
    el.classList.add("tv-focused");
    // Smooth centered scrolling inside rows and vertical scroll containers
    el.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
  }

  function focusFirstInActive() {
    const list = getFocusableList();
    if (list.length) setFocus(list[0]);
  }

  function moveFocus(dir) {
    const list = getFocusableList();
    if (!list.length) return;
    const cur = state.focusedEl && list.includes(state.focusedEl) ? state.focusedEl : list[0];
    if (cur !== state.focusedEl) { setFocus(cur); return; }

    const cr = cur.getBoundingClientRect();
    const cx = cr.left + cr.width / 2;
    const cy = cr.top + cr.height / 2;

    let best = null;
    let bestScore = Infinity;

    for (const el of list) {
      if (el === cur) continue;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const dx = x - cx;
      const dy = y - cy;

      let primary = 0, secondary = 0;
      if (dir === "RIGHT" && dx > 8) { primary = dx; secondary = Math.abs(dy); }
      else if (dir === "LEFT" && dx < -8) { primary = -dx; secondary = Math.abs(dy); }
      else if (dir === "DOWN" && dy > 8) { primary = dy; secondary = Math.abs(dx); }
      else if (dir === "UP" && dy < -8) { primary = -dy; secondary = Math.abs(dx); }
      else continue;

      const score = primary + secondary * 2.4;
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }
    if (best) setFocus(best);
  }

  // Input focus bridging for Android TV IME keyboard
  document.addEventListener("focusin", e => {
    if (e.target && e.target.tagName === "INPUT" && Native && Native.setInputFocused) {
      Native.setInputFocused(true);
    }
  });
  document.addEventListener("focusout", e => {
    if (e.target && e.target.tagName === "INPUT" && Native && Native.setInputFocused) {
      Native.setInputFocused(false);
    }
  });

  window.__onTvKey = (key) => {
    if (document.activeElement && document.activeElement.tagName === "INPUT" && key === "BACK") {
      document.activeElement.blur();
      if (Native && Native.setInputFocused) Native.setInputFocused(false);
      return;
    }

    if (state.view === "view-player") {
      handlePlayerKey(key);
      return;
    }

    if (key === "UP" || key === "DOWN" || key === "LEFT" || key === "RIGHT") {
      moveFocus(key);
    } else if (key === "SELECT") {
      if (state.focusedEl) {
        if (state.focusedEl.tagName === "INPUT") {
          state.focusedEl.focus();
        } else {
          state.focusedEl.click();
        }
      }
    } else if (key === "BACK") {
      goBack();
    }
  };

  // Desktop keyboard fallback for testing in browser
  window.addEventListener("keydown", e => {
    if (Native) return;
    const map = { ArrowUp: "UP", ArrowDown: "DOWN", ArrowLeft: "LEFT", ArrowRight: "RIGHT", Enter: "SELECT", Escape: "BACK" };
    if (map[e.key]) { e.preventDefault(); window.__onTvKey(map[e.key]); }
  });

  /* ================= SAVED SERVERS (MAX 5, RENAME/DELETE) ================= */
  function renderServers() {
    const grid = document.getElementById("server-list");
    grid.innerHTML = "";
    if (!state.servers.length) {
      grid.innerHTML = `<div class="subtitle" style="grid-column:1/-1;text-align:center;">No saved servers yet. Click "+ Add Server" below.</div>`;
    } else {
      state.servers.forEach(srv => {
        const card = document.createElement("div");
        card.className = "server-card";
        card.innerHTML = `
          <div class="server-card-title">${escapeHtml(srv.name || "Jellyfin Server")}</div>
          <div class="server-card-url">${escapeHtml(srv.url)}</div>
          <div class="server-card-url">User: ${escapeHtml(srv.username || "Quick Connect")}</div>
          <div class="server-card-actions">
            <button class="btn primary small focusable" data-action="connect-server" data-id="${srv.id}">Connect</button>
            <button class="btn ghost small focusable" data-action="rename-server" data-id="${srv.id}">Rename</button>
            <button class="btn ghost small focusable" data-action="delete-server" data-id="${srv.id}">Delete</button>
          </div>`;
        grid.appendChild(card);
      });
    }
    const addBtn = document.getElementById("btn-add-server");
    addBtn.textContent = state.servers.length >= MAX_SERVERS
      ? `Max ${MAX_SERVERS} Servers Saved (Delete one to add)`
      : `+ Add Server (${state.servers.length}/${MAX_SERVERS})`;
  }

  function saveServerRecord(rec) {
    const idx = state.servers.findIndex(s => s.url === rec.url && s.userId === rec.userId);
    if (idx >= 0) {
      state.servers[idx] = Object.assign(state.servers[idx], rec);
    } else {
      if (state.servers.length >= MAX_SERVERS) state.servers.pop();
      state.servers.unshift(rec);
    }
    saveJson("vlc_tv_servers", state.servers);
    renderServers();
  }

  function connectToServer(srv) {
    state.activeServer = srv;
    document.getElementById("active-server-title").textContent = srv.name || "VLC Carbon";
    state.history = ["view-servers"];
    showView("view-home", false);
    loadHomeLibrary();
  }

  /* ================= OPTION 3: QR PAIRING + QUICK CONNECT + MANUAL ================= */
  function openQrPairing() {
    showView("view-qr-pair");
    const box = document.getElementById("qr-pair-box");
    const urlEl = document.getElementById("qr-pair-url");
    const stEl = document.getElementById("qr-pair-status");
    stEl.textContent = "Waiting for phone...";

    if (Native && Native.startPairingServer) {
      const info = JSON.parse(Native.startPairingServer());
      if (info.error) {
        urlEl.textContent = info.error;
        box.innerHTML = "";
        return;
      }
      urlEl.textContent = info.url;
      box.innerHTML = window.CarbonQR.toSvg(info.url, { margin: 3 });
    } else {
      const demo = "http://192.168.1.50:8765/?t=preview000000";
      urlEl.textContent = demo;
      box.innerHTML = window.CarbonQR.toSvg(demo, { margin: 3 });
    }
  }

  window.__onTvPairPayload = async (payload) => {
    if (Native && Native.stopPairingServer) Native.stopPairingServer();
    const url = (payload.url || "").trim().replace(/\/+$/, "");
    const name = (payload.name || "").trim();
    if (!url) return;

    if (payload.mode === "quickconnect") {
      showToast("Phone launched Quick Connect!");
      openQuickConnect(url, name);
      return;
    }

    const stEl = document.getElementById("qr-pair-status");
    if (stEl) stEl.textContent = "Authenticating with Jellyfin...";
    try {
      const srv = await authenticatePassword(url, payload.username || "", payload.password || "", name);
      saveServerRecord(srv);
      showToast("Signed in via phone!");
      connectToServer(srv);
    } catch (e) {
      if (stEl) stEl.textContent = "Login failed: " + e.message;
      showToast("Login failed: " + e.message);
    }
  };

  async function authenticatePassword(url, username, password, customName) {
    const res = await nativeFetch(url + "/Users/AuthenticateByName", {
      method: "POST",
      headers: jfHeaders(null),
      body: { Username: username, Pw: password || "" }
    });
    if (!res.ok) throw new Error("Invalid credentials or unreachable server");
    const data = JSON.parse(res.body);
    return {
      id: "srv_" + Date.now(),
      name: customName || data.ServerId?.slice(0, 8) || new URL(url).hostname,
      url,
      token: data.AccessToken,
      userId: data.User.Id,
      username: data.User.Name
    };
  }

  /* Quick Connect + UDP 7359 Discovery */
  function openQuickConnect(presetUrl = "", presetName = "") {
    showView("view-quick-connect");
    stopQuickConnectPoll();
    state.qcDisplayName = presetName;
    if (presetUrl) {
      startQuickConnectSession(presetUrl, presetName);
    } else {
      document.getElementById("qc-discover-panel").classList.remove("hidden");
      document.getElementById("qc-code-panel").classList.add("hidden");
      runUdpDiscovery();
    }
  }

  function runUdpDiscovery() {
    const list = document.getElementById("qc-discovered-list");
    list.innerHTML = `<div class="subtitle">Scanning LAN (UDP 7359)...</div>`;
    if (Native && Native.discoverServers) {
      const id = uid();
      state.pendingReqs.set(id, { resolve: () => {}, reject: () => {} });
      Native.discoverServers(id);
    } else {
      list.innerHTML = `<div class="subtitle">Enter your server URL below to test Quick Connect.</div>`;
    }
  }

  window.__onDiscoveryResult = (reqId, servers) => {
    state.pendingReqs.delete(reqId);
    const list = document.getElementById("qc-discovered-list");
    list.innerHTML = "";
    if (!servers || !servers.length) {
      list.innerHTML = `<div class="subtitle">No LAN servers replied to UDP 7359. Enter your server URL below.</div>`;
      return;
    }
    servers.forEach(s => {
      const card = document.createElement("div");
      card.className = "server-card focusable";
      card.dataset.action = "qc-pick-server";
      card.dataset.url = s.url;
      card.dataset.name = s.name;
      card.innerHTML = `<div class="server-card-title">${escapeHtml(s.name)}</div><div class="server-card-url">${escapeHtml(s.url)}</div>`;
      list.appendChild(card);
    });
    focusFirstInActive();
  };

  async function startQuickConnectSession(rawUrl, displayName) {
    const url = rawUrl.trim().replace(/\/+$/, "");
    if (!url) return;
    document.getElementById("qc-discover-panel").classList.add("hidden");
    document.getElementById("qc-code-panel").classList.remove("hidden");
    document.getElementById("qc-server-label").textContent = `Server: ${displayName || url}`;
    document.getElementById("qc-code-display").textContent = "......";
    document.getElementById("qc-status").textContent = "Requesting Quick Connect code...";

    try {
      const res = await nativeFetch(url + "/QuickConnect/Initiate", {
        method: "POST",
        headers: jfHeaders(null)
      });
      if (!res.ok) throw new Error("Quick Connect may be disabled on this server");
      const data = JSON.parse(res.body);
      state.qcSecret = data.Secret;
      state.qcServerUrl = url;
      document.getElementById("qc-code-display").textContent = data.Code;
      document.getElementById("qc-status").textContent = "Waiting for approval...";
      const approveUrl = url + "/web/index.html#!/quickconnect";
      document.getElementById("qc-qr-box").innerHTML = window.CarbonQR.toSvg(approveUrl, { margin: 3 });

      stopQuickConnectPoll();
      state.qcTimer = setInterval(pollQuickConnect, 2500);
    } catch (e) {
      document.getElementById("qc-status").textContent = "Error: " + e.message;
    }
  }

  function stopQuickConnectPoll() {
    if (state.qcTimer) clearInterval(state.qcTimer);
    state.qcTimer = null;
  }

  async function pollQuickConnect() {
    if (!state.qcSecret || !state.qcServerUrl) return;
    try {
      const res = await nativeFetch(
        `${state.qcServerUrl}/QuickConnect/Connect?secret=${encodeURIComponent(state.qcSecret)}`,
        { headers: jfHeaders(null) }
      );
      if (!res.ok) return;
      const data = JSON.parse(res.body);
      if (data.Authenticated) {
        stopQuickConnectPoll();
        document.getElementById("qc-status").textContent = "Approved! Signing in...";
        const authRes = await nativeFetch(`${state.qcServerUrl}/Users/AuthenticateWithQuickConnect`, {
          method: "POST",
          headers: jfHeaders(null),
          body: { Secret: state.qcSecret }
        });
        if (!authRes.ok) throw new Error("Quick Connect exchange failed");
        const auth = JSON.parse(authRes.body);
        const srv = {
          id: "srv_" + Date.now(),
          name: state.qcDisplayName || new URL(state.qcServerUrl).hostname,
          url: state.qcServerUrl,
          token: auth.AccessToken,
          userId: auth.User.Id,
          username: auth.User.Name
        };
        saveServerRecord(srv);
        showToast("Quick Connect approved!");
        connectToServer(srv);
      }
    } catch {
      // ignore transient poll ticks
    }
  }

  /* ================= LIBRARY BROWSING ================= */
  function imgUrl(item, type = "Primary", maxW = 400) {
    const s = state.activeServer;
    const id = (type === "Backdrop" && item.ParentBackdropItemId) ? item.ParentBackdropItemId : item.Id;
    return `${s.url}/Items/${id}/Images/${type}?maxWidth=${maxW}&quality=85&api_key=${encodeURIComponent(s.token)}`;
  }

  async function loadHomeLibrary() {
    const container = document.getElementById("home-rows");
    const loading = document.getElementById("home-loading");
    container.innerHTML = "";
    loading.classList.remove("hidden");
    const s = state.activeServer;

    try {
      const [resume, nextUp, views] = await Promise.all([
        jfApi(s, `/Users/${s.userId}/Items/Resume?Limit=12&MediaTypes=Video&Fields=Overview`),
        jfApi(s, `/Shows/NextUp?UserId=${s.userId}&Limit=12&Fields=Overview`),
        jfApi(s, `/Users/${s.userId}/Views`)
      ]);

      loading.classList.add("hidden");
      if (resume.Items && resume.Items.length) appendRow(container, "Continue Watching", resume.Items, true);
      if (nextUp.Items && nextUp.Items.length) appendRow(container, "Next Up", nextUp.Items, true);

      const libs = (views.Items || []).filter(v => ["movies", "tvshows", "boxsets", ""].includes((v.CollectionType || "").toLowerCase()));
      for (const lib of libs.slice(0, 6)) {
        const latest = await jfApi(s, `/Users/${s.userId}/Items/Latest?ParentId=${lib.Id}&Limit=16&Fields=Overview`);
        if (latest && latest.length) appendRow(container, lib.Name, latest, false);
      }
      focusFirstInActive();
    } catch (e) {
      if (e.message !== "Cancelled") {
        loading.textContent = "Failed to load library: " + e.message;
      }
    }
  }

  function appendRow(container, title, items, wide) {
    const row = document.createElement("div");
    row.className = "media-row";
    row.innerHTML = `<div class="row-title">${escapeHtml(title)}</div><div class="row-track"></div>`;
    const track = row.querySelector(".row-track");
    items.forEach(item => track.appendChild(buildPosterCard(item, wide)));
    container.appendChild(row);
  }

  function buildPosterCard(item, wide) {
    const card = document.createElement("div");
    card.className = "poster-card focusable" + (wide ? " wide" : "");
    card.dataset.action = "open-item";
    card._item = item;
    const pct = item.UserData && item.UserData.PlayedPercentage ? Math.min(100, item.UserData.PlayedPercentage) : 0;
    const sub = item.SeriesName
      ? `${item.SeriesName} · S${item.ParentIndexNumber || 1}E${item.IndexNumber || 1}`
      : (item.ProductionYear || item.Type || "");
    const pic = wide ? imgUrl(item, "Backdrop", 500) : imgUrl(item, "Primary", 360);
    card.innerHTML = `
      <img class="poster-img" src="${pic}" loading="lazy" onerror="this.src='${imgUrl(item, "Primary", 360)}'">
      ${pct > 0 ? `<div class="poster-progress"><div class="poster-progress-bar" style="width:${pct}%"></div></div>` : ""}
      <div class="poster-info">
        <div class="poster-title">${escapeHtml(item.Name)}</div>
        <div class="poster-sub">${escapeHtml(String(sub))}</div>
      </div>`;
    return card;
  }

  async function openDetail(item) {
    state.detailItem = item;
    showView("view-detail");
    document.getElementById("detail-title").textContent = item.Name;
    document.getElementById("detail-overview").textContent = item.Overview || "";
    document.getElementById("detail-meta").textContent = [item.ProductionYear, item.OfficialRating, item.Type].filter(Boolean).join(" · ");
    document.getElementById("detail-backdrop").style.backgroundImage = `url('${imgUrl(item, "Backdrop", 1280)}')`;

    const actions = document.getElementById("detail-actions");
    const seasonPills = document.getElementById("season-pills");
    const epList = document.getElementById("episode-list");
    actions.innerHTML = "";
    seasonPills.innerHTML = "";
    epList.innerHTML = "";

    if (item.Type === "Series") {
      const seasons = await jfApi(state.activeServer, `/Shows/${item.Id}/Seasons?UserId=${state.activeServer.userId}`);
      state.detailSeasons = seasons.Items || [];
      state.detailSeasons.forEach((sn, idx) => {
        const b = document.createElement("button");
        b.className = "pill focusable" + (idx === 0 ? " active" : "");
        b.textContent = sn.Name;
        b.onclick = () => loadSeasonEpisodes(item.Id, sn.Id, b);
        seasonPills.appendChild(b);
      });
      if (state.detailSeasons.length) await loadSeasonEpisodes(item.Id, state.detailSeasons[0].Id, seasonPills.firstChild);
    } else {
      const resumeMs = Math.floor(((item.UserData && item.UserData.PlaybackPositionTicks) || 0) / 10000);
      if (resumeMs > 5000) {
        const rb = document.createElement("button");
        rb.className = "btn primary focusable";
        rb.textContent = `Resume (${fmtTime(resumeMs)})`;
        rb.onclick = () => startItemPlayback(item, resumeMs);
        actions.appendChild(rb);
      }
      const pb = document.createElement("button");
      pb.className = "btn " + (resumeMs > 5000 ? "ghost" : "primary") + " focusable";
      pb.textContent = resumeMs > 5000 ? "Play from Start" : "Play";
      pb.onclick = () => startItemPlayback(item, 0);
      actions.appendChild(pb);
    }
    focusFirstInActive();
  }

  async function loadSeasonEpisodes(seriesId, seasonId, activeBtn) {
    document.querySelectorAll("#season-pills .pill").forEach(p => p.classList.remove("active"));
    if (activeBtn) activeBtn.classList.add("active");
    const epList = document.getElementById("episode-list");
    epList.innerHTML = `<div class="subtitle">Loading episodes...</div>`;
    const res = await jfApi(state.activeServer, `/Shows/${seriesId}/Episodes?SeasonId=${seasonId}&UserId=${state.activeServer.userId}&Fields=Overview`);
    state.detailEpisodes = res.Items || [];
    epList.innerHTML = "";
    state.detailEpisodes.forEach((ep, idx) => {
      const card = buildPosterCard(ep, true);
      card.dataset.action = "play-episode";
      card._epIndex = idx;
      epList.appendChild(card);
    });
    focusFirstInActive();
  }

  /* ================= PLAYBACK + AUTO-NEXT SEASON QUEUE + DUAL SKIPPER ================= */
  async function startItemPlayback(item, startMs = 0) {
    const s = state.activeServer;
    const p = state.player;
    p.active = true;
    p.item = item;
    p.segments = [];
    p.activeSegment = null;
    p.lastSkipAt = 0;
    p.upNextShown = false;
    clearInterval(p.upNextTimer);
    document.getElementById("skip-banner").classList.add("hidden");
    document.getElementById("upnext-card").classList.add("hidden");

    // Build Auto-Next Season Queue for Episodes
    p.queue = [item];
    p.queueIdx = 0;
    if (item.Type === "Episode" && item.SeriesId) {
      buildSeasonQueue(item);
    }

    const subtitle = item.SeriesName
      ? `${item.SeriesName} · S${item.ParentIndexNumber || 1}E${item.IndexNumber || 1}`
      : (item.ProductionYear ? String(item.ProductionYear) : "");
    document.getElementById("player-title").textContent = item.Name;
    document.getElementById("player-subtitle").textContent = subtitle;
    showView("view-player", true);
    showPlayerHud();

    const streamUrl = `${s.url}/Videos/${item.Id}/stream?static=true&api_key=${encodeURIComponent(s.token)}`;
    if (Native && Native.playMedia) {
      Native.playMedia(streamUrl, item.Name, subtitle, startMs);
    }

    // Fetch Intro/Outro segments from dual Jellyfin endpoints (non-blocking)
    fetchDualSegments(item.Id);
  }

  async function buildSeasonQueue(currentEp) {
    try {
      const res = await jfApi(
        state.activeServer,
        `/Shows/${currentEp.SeriesId}/Episodes?UserId=${state.activeServer.userId}&Fields=Overview`
      );
      const allEps = (res.Items || []).filter(e => e.LocationType !== "Virtual");
      const idx = allEps.findIndex(e => e.Id === currentEp.Id);
      if (idx >= 0) {
        state.player.queue = allEps;
        state.player.queueIdx = idx;
        const hasNext = idx + 1 < allEps.length;
        document.getElementById("btn-hud-next").classList.toggle("hidden", !hasNext);
      }
    } catch {}
  }

  async function fetchDualSegments(itemId) {
    const s = state.activeServer;
    const found = [];
    // 1. Modern Jellyfin 10.10+ /MediaSegments/{id}
    try {
      const modern = await jfApi(s, `/MediaSegments/${itemId}`);
      (modern.Items || []).forEach(seg => {
        const t = (seg.Type || "").toLowerCase();
        if (t === "intro" || t === "outro" || t === "recap") {
          found.push({
            type: t,
            label: t === "outro" ? "Skip Outro" : (t === "recap" ? "Skip Recap" : "Skip Intro"),
            startMs: Math.floor((seg.StartTicks || 0) / 10000),
            endMs: Math.floor((seg.EndTicks || 0) / 10000)
          });
        }
      });
    } catch {}

    // 2. Legacy Intro Skipper plugin fallback
    if (!found.length) {
      try {
        const legacy = await jfApi(s, `/Episode/${itemId}/IntroSkipperSegments`);
        ["Introduction", "Credits"].forEach(k => {
          const seg = legacy[k];
          if (seg && seg.End > seg.Start) {
            const isOut = k === "Credits";
            found.push({
              type: isOut ? "outro" : "intro",
              label: isOut ? "Skip Outro" : "Skip Intro",
              startMs: Math.floor(seg.Start * 1000),
              endMs: Math.floor(seg.End * 1000)
            });
          }
        });
      } catch {}
    }

    if (found.length) mergeSegments(found);
  }

  function mergeSegments(incoming) {
    const existing = state.player.segments;
    for (const seg of incoming) {
      if (seg.endMs <= seg.startMs + 2000) continue;
      const dup = existing.some(e => Math.abs(e.startMs - seg.startMs) < 3000);
      if (!dup) existing.push(seg);
    }
  }

  window.__onTracksAndChapters = (data) => {
    state.player.tracks = data;
    // 3. MKV Chapters fallback for Intro/Outro
    const chaps = data.chapters || [];
    const mkvSegs = [];
    const markers = document.getElementById("chapter-markers");
    markers.innerHTML = "";
    const dur = state.player.durationMs || 1;
    chaps.forEach(c => {
      const name = (c.name || "").toLowerCase();
      if (/intro|opening|\bop\b|recap/.test(name)) {
        mkvSegs.push({ type: "intro", label: "Skip Intro", startMs: c.startMs, endMs: c.startMs + c.durationMs });
      } else if (/outro|credits|ending|\bed\b/.test(name)) {
        mkvSegs.push({ type: "outro", label: "Skip Outro", startMs: c.startMs, endMs: c.startMs + c.durationMs });
      }
      if (dur > 1000 && c.startMs > 0) {
        const dot = document.createElement("div");
        dot.className = "chapter-dot";
        dot.style.left = Math.min(99, (c.startMs / dur) * 100) + "%";
        markers.appendChild(dot);
      }
    });
    if (mkvSegs.length) mergeSegments(mkvSegs);
  };

  window.__onPlayerTick = (tick) => {
    const p = state.player;
    if (!p.active) return;
    p.timeMs = tick.timeMs || 0;
    p.durationMs = tick.durationMs || 0;
    p.isPlaying = !!tick.isPlaying;

    document.getElementById("time-current").textContent = fmtTime(p.timeMs);
    document.getElementById("time-total").textContent = fmtTime(p.durationMs);
    document.getElementById("btn-playpause").textContent = p.isPlaying ? "Pause" : "Play";
    const pct = p.durationMs > 0 ? Math.min(100, (p.timeMs / p.durationMs) * 100) : 0;
    document.getElementById("progress-fill").style.width = pct + "%";

    // Intro/Outro skipper with 5s seek cooldown and 3s EOF guard
    const skipBanner = document.getElementById("skip-banner");
    const eofGuard = p.durationMs > 0 && (p.durationMs - p.timeMs) <= 3000;
    const inCooldown = (Date.now() - p.lastSkipAt) < 5000;

    if (state.settings.skipper && !eofGuard && !inCooldown) {
      const match = p.segments.find(s => p.timeMs >= s.startMs && p.timeMs < s.endMs - 1500);
      if (match) {
        p.activeSegment = match;
        document.getElementById("btn-skip-segment").textContent = match.label;
        skipBanner.classList.remove("hidden");
      } else {
        p.activeSegment = null;
        skipBanner.classList.add("hidden");
      }
    } else {
      p.activeSegment = null;
      skipBanner.classList.add("hidden");
    }

    // Report playback progress to Jellyfin every 15s
    if (Date.now() - p.lastReportAt > 15000 && p.item && p.durationMs > 0) {
      p.lastReportAt = Date.now();
      reportProgress(p.item.Id, p.timeMs, !p.isPlaying);
    }

    // Up Next trigger 20s before end
    if (state.settings.autoNext && !p.upNextShown && p.durationMs > 30000 && (p.durationMs - p.timeMs) < 20000) {
      const nextEp = p.queue[p.queueIdx + 1];
      if (nextEp) triggerUpNext(nextEp);
    }
  };

  window.__onPlayerBuffering = (pct) => {
    const el = document.getElementById("player-buffer");
    if (pct >= 100) el.classList.add("hidden");
    else { el.textContent = `Buffering ${pct}%`; el.classList.remove("hidden"); }
  };

  window.__onPlayerEvent = (ev) => {
    if (ev === "ended") {
      const nextEp = state.player.queue[state.player.queueIdx + 1];
      if (state.settings.autoNext && nextEp) {
        startItemPlayback(nextEp, 0);
      } else {
        stopPlayer();
      }
    } else if (ev === "error") {
      showToast("Playback error — check server stream");
    }
  };

  function triggerUpNext(nextEp) {
    const p = state.player;
    p.upNextShown = true;
    p.upNextSec = 10;
    document.getElementById("upnext-title").textContent = `S${nextEp.ParentIndexNumber || 1}E${nextEp.IndexNumber || 1} · ${nextEp.Name}`;
    document.getElementById("upnext-countdown").textContent = `Starting in ${p.upNextSec}s...`;
    document.getElementById("upnext-card").classList.remove("hidden");
    clearInterval(p.upNextTimer);
    p.upNextTimer = setInterval(() => {
      p.upNextSec--;
      document.getElementById("upnext-countdown").textContent = `Starting in ${p.upNextSec}s...`;
      if (p.upNextSec <= 0) {
        clearInterval(p.upNextTimer);
        startItemPlayback(nextEp, 0);
      }
    }, 1000);
  }

  function showPlayerHud() {
    const hud = document.getElementById("player-hud");
    hud.classList.remove("hud-hidden");
    state.player.hudVisible = true;
    clearTimeout(state.player.hudTimer);
    state.player.hudTimer = setTimeout(() => {
      if (state.player.isPlaying && !document.querySelector(".modal:not(.hidden)")) {
        hud.classList.add("hud-hidden");
        state.player.hudVisible = false;
      }
    }, 4500);
  }

  function handlePlayerKey(key) {
    if (document.querySelector(".modal:not(.hidden)")) {
      if (key === "BACK") closeModals();
      else if (key === "UP" || key === "DOWN" || key === "LEFT" || key === "RIGHT") moveFocus(key);
      else if (key === "SELECT" && state.focusedEl) state.focusedEl.click();
      return;
    }

    if (key === "PLAY_PAUSE" || key === "PLAY" || key === "PAUSE") {
      if (Native) Native.togglePlay();
      showPlayerHud();
      return;
    }
    if (key === "FF") { if (Native) Native.seekBy(10000); showPlayerHud(); return; }
    if (key === "REW") { if (Native) Native.seekBy(-10000); showPlayerHud(); return; }
    if (key === "NEXT") { playNextInQueue(); return; }

    if (!state.player.hudVisible) {
      if (key === "BACK") { stopPlayer(); return; }
      if (key === "SELECT" && state.player.activeSegment) {
        skipActiveSegment();
        return;
      }
      showPlayerHud();
      focusFirstInActive();
      return;
    }

    showPlayerHud();
    if (key === "BACK") {
      document.getElementById("player-hud").classList.add("hud-hidden");
      state.player.hudVisible = false;
    } else if (key === "UP" || key === "DOWN" || key === "LEFT" || key === "RIGHT") {
      moveFocus(key);
    } else if (key === "SELECT" && state.focusedEl) {
      state.focusedEl.click();
    }
  }

  function skipActiveSegment() {
    const seg = state.player.activeSegment;
    if (!seg || !Native) return;
    const dur = state.player.durationMs;
    const safeTarget = dur > 0 ? Math.min(seg.endMs, dur - 3500) : seg.endMs;
    state.player.lastSkipAt = Date.now();
    state.player.activeSegment = null;
    document.getElementById("skip-banner").classList.add("hidden");
    Native.seekTo(Math.max(0, safeTarget));
  }

  function playNextInQueue() {
    const nextEp = state.player.queue[state.player.queueIdx + 1];
    if (nextEp) startItemPlayback(nextEp, 0);
  }

  function stopPlayer() {
    const p = state.player;
    if (p.item && p.durationMs > 0) reportProgress(p.item.Id, p.timeMs, true);
    p.active = false;
    clearInterval(p.upNextTimer);
    clearTimeout(p.hudTimer);
    if (Native && Native.stopMedia) Native.stopMedia();
    const prev = state.history.pop() || "view-home";
    showView(prev, false);
  }

  function reportProgress(itemId, posMs, isPaused) {
    if (!state.activeServer) return;
    jfApi(state.activeServer, "/Sessions/Playing/Progress", {
      method: "POST",
      body: { ItemId: itemId, PositionTicks: Math.floor(posMs * 10000), IsPaused: isPaused }
    }).catch(() => {});
  }

  function openTrackModal(kind) {
    if (Native && Native.refreshTracks) Native.refreshTracks();
    const modal = document.getElementById("track-modal");
    const list = document.getElementById("track-modal-list");
    document.getElementById("track-modal-title").textContent = kind === "audio" ? "Audio Tracks" : "Subtitles";
    list.innerHTML = "";
    const tracks = kind === "audio" ? state.player.tracks.audio : state.player.tracks.subtitles;
    const current = kind === "audio" ? state.player.tracks.currentAudio : state.player.tracks.currentSubtitle;
    if (!tracks.length) {
      list.innerHTML = `<div class="subtitle">No tracks reported yet.</div>`;
    } else {
      tracks.forEach(t => {
        const btn = document.createElement("button");
        btn.className = "pill focusable" + (t.id === current ? " active" : "");
        btn.textContent = t.name;
        btn.onclick = () => {
          if (Native) {
            if (kind === "audio") Native.setAudioTrack(t.id);
            else Native.setSubtitleTrack(t.id);
          }
          closeModals();
        };
        list.appendChild(btn);
      });
    }
    modal.classList.remove("hidden");
    focusFirstInActive();
  }

  function closeModals() {
    document.querySelectorAll(".modal").forEach(m => m.classList.add("hidden"));
    focusFirstInActive();
  }

  /* ================= SEARCH & SETTINGS ================= */
  async function runSearch() {
    const q = document.getElementById("search-input").value.trim();
    if (!q || !state.activeServer) return;
    const grid = document.getElementById("search-results");
    grid.innerHTML = `<div class="subtitle">Searching...</div>`;
    try {
      const res = await jfApi(
        state.activeServer,
        `/Users/${state.activeServer.userId}/Items?SearchTerm=${encodeURIComponent(q)}&Recursive=true&IncludeItemTypes=Movie,Series,Episode&Limit=24&Fields=Overview`
      );
      grid.innerHTML = "";
      if (!res.Items || !res.Items.length) {
        grid.innerHTML = `<div class="subtitle">No matches found.</div>`;
        return;
      }
      res.Items.forEach(item => grid.appendChild(buildPosterCard(item, false)));
      focusFirstInActive();
    } catch (e) {
      grid.innerHTML = `<div class="subtitle">Search failed: ${escapeHtml(e.message)}</div>`;
    }
  }

  function applySettings() {
    document.getElementById("app").dataset.overscan = String(state.settings.overscan);
    document.querySelectorAll('[data-action="set-overscan"]').forEach(b => {
      b.classList.toggle("active", Number(b.dataset.val) === state.settings.overscan);
    });
    const sk = document.getElementById("toggle-skipper");
    sk.textContent = state.settings.skipper ? "ON" : "OFF";
    sk.classList.toggle("active", state.settings.skipper);
    const an = document.getElementById("toggle-autonext");
    an.textContent = state.settings.autoNext ? "ON" : "OFF";
    an.classList.toggle("active", state.settings.autoNext);
    saveJson("vlc_tv_settings", state.settings);
  }

  /* ================= GLOBAL CLICK DISPATCH ================= */
  document.addEventListener("click", async (e) => {
    const target = e.target.closest("[data-action]");
    if (!target) return;
    const act = target.dataset.action;

    switch (act) {
      case "back": goBack(); break;
      case "open-add-chooser":
        if (state.servers.length >= MAX_SERVERS) { showToast(`Delete a server first (max ${MAX_SERVERS}).`); return; }
        showView("view-add-chooser");
        break;
      case "choose-qr": openQrPairing(); break;
      case "choose-qc": openQuickConnect(); break;
      case "choose-manual": showView("view-manual-login"); break;
      case "qc-rescan": runUdpDiscovery(); break;
      case "qc-pick-server": startQuickConnectSession(target.dataset.url, target.dataset.name); break;
      case "qc-start-manual":
        startQuickConnectSession(document.getElementById("qc-url-input").value, "");
        break;
      case "manual-submit": {
        const url = document.getElementById("man-url").value.trim().replace(/\/+$/, "");
        const name = document.getElementById("man-name").value.trim();
        const user = document.getElementById("man-user").value.trim();
        const pass = document.getElementById("man-pass").value;
        const msg = document.getElementById("man-status");
        if (!url || !user) { msg.textContent = "Server URL and Username are required."; return; }
        msg.textContent = "Connecting...";
        try {
          const srv = await authenticatePassword(url, user, pass, name);
          saveServerRecord(srv);
          msg.textContent = "";
          connectToServer(srv);
        } catch (err) {
          msg.textContent = err.message;
        }
        break;
      }
      case "connect-server": {
        const srv = state.servers.find(s => s.id === target.dataset.id);
        if (srv) connectToServer(srv);
        break;
      }
      case "rename-server": {
        const srv = state.servers.find(s => s.id === target.dataset.id);
        if (!srv) return;
        state.renameTargetId = srv.id;
        document.getElementById("rename-input").value = srv.name || "";
        document.getElementById("modal-rename").classList.remove("hidden");
        focusFirstInActive();
        break;
      }
      case "confirm-rename": {
        const srv = state.servers.find(s => s.id === state.renameTargetId);
        if (srv) {
          srv.name = document.getElementById("rename-input").value.trim() || srv.name;
          saveJson("vlc_tv_servers", state.servers);
          renderServers();
        }
        closeModals();
        break;
      }
      case "delete-server": {
        state.servers = state.servers.filter(s => s.id !== target.dataset.id);
        saveJson("vlc_tv_servers", state.servers);
        renderServers();
        focusFirstInActive();
        break;
      }
      case "nav-home": showView("view-home", false); break;
      case "nav-search": showView("view-search"); break;
      case "nav-servers": renderServers(); showView("view-servers"); break;
      case "nav-settings": applySettings(); showView("view-settings"); break;
      case "open-item": if (target._item) openDetail(target._item); break;
      case "play-episode": {
        const ep = state.detailEpisodes[target._epIndex];
        if (ep) {
          const resumeMs = Math.floor(((ep.UserData && ep.UserData.PlaybackPositionTicks) || 0) / 10000);
          startItemPlayback(ep, resumeMs > 5000 ? resumeMs : 0);
        }
        break;
      }
      case "run-search": runSearch(); break;
      case "set-overscan": state.settings.overscan = Number(target.dataset.val); applySettings(); break;
      case "toggle-skipper": state.settings.skipper = !state.settings.skipper; applySettings(); break;
      case "toggle-autonext": state.settings.autoNext = !state.settings.autoNext; applySettings(); break;
      case "player-toggle": if (Native) Native.togglePlay(); showPlayerHud(); break;
      case "player-rew": if (Native) Native.seekBy(-10000); showPlayerHud(); break;
      case "player-ff": if (Native) Native.seekBy(10000); showPlayerHud(); break;
      case "player-audio": openTrackModal("audio"); break;
      case "player-subs": openTrackModal("subs"); break;
      case "player-skip-segment": skipActiveSegment(); break;
      case "player-play-next": playNextInQueue(); break;
      case "player-cancel-next":
        clearInterval(state.player.upNextTimer);
        document.getElementById("upnext-card").classList.add("hidden");
        break;
      case "player-stop": stopPlayer(); break;
      case "close-modal": closeModals(); break;
    }
  });

  function fmtTime(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = n => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function escapeHtml(str) {
    return String(str || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /* ================= INIT ================= */
  applySettings();
  renderServers();
  showView("view-servers", false);
})();
