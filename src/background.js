importScripts("image-url.js");
importScripts("i18n.js");
importScripts("update-check.js");

const HOST = "com.yoruldum.downloader";
const INSTALL_HINT = "Önce kurulumu tamamla (README'deki adımlar).";
const LANG_TTL = 7 * 24 * 60 * 60 * 1000;
const COUNTRY_APIS = [
  ["https://api.country.is/", (r) => r.json().then((d) => d.country)],
  ["https://ipapi.co/country/", (r) => r.text()],
];
const CACHE_LIMIT = 30;

let port = null;
let state = { status: "idle" };
const infoCache = new Map();
const pending = new Map();
const IMAGE_MENU = "yoruldum-image";
const LINK_MENU = "yoruldum-link";
let restartPending = false;
const CONTEXT_TTL = 15000;
const contextTargets = new Map();
const STORY_RE = /^https:\/\/www\.instagram\.com\/stories\//;
const FILE_PREFIX = "yoruldum-downloader";
const fallbackName = () => `${FILE_PREFIX} (${100000 + Math.floor(Math.random() * 900000)})`;
const NAME_TIMEOUT = 3000;
const nameRequests = new Map();
let nameSeq = 0;
const SELF_UPDATE_TIMEOUT = 180000;
let selfUpdate = null;

const panels = new Set();
let saving = null;
const FOLDERS_KEY = "saveFolders";
const FOLDER_LIMIT = 8;
let saveFolders = [];

function setState(patch) {
  state = { ...state, ...patch };
  if (restartPending && !isBusy()) setTimeout(restartIfPending, 0);
  for (const panel of panels) {
    try {
      panel.postMessage({ cmd: "state", state });
    } catch (e) {
      panels.delete(panel);
    }
  }
}

chrome.runtime.onConnect.addListener((panel) => {
  if (panel.name !== "panel") return;
  panels.add(panel);
  panel.onDisconnect.addListener(() => panels.delete(panel));
});

const dirOf = (path) => path.replace(/[\\/][^\\/]*$/, "");

function mergeFolders(...lists) {
  const seen = new Set();
  return lists.flat().filter((folder) => {
    if (typeof folder !== "string" || !folder || seen.has(folder.toLowerCase())) return false;
    seen.add(folder.toLowerCase());
    return true;
  }).slice(0, FOLDER_LIMIT);
}

function rememberFolder(folder) {
  saveFolders = mergeFolders([folder], saveFolders);
  chrome.storage.local.set({ [FOLDERS_KEY]: saveFolders }).catch(() => {});
}

chrome.storage.local.get(FOLDERS_KEY).then(
  (data) => { saveFolders = mergeFolders(saveFolders, data[FOLDERS_KEY] || []); },
  () => {});

function watchDownload(id, isDone) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = (item) => {
      if (finished) return;
      finished = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      chrome.downloads.onErased.removeListener(onErased);
      resolve(item || null);
    };
    const check = () => chrome.downloads.search({ id }).then(([item]) => {
      if (!item || item.state === "interrupted" || isDone(item)) finish(item);
    }, () => finish(null));
    const onChanged = (delta) => {
      if (delta.id === id) check();
    };
    const onErased = (erasedId) => {
      if (erasedId === id) finish(null);
    };
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.onErased.addListener(onErased);
    check();
  });
}

const waitForTarget = (id) => watchDownload(id, (item) => Boolean(item.filename));
const waitForEnd = (id) => watchDownload(id, (item) => item.state === "complete");
const isCanceled = (item) => !item || item.error === "USER_CANCELED";

async function saveWithBrowser(msg) {
  setState({ status: "saving", path: msg.filename, progress: null });
  let id;
  try {
    id = await chrome.downloads.download({
      url: msg.url, filename: msg.filename, saveAs: true, conflictAction: "uniquify" });
  } catch (e) {
    send({ type: "release", token: msg.token });
    setState({ status: "error", message: "Kaydedilemedi: " + (e?.message || "") });
    return;
  }
  saving = { id, token: msg.token };
  const item = await waitForEnd(id);
  if (saving?.id !== id) return;
  saving = null;
  if (item?.state === "complete") {
    setState({ status: "done", path: item.filename, share: null });
    notify("İndirme tamamlandı", item.filename);
    return;
  }
  send({ type: "release", token: msg.token });
  if (isCanceled(item)) setState({ status: "ready", progress: null });
  else setState({ status: "error", message: "Kaydedilemedi: " + (item.error || "bilinmeyen hata") });
}

