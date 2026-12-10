import { api } from "/js/app/api.js";
import { esc } from "/js/app/utils.js";
import { t } from "/js/app/i18n.js";

// Settings menu of the "Recordings" module (previously in Settings -> General).
// Also holds the frame rates of the live remote screen.
export async function renderSettings(root, ctx) {
  const s = await api.getSettings();
  root.innerHTML = `<div>
        <h3 style="margin-top:24px">${t("set_recording")}</h3>
        <p style="color:var(--subtext);font-size:13px">
          ${t("set_recording_hint")}
        </p>
        <div class="form-row">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
            <input type="checkbox" id="ge-rec-enabled" ${(s.recording_enabled ?? "1") === "1" ? "checked" : ""} />
            ${t("set_recording_on")}
          </label>
        </div>
        <div style="display:flex;gap:12px">
          <div class="form-row" style="flex:1">
            <label>${t("set_screen_quality")}</label>
            <input type="number" min="1" max="100" id="ge-screen-q" value="${esc(String(s.screen_record_quality ?? 40))}" />
          </div>
          <div class="form-row" style="flex:1">
            <label>${t("set_screen_fps")}</label>
            <input type="number" min="1" max="30" id="ge-screen-fps" value="${esc(String(s.screen_record_fps ?? 5))}" />
          </div>
        </div>
        <div style="display:flex;gap:12px">
          <div class="form-row" style="flex:1">
            <label>${t("set_guac_quality")}</label>
            <input type="number" min="1" max="95" id="ge-guac-q" value="${esc(String(s.guac_record_quality ?? 50))}" />
          </div>
          <div class="form-row" style="flex:1">
            <label>Guacamole frames/s</label>
            <input type="number" min="1" max="30" id="ge-guac-fps" value="${esc(String(s.guac_record_fps ?? 8))}" />
          </div>
          <div class="form-row" style="flex:1">
            <label>Guacamole scaling (0.1–1.0)</label>
            <input type="number" min="0.1" max="1" step="0.05" id="ge-guac-scale" value="${esc(String(s.guac_record_scale ?? 0.75))}" />
          </div>
        </div>
        <h3 style="margin-top:24px">Live remote screen</h3>
        <p style="color:var(--subtext);font-size:13px">
          While the screen changes or someone types or clicks, frames are sent at up to the
          maximum rate. A still screen is only checked at the idle rate and unchanged
          frames are not sent at all, which saves data.
        </p>
        <div style="display:flex;gap:12px">
          <div class="form-row" style="flex:1">
            <label>Maximum frames/s (10–60)</label>
            <input type="number" min="10" max="60" id="ge-live-max" value="${esc(String(s.screen_live_fps_max ?? 60))}" />
          </div>
          <div class="form-row" style="flex:1">
            <label>Idle frames/s (1–15)</label>
            <input type="number" min="1" max="15" id="ge-live-idle" value="${esc(String(s.screen_live_fps_idle ?? 5))}" />
          </div>
        </div>
        <div id="ge-error" class="form-error hidden"></div>
        <button class="btn-primary" id="ge-save" style="margin-top:8px">${t("save")}</button>
  </div>`;
  root.querySelector("#ge-save").addEventListener("click", async () => {
    const err = root.querySelector("#ge-error"); err.classList.add("hidden");
    const val = (id) => root.querySelector(`#${id}`)?.value;
    try {
      await api.updateSettings({
        recording_enabled: root.querySelector("#ge-rec-enabled").checked ? "1" : "0",
        screen_record_quality: parseInt(val("ge-screen-q"), 10) || 40,
        screen_record_fps: parseInt(val("ge-screen-fps"), 10) || 5,
        screen_live_fps_max: Math.max(10, Math.min(60, parseInt(val("ge-live-max"), 10) || 60)),
        screen_live_fps_idle: Math.max(1, Math.min(15, parseInt(val("ge-live-idle"), 10) || 5)),
        guac_record_quality: parseInt(val("ge-guac-q"), 10) || 50,
        guac_record_fps: parseInt(val("ge-guac-fps"), 10) || 8,
        guac_record_scale: parseFloat(val("ge-guac-scale")) || 0.75,
      });
      window.notify?.(t("general_saved"), "success");
    } catch (e) { err.textContent = e.message; err.classList.remove("hidden"); }
  });
}
