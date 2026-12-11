// apps/recordings.js
// ------------------
// Shows recorded remote screen sessions and plays them.
// A recording consists of single JPEG frames with timestamps (see
// modules/recordings/backend/recording.py). The player shows them like a flip book with the
// real time gaps and offers play/pause + a timeline for seeking.

import { api } from "/js/app/api.js";
import { registerCleanup } from "/js/app/windowmanager.js";
import { esc, uiConfirm } from "/js/app/utils.js";
import { MiniTerm } from "/js/feature/terminalemu.js";
import { t } from "/js/app/i18n.js";

function formatDuration(ms) {
  if (ms == null) return "–";
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

export function renderRecordings(body, win) {
  // Optional: a specific recording shown directly on opening
  // (e.g. when "View recording" was clicked in the audit log).
  let preselectRecId = win.props?.recId || null;

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%">
      <div class="explorer-toolbar">
        <span style="flex:1;color:var(--subtext)">${t("rc_title")}</span>
        <button class="btn" id="rec-refresh-${win.key}">🔄</button>
      </div>
      <div style="flex:1;display:flex;min-height:0">
        <!-- left column: list -->
        <div style="width:280px;border-right:1px solid var(--border);overflow:auto">
          <table class="data-table">
            <tbody id="rec-list-${win.key}"><tr><td style="color:var(--subtext)">${t("loading")}</td></tr></tbody>
          </table>
        </div>
        <!-- right column: player -->
        <div style="flex:1;display:flex;flex-direction:column;background:#000;min-width:0">
          <div id="rec-player-${win.key}" style="flex:1;display:flex;align-items:center;justify-content:center;overflow:hidden">
            <span style="color:var(--subtext)">${t("rc_pick")}</span>
          </div>
          <div id="rec-controls-${win.key}" style="padding:8px;background:var(--panel-2);display:none;align-items:center;gap:10px">
            <button class="btn" id="rec-play-${win.key}">▶</button>
            <input type="range" id="rec-seek-${win.key}" min="0" max="100" value="0" style="flex:1" />
            <span id="rec-time-${win.key}" style="font-size:11px;color:var(--subtext);font-family:monospace">0s</span>
          </div>
        </div>
      </div>
    </div>
  `;

  const listEl = body.querySelector(`#rec-list-${win.key}`);
  const playerEl = body.querySelector(`#rec-player-${win.key}`);
  const controlsEl = body.querySelector(`#rec-controls-${win.key}`);
  const playBtn = body.querySelector(`#rec-play-${win.key}`);
  const seekBar = body.querySelector(`#rec-seek-${win.key}`);
  const timeLabel = body.querySelector(`#rec-time-${win.key}`);

  // player state
  let frames = [];
  let playing = false;
  let playTimer = null;
  let currentIdx = 0;
  let imgEl = null;
  let allRecordings = [];
  let videoUrl = null;   // object URL of the currently loaded video
  let termMode = false;  // currently a terminal replay (format 'term')?
  let replayTerm = null; // MiniTerm instance for terminal replays

  function stopPlayback() {
    playing = false;
    playBtn.textContent = "▶";
    if (playTimer) { clearTimeout(playTimer); playTimer = null; }
  }

  function disposeTerm() {
    try { replayTerm?.dispose(); } catch {}
    replayTerm = null;
    termMode = false;
  }

  // --- Terminal replay: frames are {t: ms, d: raw shell output}. To
  // show up to index N the output 0..N is sent through the terminal emulator
  // (rebuilt on seeking back, otherwise incrementally). ---
  let termWrittenUpTo = -1;
  function showTermFrame(idx) {
    if (!frames.length || !replayTerm) return;
    currentIdx = Math.max(0, Math.min(frames.length - 1, idx));
    if (currentIdx < termWrittenUpTo) {
      // Seeked backwards -> rebuild the terminal and write again up to idx.
      const host = replayTerm.host;
      try { replayTerm.dispose(); } catch {}
      replayTerm = new MiniTerm(host, {});
      termWrittenUpTo = -1;
    }
    for (let i = termWrittenUpTo + 1; i <= currentIdx; i++) {
      replayTerm.write(frames[i].d || "");
    }
    termWrittenUpTo = currentIdx;
    seekBar.value = frames.length > 1 ? (currentIdx / (frames.length - 1)) * 100 : 100;
    timeLabel.textContent = Math.round(frames[currentIdx].t / 1000) + "s";
  }

  function releaseVideo() {
    if (videoUrl) { try { URL.revokeObjectURL(videoUrl); } catch {} videoUrl = null; }
  }

  function showFrame(idx) {
    if (termMode) { showTermFrame(idx); return; }
    if (!frames.length || !imgEl) return;
    currentIdx = Math.max(0, Math.min(frames.length - 1, idx));
    const frame = frames[currentIdx];
    imgEl.src = "data:image/jpeg;base64," + frame.img;
    seekBar.value = (currentIdx / (frames.length - 1)) * 100;
    timeLabel.textContent = Math.round(frame.t / 1000) + "s";
  }

  function scheduleNext() {
    if (!playing || currentIdx >= frames.length - 1) { stopPlayback(); return; }
    const cur = frames[currentIdx];
    const next = frames[currentIdx + 1];
    const delay = Math.max(30, Math.min(2000, next.t - cur.t)); // real time gaps
    playTimer = setTimeout(() => {
      showFrame(currentIdx + 1);
      scheduleNext();
    }, delay);
  }

  playBtn.addEventListener("click", () => {
    if (playing) { stopPlayback(); return; }
    if (currentIdx >= frames.length - 1) currentIdx = 0; // from the start
    playing = true;
    playBtn.textContent = "⏸";
    showFrame(currentIdx);
    scheduleNext();
  });

  seekBar.addEventListener("input", () => {
    stopPlayback();
    const idx = Math.round((seekBar.value / 100) * (frames.length - 1));
    showFrame(idx);
  });

  async function loadRecording(recId) {
    stopPlayback();
    releaseVideo();
    disposeTerm();
    const rec = allRecordings.find((r) => r.id === recId);
    playerEl.innerHTML = `<span style="color:var(--subtext)">${t("rc_loading_one")}</span>`;

    // Terminal replays (format 'term'): raw shell output with timestamps,
    // played through the built-in terminal emulator (MiniTerm).
    if (rec && rec.format === "term") {
      try {
        const res = await api.getRecordingFrames(recId);
        frames = res.frames || [];
        if (!frames.length) {
          playerEl.innerHTML = `<span style="color:var(--subtext)">No data in this recording.</span>`;
          controlsEl.style.display = "none";
          return;
        }
        playerEl.innerHTML = "";
        const host = document.createElement("div");
        host.style.cssText = "width:100%;height:100%;min-height:0";
        playerEl.appendChild(host);
        replayTerm = new MiniTerm(host, {});
        termMode = true;
        termWrittenUpTo = -1;
        controlsEl.style.display = "flex";
        currentIdx = 0;
        showFrame(0);
      } catch (e) {
        const gone = /not found|missing|nicht gefunden|fehlt|404/i.test(e.message || "");
        playerEl.innerHTML = `<div style="color:${gone ? "var(--danger)" : "var(--subtext)"};padding:20px;text-align:center">
          ${gone ? t("u_replay_gibt_s_nicht_mehr_die_datei") : esc(e.message)}</div>`;
        if (gone) loadList();   // refresh the list (the entry is removed server-side)
      }
      return;
    }

    // New 1:1 recordings are videos (WebM) and are played directly.
    if (rec && rec.format === "video") {
      controlsEl.style.display = "none";   // <video> brings its own controls
      try {
        const blob = await api.getRecordingVideoBlob(recId);
        videoUrl = URL.createObjectURL(blob);
        playerEl.innerHTML = `<video controls autoplay style="max-width:100%;max-height:100%;background:#000" src="${videoUrl}"></video>`;
      } catch (e) {
        const gone = /not found|missing|nicht gefunden|fehlt|404/i.test(e.message || "");
        playerEl.innerHTML = `<div style="color:var(--danger);padding:20px;text-align:center">${gone ? t("u_replay_gibt_s_nicht_mehr_die_datei") : esc(e.message)}</div>`;
        if (gone) loadList();
      }
      return;
    }

    // Old frame-based recordings (backwards compatibility).
    try {
      const res = await api.getRecordingFrames(recId);
      frames = res.frames || [];
      if (!frames.length) {
        playerEl.innerHTML = `<span style="color:var(--subtext)">No frames in this recording.</span>`;
        controlsEl.style.display = "none";
        return;
      }
      playerEl.innerHTML = `<img id="rec-img-${win.key}" style="max-width:100%;max-height:100%;object-fit:contain" />`;
      imgEl = playerEl.querySelector(`#rec-img-${win.key}`);
      controlsEl.style.display = "flex";
      currentIdx = 0;
      showFrame(0);
    } catch (e) {
      const gone = /not found|missing|nicht gefunden|fehlt|404/i.test(e.message || "");
      playerEl.innerHTML = `<div style="color:var(--danger);padding:20px;text-align:center">${gone ? t("u_replay_gibt_s_nicht_mehr_die_datei") : esc(e.message)}</div>`;
      if (gone) loadList();
    }
  }

  async function loadList() {
    try {
      const recordings = await api.getRecordings();
      allRecordings = recordings;
      if (!recordings.length) {
        listEl.innerHTML = `<tr><td style="color:var(--subtext)">${t("rc_none")}</td></tr>`;
        return;
      }
      listEl.innerHTML = recordings.map((r) => {
        const missing = r.file_exists === false;
        return `
        <tr ${missing ? "" : `data-rec="${r.id}"`} style="cursor:${missing ? "default" : "pointer"};${missing ? "opacity:0.6" : ""}">
          <td>
            <div style="font-weight:500">${esc(r.client_hostname || "?")}</div>
            <div style="font-size:11px;color:var(--subtext)">
              ${new Date(r.started_at).toLocaleString("de-DE")}<br>
              ${missing
                ? `<span style="color:var(--danger)">Replay no longer exists (file was deleted)</span>`
                : `${formatDuration(r.duration_ms)} · ${r.format === "video" ? "🎬 Video" : r.format === "term" ? "⌨️ Terminal" : `${r.frame_count} Frames`} · ${esc(r.username || "")}`}
            </div>
          </td>
          <td style="width:30px"><button class="btn btn-danger" data-del="${r.id}" title="${t("delete")}">✕</button></td>
        </tr>`;
      }).join("");

      listEl.querySelectorAll("[data-rec]").forEach((tr) =>
        tr.addEventListener("click", (e) => {
          if (e.target.closest("[data-del]")) return;
          listEl.querySelectorAll("tr").forEach((x) => x.style.background = "");
          tr.style.background = "rgba(45,212,191,0.1)";
          loadRecording(tr.dataset.rec);
        })
      );
      listEl.querySelectorAll("[data-del]").forEach((btn) =>
        btn.addEventListener("click", async (e) => {
          e.stopPropagation();
          if (!(await uiConfirm(t("u_aufzeichnung_loschen"), { okText: t("delete"), danger: true }))) return;
          try { await api.deleteRecording(btn.dataset.del); loadList(); }
          catch (err) { window.notify?.(err.message, "error"); }
        })
      );

      // If the app was opened with a specific recording (e.g. from the
      // audit log), select and load it directly.
      if (preselectRecId) {
        const row = listEl.querySelector(`[data-rec="${preselectRecId}"]`);
        if (row) {
          listEl.querySelectorAll("tr").forEach((x) => x.style.background = "");
          row.style.background = "rgba(45,212,191,0.1)";
          row.scrollIntoView({ block: "nearest" });
        }
        loadRecording(preselectRecId);
        preselectRecId = null; // only open automatically on the first load
      }
    } catch (e) {
      listEl.innerHTML = `<tr><td style="color:var(--danger)">${esc(e.message)}</td></tr>`;
    }
  }

  body.querySelector(`#rec-refresh-${win.key}`).addEventListener("click", loadList);
  registerCleanup(win.key, () => { stopPlayback(); releaseVideo(); disposeTerm(); });
  loadList();
}