function cancelSaving() {
  if (!saving) return;
  const { id, token } = saving;
  saving = null;
  chrome.downloads.cancel(id).catch(() => {});
  send({ type: "release", token });
  setState({ status: "ready", progress: null });
}

chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state?.current !== "complete") return;
  chrome.downloads.search({ id: delta.id }).then(([item]) => {
    if (item?.byExtensionId === chrome.runtime.id && item.filename) rememberFolder(dirOf(item.filename));
  }, () => {});
});

function notify(title, message) {
  const t = yoruldumI18n.t;
  chrome.notifications.create({ type: "basic", iconUrl: chrome.runtime.getURL("src/icons/icon128.png"), title: t(title), message: t(message) });
}

function getPort() {
  if (port) return port;
  port = chrome.runtime.connectNative(HOST);
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message || "";
    port = null;
    pending.clear();
    dropHostRequests();
    finishSelfUpdate({ ok: false, error: reason || "Bağlantı koptu." });
    if (state.status === "loading" || state.status === "downloading") {
      const installProblem = /not found|forbidden/i.test(reason);
      setState({ status: "error", message: installProblem ? INSTALL_HINT : "Bağlantı koptu: " + reason });
    }
  });
  return port;
}

function send(message) {
  try {
    getPort().postMessage(message);
  } catch (e) {
    port = null;
    setState({ status: "error", message: INSTALL_HINT });
  }
}

const COOKIE_DOMAINS = ["instagram.com", "x.com", "twitter.com"];

function cookieDomain(url) {
  try {
    const host = new URL(url).hostname;
    return COOKIE_DOMAINS.find((domain) => host === domain || host.endsWith("." + domain)) || null;
  } catch (e) {
    return null;
  }
}

function post(message) {
  const domain = message.url && cookieDomain(message.url);
  if (!domain || !chrome.cookies) {
    send(message);
    return;
  }
  chrome.cookies.getAll({ domain }).then(
    (cookies) => send({
      ...message,
      cookies: cookies.map(({ domain, hostOnly, path, secure, expirationDate, name, value }) =>
        ({ domain, hostOnly, path, secure, expirationDate, name, value })),
    }),
    () => send(message));
}

function remember(info) {
  infoCache.delete(info.url);
  infoCache.set(info.url, info);
  if (infoCache.size > CACHE_LIMIT) infoCache.delete(infoCache.keys().next().value);
}

function requestInfo(url, prefetch) {
  if (infoCache.has(url)) return;
  if (pending.has(url) && (prefetch || !pending.get(url))) return;
  pending.set(url, prefetch);
  post({ type: "info", url, prefetch });
}

function isCurrent(url) {
  return state.status === "loading" && state.url === url;
}

function dropHostRequests() {
  for (const resolve of nameRequests.values()) resolve(null);
  nameRequests.clear();
  for (const resolve of fetchRequests.values()) resolve({ ok: false, error: "Bağlantı koptu." });
  fetchRequests.clear();
}

function requestName(folders = []) {
  const id = ++nameSeq;
  return new Promise((resolve) => {
    nameRequests.set(id, resolve);
    setTimeout(() => {
      if (nameRequests.delete(id)) resolve(null);
    }, NAME_TIMEOUT);
    try {
      getPort().postMessage({ type: "name", id, folders: mergeFolders(folders, saveFolders) });
    } catch (e) {
      port = null;
      if (nameRequests.delete(id)) resolve(null);
    }
  });
}

function extOf(url, fallback) {
  try {
    const ext = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (ext && /^(jpe?g|png|webp|gif|avif|bmp|svg|heic|mp4|webm|mov|m4a|mp3)$/i.test(ext[1])) {
      return ext[1].toLowerCase().replace("jpeg", "jpg");
    }
  } catch (e) {}
  return fallback;
}

async function downloadNamed(url, ext) {
  const name = (await requestName()) || fallbackName();
  const filename = `${name}.${ext}`;
  const id = await chrome.downloads.download({ url, filename, saveAs: true, conflictAction: "uniquify" });
  return { id, filename };
}

const FETCH_TIMEOUT = 120000;
const fetchRequests = new Map();
let fetchSeq = 0;

