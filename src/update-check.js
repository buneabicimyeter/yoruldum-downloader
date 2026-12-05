(() => {
  const REPO = "buneabicimyeter/yoruldum-downloader";
  const MANIFEST_URL = `https://raw.githubusercontent.com/${REPO}/main/manifest.json`;
  const REPO_URL = `https://github.com/${REPO}`;
  const TTL = 6 * 60 * 60 * 1000;

  const parts = (v) => String(v || "").split(/[.+-]/).slice(0, 4).map((n) => parseInt(n, 10) || 0);

  function isNewer(latest, current) {
    const a = parts(latest);
    const b = parts(current);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
    }
    return false;
  }

  function result(latest) {
    const current = chrome.runtime.getManifest().version;
    return { current, latest: latest || null, available: Boolean(latest) && isNewer(latest, current), repo: REPO_URL };
  }

  function badge(info) {
    chrome.action.setBadgeText({ text: info.available ? "↑" : "" }).catch(() => {});
    if (info.available) chrome.action.setBadgeBackgroundColor({ color: "#0a0a0a" }).catch(() => {});
  }

  async function check(force = false) {
    const { updateCheck } = await chrome.storage.local.get("updateCheck");
    if (!force && updateCheck && Date.now() - updateCheck.at < TTL && updateCheck.at <= Date.now()) {
      const info = result(updateCheck.latest);
      badge(info);
      return info;
    }
    try {
      const res = await fetch(MANIFEST_URL, { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const latest = String((await res.json()).version || "");
      await chrome.storage.local.set({ updateCheck: { latest, at: Date.now() } });
      const info = result(latest);
      badge(info);
      return info;
    } catch (e) {
      return result(updateCheck?.latest);
    }
  }

  self.yoruldumUpdate = { check, isNewer, REPO_URL };
})();