function hostFetch(url, folder, filename) {
  const id = ++fetchSeq;
  return new Promise((resolve) => {
    fetchRequests.set(id, resolve);
    setTimeout(() => {
      if (fetchRequests.delete(id)) resolve({ ok: false, error: "Zaman aşımı." });
    }, FETCH_TIMEOUT);
    try {
      getPort().postMessage({ type: "fetch", id, url, folder, filename });
    } catch (e) {
      port = null;
      fetchRequests.delete(id);
      resolve({ ok: false, offline: true });
    }
  });
}

async function saveRest(firstId, rest, folder) {
  let saved = 0;
  let error = "";
  for (const { url, filename } of rest) {
    const reply = await hostFetch(url, folder, filename);
    if (reply.ok) saved++;
    else if (reply.offline) {
      await chrome.downloads.download({ url, filename, conflictAction: "uniquify" }).then(
        () => saved++, () => (error ||= "İndirilemedi."));
    } else error = reply.error || error || "İndirilemedi.";
  }
  const first = await waitForEnd(firstId);
  if (first?.state === "complete") saved++;
  else error ||= isCanceled(first) ? "İndirme iptal edildi." : first.error;
  const total = rest.length + 1;
  if (saved === total) notify("İndirme tamamlandı", `${saved} dosya: ${folder}`);
  else notify("Bazı dosyalar indirilemedi", `${saved}/${total}: ${error}`);
}

async function downloadFiles(files) {
  const items = [];
  for (const file of files) {
    if (typeof file?.url !== "string" || !/^https:\/\//.test(file.url)) continue;
    const ext = /^[a-z0-9]{2,5}$/i.test(file.ext || "") ? file.ext.toLowerCase() : extOf(file.url, "bin");
    items.push({ url: file.url, ext });
  }
  if (!items.length) throw new Error("İndirilecek dosya bulunamadı.");
  const [first, ...rest] = items;
  const { id, filename } = await downloadNamed(first.url, first.ext);
  if (!rest.length) return [filename];
  const item = await waitForTarget(id);
  if (isCanceled(item)) throw new Error("İndirme iptal edildi.");
  if (!item.filename) throw new Error("İndirilemedi: " + (item.error || "bilinmeyen hata"));
  const folder = dirOf(item.filename);
  rememberFolder(folder);
  const named = [];
  for (const next of rest) {
    named.push({ url: next.url, filename: `${(await requestName([folder])) || fallbackName()}.${next.ext}` });
  }
  saveRest(id, named, folder);
  return [filename, ...named.map((next) => next.filename)];
}

function isBusy() {
  return state.status === "downloading" || state.status === "saving";
}

function restartHost() {
  restartPending = false;
  if (!port) return;
  try {
    port.disconnect();
  } catch (e) {}
  port = null;
  pending.clear();
  infoCache.clear();
  dropHostRequests();
  getPort();
}

function restartIfPending() {
  if (restartPending && !isBusy()) restartHost();
}

function finishSelfUpdate(result) {
  if (!selfUpdate) return;
  clearTimeout(selfUpdate.timer);
  const { resolve } = selfUpdate;
  selfUpdate = null;
  resolve(result);
}

function startSelfUpdate() {
  if (selfUpdate) return selfUpdate.promise;
  if (isBusy()) return Promise.resolve({ ok: false, error: "Önce indirmenin bitmesini bekle." });
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  selfUpdate = { promise, resolve, timer: setTimeout(() => finishSelfUpdate({ ok: false, error: "Zaman aşımı." }), SELF_UPDATE_TIMEOUT) };
  try {
    getPort().postMessage({ type: "self_update" });
  } catch (e) {
    finishSelfUpdate({ ok: false, error: INSTALL_HINT });
  }
  return promise;
}

function onHostMessage(msg) {
  if (selfUpdate && msg.type === "error" && msg.url === undefined && !isBusy()) {
    finishSelfUpdate({ ok: false, error: msg.message });
    return;
  }
  switch (msg.type) {
    case "self_update":
      finishSelfUpdate({ ok: Boolean(msg.ok), error: msg.error || "", method: msg.method || "" });
      if (msg.ok) setTimeout(() => chrome.runtime.reload(), 600);
      break;
    case "share":
      if (state.status === "done" && state.path === msg.path) {
        setState({ share: msg.error ? { error: msg.error } : { url: msg.url, svg: msg.svg, ios: msg.ios, svgIos: msg.svg_ios } });
      }
      break;
    case "updated":
      notify("yt-dlp güncellendi", `Yeni sürüm: ${msg.version || "?"}. Kendiliğinden devreye girdi.`);
      restartPending = true;
      restartIfPending();
      break;
    case "fetched": {
      const resolve = fetchRequests.get(msg.id);
      fetchRequests.delete(msg.id);
      if (resolve) resolve({ ok: Boolean(msg.ok), error: msg.error || "" });
      break;
    }
    case "name": {
      const resolve = nameRequests.get(msg.id);
      nameRequests.delete(msg.id);
      if (resolve) resolve(typeof msg.name === "string" ? msg.name : null);
      break;
    }
    case "info":
      pending.delete(msg.url);
      remember(msg);
      if (isCurrent(msg.url)) setState({ status: "ready", info: msg });
      break;
    case "skip":
      pending.delete(msg.url);
      if (isCurrent(msg.url)) requestInfo(msg.url, false);
      break;
    case "progress":
      if (state.status === "downloading") setState({ progress: msg });
      break;
    case "done":
      if (msg.url && msg.token) {
        saveWithBrowser(msg);
      } else {
        setState({ status: "done", path: msg.path });
        notify("İndirme tamamlandı", msg.path);
      }
      break;
    case "cancelled":
      setState({ status: "ready", progress: null });
      break;
    case "error": {
      if (msg.url !== undefined) {
        pending.delete(msg.url);
        if (!isCurrent(msg.url)) break;
      }
      const wasDownloading = state.status === "downloading";
      setState({ status: "error", message: msg.message });
      if (wasDownloading) notify("İndirme başarısız", msg.message);
      break;
    }
  }
}

function openFor(url) {
  if (state.status === "downloading" || state.status === "saving") return state;
  if (state.url === url && state.status !== "idle") return state;
  const cached = infoCache.get(url);
  if (cached) {
    setState({ status: "ready", url, info: cached, message: null, path: null, progress: null });
  } else {
    setState({ status: "loading", url, info: null, message: null, path: null, progress: null });
    requestInfo(url, false);
  }
  return state;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg.cmd) {
    case "open":
      sendResponse(openFor(msg.url));
      return;
    case "download":
      if (state.status === "ready") {
        setState({ status: "downloading", title: state.info.title, share: null, progress: { percent: 0, speed: "", eta: "" } });
        post({ type: "download", url: state.url, mode: msg.mode, quality: msg.quality, start: msg.start, end: msg.end,
          lang: msg.lang, folders: saveFolders });
      }
      sendResponse(state);
      return;
    case "cancel":
      if (state.status === "downloading") post({ type: "cancel" });
      else if (state.status === "saving") cancelSaving();
      sendResponse(state);
      return;
    case "reset":
      if (state.status !== "downloading" && state.status !== "saving") setState({ status: "idle" });
      sendResponse(state);
      return;
    case "state":
      sendResponse(state);
      return;
    case "share":
      if (state.status === "done" && state.path && !state.share?.pending) {
        setState({ share: { pending: true } });
        send({ type: "share", path: state.path });
      }
      sendResponse(state);
      return;
    case "contextTarget":
      if (_sender.tab?.id && typeof msg.url === "string") {
        contextTargets.set(_sender.tab.id, { url: msg.url, at: Date.now() });
      }
      return;
    case "openPanel":
      if (_sender.tab?.id && typeof msg.url === "string" && /^https:\/\//.test(msg.url)) openPanel(_sender.tab, msg.url);
      return;
    case "fallback":
      if (_sender.tab?.id) openPopupFallback(_sender.tab.id);
      return;
    case "checkUpdate":
      yoruldumUpdate.check(Boolean(msg.force)).then(sendResponse, () => sendResponse(null));
      return true;
    case "selfUpdate":
      startSelfUpdate().then(sendResponse);
      return true;
    case "openRepo":
      chrome.tabs.create({ url: yoruldumUpdate.REPO_URL }).catch(() => {});
      return;
    case "files":
      downloadFiles(Array.isArray(msg.files) ? msg.files : []).then(
        (names) => sendResponse({ ok: true, names }),
        (e) => sendResponse({ ok: false, message: e?.message || "İndirilemedi." }));
      return true;
    case "image":
      downloadImage(msg.urls || [msg.url]).then(
        () => sendResponse({ ok: true }),
        (e) => sendResponse({ ok: false, message: e?.message || "Resim indirilemedi." }));
      return true;
  }
});

async function downloadImage(urls) {
  const queue = [...new Set(urls.filter((u) => u && !u.startsWith("blob:")))];
  if (!queue.length) throw new Error("Bu resim indirilemez.");
  const name = (await requestName()) || fallbackName();
  const attempt = async () => {
    const url = queue.shift();
    const id = await chrome.downloads.download({
      url, filename: `${name}.${extOf(url, "jpg")}`, saveAs: true, conflictAction: "uniquify" });
    if (queue.length) {
      waitForEnd(id).then((item) => {
        if (item?.state !== "interrupted" || isCanceled(item)) return;
        chrome.downloads.erase({ id }).catch(() => {});
        attempt().catch(() => {});
      });
    }
    return id;
  };
  return attempt();
}

async function openPopupFallback(tabId, url) {
  try {
    await chrome.action.setPopup({ tabId, popup: url ? "src/popup.html?url=" + encodeURIComponent(url) : "src/popup.html" });
    await chrome.action.openPopup();
  } catch (e) {
  } finally {
    chrome.action.setPopup({ tabId, popup: "" }).catch(() => {});
  }
}

async function openPanel(tab, url) {
  try {
    if (url) {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id }, func: (target) => { window.__yoruldumTarget = target; }, args: [url] });
    }
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["src/overlay.js"] });
  } catch (e) {
    openPopupFallback(tab.id, url);
  }
}

function menuTarget(info, tab) {
  const remembered = tab?.id && contextTargets.get(tab.id);
  const fresh = remembered && Date.now() - remembered.at < CONTEXT_TTL ? remembered.url : "";
  const media = /^https?:/.test(info.srcUrl || "") ? info.srcUrl : "";
  if (info.linkUrl) return info.linkUrl;
  if (info.mediaType && fresh) return fresh;
  return media || fresh || info.pageUrl || "";
}

chrome.action.onClicked.addListener((tab) => openPanel(tab));

const MENU_TITLES = { [IMAGE_MENU]: "Resmi indir (yoruldum-downloader)", [LINK_MENU]: "yoruldum-downloader ile indir" };

async function countryCode() {
  for (const [url, read] of COUNTRY_APIS) {
    try {
      const response = await fetch(url, { cache: "no-store" });
      const code = response.ok && String(await read(response)).trim().toUpperCase();
      if (/^[A-Z]{2}$/.test(code)) return code;
    } catch (e) {}
  }
  return null;
}

async function detectLanguage() {
  const store = chrome.storage?.local;
  if (!store || typeof fetch !== "function") return;
  await yoruldumI18n.ready;
  const { lang, langCheckedAt = 0 } = await store.get(["lang", "langCheckedAt"]);
  if (lang && Date.now() - langCheckedAt < LANG_TTL) return;
  const country = await countryCode();
  const next = country ? (country === "TR" ? "tr" : "en") : (lang || yoruldumI18n.lang);
  await store.set({ lang: next, langCheckedAt: country ? Date.now() : 0 });
  yoruldumI18n.set(next);
  for (const [id, title] of Object.entries(MENU_TITLES)) {
    chrome.contextMenus.update?.(id, { title: yoruldumI18n.t(title) }, () => void chrome.runtime.lastError);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  yoruldumUpdate.check(true).catch(() => {});
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: IMAGE_MENU, title: yoruldumI18n.t(MENU_TITLES[IMAGE_MENU]), contexts: ["image"] });
    chrome.contextMenus.create({ id: LINK_MENU, title: yoruldumI18n.t(MENU_TITLES[LINK_MENU]), contexts: ["link", "video", "audio"] });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === LINK_MENU) {
    const url = menuTarget(info, tab);
    if (tab?.id) contextTargets.delete(tab.id);
    if (tab?.id && url) openPanel(tab, url);
    return;
  }
  if (info.menuItemId !== IMAGE_MENU) return;
  downloadImage([upgradeImageUrl(info.srcUrl), info.srcUrl]).catch((e) => notify("Resim indirilemedi", e?.message || ""));
});

function prefetch(tab) {
  if (tab?.active && /^https?:\/\//.test(tab.url || "") && !STORY_RE.test(tab.url)) requestInfo(tab.url, true);
}

chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (change.url || change.status === "complete") prefetch(tab);
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId).then(prefetch).catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  getPort();
  yoruldumUpdate.check().catch(() => {});
});

getPort();
detectLanguage().catch(() => {});
