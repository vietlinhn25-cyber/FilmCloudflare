const POSTER_CONCURRENCY = 4;
const POSTER_TIMEOUT = 20000;

const state = {
  videos: [],
  cursor: null,
  hasMore: false,
  loading: false,
  filter: "all",
  query: "",
  mediaInfo: new Map(),
  thumbnailDb: null,
  corsOk: false,
  corsProbe: null,
  corsSettled: false,
  pendingPosters: new Set()
};

const grid = document.getElementById("videoGrid");
const resultLabel = document.getElementById("resultLabel");
const loadMoreBtn = document.getElementById("loadMoreBtn");
const errorPanel = document.getElementById("errorPanel");
const modal = document.getElementById("playerModal");
const player = document.getElementById("videoPlayer");
const posterQueue = { active: 0, pending: [] };
const activePosters = new Set();
const hoverMedia = window.matchMedia("(hover: hover) and (pointer: fine)");
let posterObserver = null;
let activePreview = null;
let previewTimer = 0;
let searchTimer = 0;

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return "MP4";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—:—";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${minutes}:${String(secs).padStart(2, "0")}`;
}

function safeDate(value) {
  if (!value) return "Video";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Video" : date.toLocaleDateString("vi-VN");
}

function visibleVideos() {
  let list = [...state.videos];
  if (state.filter === "recent") {
    list.sort((a, b) => new Date(b.uploaded || 0) - new Date(a.uploaded || 0));
  }
  if (state.query) {
    const q = state.query.toLocaleLowerCase();
    list = list.filter((v) => `${v.title} ${v.key} ${v.category}`.toLocaleLowerCase().includes(q));
  }
  return list;
}

function thumbnailCacheKey(video) {
  return `${video.key}:${video.etag || ""}`;
}

function openThumbnailDB() {
  if (state.thumbnailDb) return state.thumbnailDb;
  state.thumbnailDb = new Promise((resolve) => {
    if (!("indexedDB" in window)) return resolve(null);
    const request = indexedDB.open("filmcloudflare-cache", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("thumbnails")) {
        db.createObjectStore("thumbnails", { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
  return state.thumbnailDb;
}

async function saveCachedThumbnail(id, info) {
  const db = await openThumbnailDB();
  if (!db || !info.thumbnail) return;
  try {
    db.transaction("thumbnails", "readwrite").objectStore("thumbnails")
      .put({ id, duration: info.duration, thumbnail: info.thumbnail, savedAt: Date.now() });
  } catch {
    // The current page still displays the generated thumbnail if persistent storage is unavailable.
  }
}

/* Reuse a cached JPEG when available; otherwise the <video> poster stays visible. */
function applyMediaInfo(videoData, card) {
  const info = state.mediaInfo.get(thumbnailCacheKey(videoData));
  if (!info) return;
  const poster = card.querySelector(".poster");
  const frame = card.querySelector(".poster-video");
  const duration = card.querySelector(".duration-badge");
  if (duration && Number.isFinite(info.duration)) duration.textContent = formatDuration(info.duration);
  if (!poster || !frame || !info.thumbnail) return;

  let image = poster.querySelector(".poster-image");
  if (!image) {
    image = document.createElement("img");
    image.className = "poster-image";
    image.alt = "";
    image.decoding = "async";
    poster.prepend(image);
  }
  if (image.getAttribute("src") !== info.thumbnail) image.src = info.thumbnail;
  image.hidden = false;
  frame.hidden = true;
  poster.classList.add("has-poster");
  poster.classList.remove("poster-failed");
}

function detachVideo(element) {
  if (!element) return;
  try {
    element.pause();
    element.removeAttribute("src");
    element.load();
  } catch {
    // Detaching is best effort: the card may already be removed from the document.
  }
}

function captureFrame(element) {
  try {
    if (!element.videoWidth || !element.videoHeight) return null;
    const width = 640;
    const height = Math.max(1, Math.round(width * element.videoHeight / element.videoWidth));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { alpha: false });
    context.drawImage(element, 0, 0, width, height);
    return canvas.toDataURL("image/jpeg", 0.82);
  } catch {
    // Reading the canvas needs CORS on the R2 public host; the <video> poster is enough without it.
    return null;
  }
}

function createPosterObserver() {
  if (posterObserver) posterObserver.disconnect();
  posterObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      const card = entry.target;
      posterObserver.unobserve(card);
      requestPoster(card._filmVideo, card);
    });
  }, { rootMargin: "260px 0px" });
}

function pumpPosterQueue() {
  // Wait for the one-time CORS answer (capped at 1.5s) so every element gets a consistent crossOrigin.
  if (state.corsProbe && !state.corsSettled) {
    state.corsProbe.then(() => {
      state.corsSettled = true;
      pumpPosterQueue();
    });
    return;
  }
  while (posterQueue.active < POSTER_CONCURRENCY && posterQueue.pending.length) {
    const job = posterQueue.pending.shift();
    if (!job.card.isConnected) {
      state.pendingPosters.delete(thumbnailCacheKey(job.videoData));
      continue;
    }
    posterQueue.active += 1;
    startPosterLoad(job, () => {
      posterQueue.active = Math.max(0, posterQueue.active - 1);
      pumpPosterQueue();
    });
  }
}

function requestPoster(videoData, card) {
  if (!videoData || !card.isConnected) return;
  const cacheId = thumbnailCacheKey(videoData);
  const cached = state.mediaInfo.get(cacheId);
  if (cached?.thumbnail) {
    applyMediaInfo(videoData, card);
    return;
  }
  if (state.pendingPosters.has(cacheId)) return;
  state.pendingPosters.add(cacheId);
  posterQueue.pending.push({ videoData, card });
  pumpPosterQueue();
}

/* One <video preload="metadata" src="...#t=1"> per card: no canvas, no CORS needed for the frame. */
function startPosterLoad(job, done) {
  const { videoData, card } = job;
  const cacheId = thumbnailCacheKey(videoData);
  const poster = card.querySelector(".poster");
  const element = card.querySelector(".poster-video");
  const duration = card.querySelector(".duration-badge");
  let settled = false;
  let slotReleased = false;
  let idleRequested = false;
  let retried = false;
  let timeoutTimer = 0;
  let idleTimer = 0;

  const releaseSlot = () => {
    if (slotReleased) return;
    slotReleased = true;
    clearTimeout(idleTimer);
    activePosters.delete(cancel);
    state.pendingPosters.delete(cacheId);
    done();
  };

  /* Keep the slot until the element stops fetching: the queue then really caps
     how many videos download at once, not just how many jobs were started. */
  const releaseWhenIdle = () => {
    if (slotReleased || idleRequested) return;
    idleRequested = true;
    if (element.networkState === 1) {
      releaseSlot();
      return;
    }
    idleTimer = setTimeout(releaseSlot, 2500);
    element.addEventListener("suspend", releaseSlot, { once: true });
    // The frame is already painted, so stop pulling more bytes for the poster.
    try {
      element.preload = "none";
    } catch {
      // Older engines may reject preload changes mid-load; the idle timeout still frees the slot.
    }
  };

  const cancel = () => {
    if (slotReleased) return;
    settled = true;
    clearTimeout(timeoutTimer);
    detachVideo(element);
    releaseSlot();
  };

  const settle = (seconds, thumbnail) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    if (card.isConnected) {
      const info = { duration: Number.isFinite(seconds) ? seconds : NaN, thumbnail: thumbnail || null };
      if (duration && !Number.isFinite(info.duration)) duration.textContent = "—:—";
      state.mediaInfo.set(cacheId, info);
      applyMediaInfo(videoData, card);
      if (info.thumbnail) saveCachedThumbnail(cacheId, info);
    }
    if (thumbnail) {
      detachVideo(element);
      releaseSlot();
      return;
    }
    releaseWhenIdle();
  };

  if (!poster || !element) {
    cancel();
    return;
  }

  activePosters.add(cancel);
  timeoutTimer = setTimeout(() => settle(element.duration, null), POSTER_TIMEOUT);

  element.addEventListener("loadedmetadata", () => {
    if (duration) duration.textContent = formatDuration(element.duration);
  }, { once: true });

  element.addEventListener("loadeddata", () => {
    poster.classList.add("has-poster");
    poster.classList.remove("poster-failed");
    if (!state.corsOk) settle(element.duration, null);
  }, { once: true });

  element.addEventListener("seeked", () => {
    poster.classList.add("has-poster");
    poster.classList.remove("poster-failed");
    settle(element.duration, state.corsOk ? captureFrame(element) : null);
  }, { once: true });

  const onError = () => {
    if (!retried && element.getAttribute("crossorigin") !== null) {
      retried = true;
      element.removeAttribute("crossorigin");
      element.src = `${videoData.url}#t=1`;
      element.load();
      return;
    }
    element.removeEventListener("error", onError);
    poster.classList.add("poster-failed");
    poster.classList.remove("has-poster");
    element.hidden = true;
    if (duration) duration.textContent = "—:—";
    settle(NaN, null);
  };
  element.addEventListener("error", onError);

  if (state.corsOk) element.crossOrigin = "anonymous";
  element.src = `${videoData.url}#t=1`;
  element.load();
}

/* Start the first screen right away instead of waiting for a scroll event. */
function primeVisiblePosters() {
  const limit = window.innerHeight + 260;
  grid.querySelectorAll(".video-card").forEach((card) => {
    if (card.getBoundingClientRect().top < limit) requestPoster(card._filmVideo, card);
  });
}

function resetPosterQueue() {
  posterQueue.pending = [];
  state.pendingPosters.clear();
  activePosters.forEach((cancel) => cancel());
  activePosters.clear();
  posterQueue.active = 0;
  stopHoverPreview();
}

function startHoverPreview(card) {
  if (!hoverMedia.matches) return;
  const element = card.querySelector(".poster-video");
  if (!element || element.hidden || element.readyState < 2) return;
  stopHoverPreview();
  try {
    element.currentTime = 0;
  } catch {
    // Seeking before the media is seekable is fine to skip.
  }
  element.play().catch(() => {});
  activePreview = element;
}

function stopHoverPreview() {
  clearTimeout(previewTimer);
  if (!activePreview) return;
  const element = activePreview;
  activePreview = null;
  element.pause();
  try {
    element.currentTime = 1;
  } catch {
    // Ignore: the element may have been detached by a re-render.
  }
}

function scheduleHoverPreview(card) {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => startHoverPreview(card), 420);
}

function render() {
  const list = visibleVideos();
  resultLabel.textContent = `${list.length.toLocaleString("vi-VN")} video hiển thị`;
  loadMoreBtn.hidden = !state.hasMore || Boolean(state.query);
  resetPosterQueue();
  createPosterObserver();
  grid.innerHTML = "";

  if (!list.length) {
    grid.innerHTML = `<div class="empty-state">${state.videos.length ? "Không tìm thấy video phù hợp." : "Bucket hiện chưa có tệp MP4 nào."}</div>`;
    return;
  }

  const fragment = document.createDocumentFragment();
  list.forEach((video) => {
    const card = document.createElement("article");
    card.className = "video-card";
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", `Phát ${video.title}`);

    const poster = document.createElement("div");
    poster.className = "poster";
    const frame = document.createElement("video");
    frame.className = "poster-video";
    frame.muted = true;
    frame.playsInline = true;
    frame.preload = "metadata";
    frame.setAttribute("muted", "");
    frame.setAttribute("playsinline", "");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    const tag = document.createElement("span");
    tag.className = "poster-tag";
    tag.textContent = "MP4 · R2";
    const symbol = document.createElement("span");
    symbol.className = "poster-symbol";
    symbol.textContent = (video.title.trim()[0] || "F").toLocaleUpperCase();
    const play = document.createElement("span");
    play.className = "poster-play";
    play.textContent = "▶";
    const duration = document.createElement("span");
    duration.className = "duration-badge";
    duration.textContent = "…";
    poster.append(frame, tag, symbol, play, duration);

    const info = document.createElement("div");
    info.className = "card-info";
    const title = document.createElement("h3");
    title.className = "card-title";
    title.textContent = video.title;
    title.title = video.key;
    const meta = document.createElement("div");
    meta.className = "card-meta";
    const size = document.createElement("span");
    size.textContent = formatSize(video.size);
    const date = document.createElement("span");
    date.textContent = safeDate(video.uploaded);
    meta.append(size, date);
    info.append(title, meta);
    card.append(poster, info);
    card._filmVideo = video;

    const open = () => openPlayer(video);
    card.addEventListener("click", open);
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });
    if (hoverMedia.matches) {
      card.addEventListener("mouseenter", () => scheduleHoverPreview(card));
      card.addEventListener("mouseleave", stopHoverPreview);
    }
    fragment.append(card);
    applyMediaInfo(video, card);
    posterObserver.observe(card);
  });
  grid.append(fragment);
  primeVisiblePosters();
}

async function fetchPage(cursor = null, reset = false) {
  if (state.loading) return;
  state.loading = true;
  errorPanel.hidden = true;
  if (reset) {
    state.videos = [];
    state.cursor = null;
    state.hasMore = false;
    grid.innerHTML = `<div class="loading-card"><div class="spinner"></div><span>Đang đồng bộ video từ R2…</span></div>`;
  } else {
    loadMoreBtn.disabled = true;
    loadMoreBtn.textContent = "Đang tải…";
  }

  try {
    const params = new URLSearchParams({ limit: "48" });
    if (cursor) params.set("cursor", cursor);
    const response = await fetch(`/api/videos?${params.toString()}`, { headers: { accept: "application/json" } });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.detail || payload.error || `HTTP ${response.status}`);

    state.videos.push(...payload.videos);
    state.cursor = payload.cursor;
    state.hasMore = Boolean(payload.truncated && payload.cursor);
    // Start the one-time CORS probe before rendering: the promise exists immediately,
    // so queued posters wait for its answer instead of loading without crossOrigin.
    probeCors(state.videos[0]?.url);
    render();
  } catch (error) {
    errorPanel.hidden = false;
    errorPanel.textContent = `Không thể tải thư viện: ${error.message}\n\nKiểm tra R2 binding MOVIES, bucket lol và Worker deployment.`;
    if (!state.videos.length) grid.innerHTML = `<div class="empty-state">Không thể kết nối thư viện R2. Vui lòng thử làm mới.</div>`;
  } finally {
    state.loading = false;
    loadMoreBtn.disabled = false;
    loadMoreBtn.innerHTML = 'Tải thêm video <span>↓</span>';
  }
}

/* HEAD probe: a resolved request proves the R2 host allows this origin, so the canvas path can be used.
   Awaiting it once (with a short cap) keeps every poster element's crossOrigin decision consistent. */
function probeCors(url) {
  if (!url || !("fetch" in window)) return Promise.resolve(false);
  if (state.corsProbe) return state.corsProbe;
  state.corsProbe = new Promise((resolve) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    fetch(url, { method: "HEAD", mode: "cors", signal: controller.signal })
      .then(() => { state.corsOk = true; })
      .catch(() => { state.corsOk = false; })
      .finally(() => {
        clearTimeout(timer);
        resolve(state.corsOk);
      });
  });
  return state.corsProbe;
}

function openPlayer(video) {
  document.getElementById("playerTitle").textContent = video.title;
  player.src = video.url;
  document.getElementById("openOriginal").href = video.url;
  modal.hidden = false;
  document.body.style.overflow = "hidden";
  player.play().catch(() => {});
  try {
    localStorage.setItem("filmcloudflare:last-viewed", JSON.stringify({
      key: video.key, title: video.title, at: new Date().toISOString()
    }));
  } catch {}
}

function closePlayer() {
  player.pause();
  player.removeAttribute("src");
  player.load();
  modal.hidden = true;
  document.body.style.overflow = "";
}

document.getElementById("closePlayer").addEventListener("click", closePlayer);
modal.addEventListener("click", (event) => {
  if (event.target.dataset.close === "true") closePlayer();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !modal.hidden) closePlayer();
});
document.getElementById("refreshBtn").addEventListener("click", () => fetchPage(null, true));
loadMoreBtn.addEventListener("click", () => state.cursor && fetchPage(state.cursor));
document.getElementById("searchInput").addEventListener("input", (event) => {
  clearTimeout(searchTimer);
  const value = event.target.value.trim();
  searchTimer = setTimeout(() => {
    state.query = value;
    render();
  }, 120);
});
document.getElementById("filters").addEventListener("click", (event) => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  state.filter = button.dataset.filter;
  document.querySelectorAll(".filter").forEach((el) => el.classList.toggle("active", el === button));
  render();
});
document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    document.getElementById("searchInput").focus();
  }
});
document.getElementById("year").textContent = new Date().getFullYear();

/* Warm the in-memory map from IndexedDB first so cached JPEGs apply on the very first render. */
async function warmThumbnailCache() {
  const db = await openThumbnailDB();
  if (!db) return;
  const cached = await new Promise((resolve) => {
    try {
      const request = db.transaction("thumbnails", "readonly").objectStore("thumbnails").getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
  cached.forEach((entry) => {
    if (entry?.thumbnail) state.mediaInfo.set(entry.id, { duration: entry.duration, thumbnail: entry.thumbnail });
  });
}

warmThumbnailCache().catch(() => {}).then(() => fetchPage(null, true));


/* Independent image library backed by the private R2 bucket "picture". */
const imageState = { items: [], cursor: null, hasMore: false, loading: false, query: "" };
const imageGrid = document.getElementById("imageGrid");
const imageResultLabel = document.getElementById("imageResultLabel");
const loadMoreImagesBtn = document.getElementById("loadMoreImagesBtn");
const imageErrorPanel = document.getElementById("imageErrorPanel");
const imageViewer = document.getElementById("imageViewer");
const imageViewerImage = document.getElementById("imageViewerImage");
const imageViewerCaption = document.getElementById("imageViewerCaption");

function renderImages() {
  const q = imageState.query.toLocaleLowerCase();
  const items = imageState.items.filter((item) => `${item.title} ${item.key}`.toLocaleLowerCase().includes(q));
  imageResultLabel.textContent = `${items.length.toLocaleString("vi-VN")} hình ảnh hiển thị`;
  loadMoreImagesBtn.hidden = !imageState.hasMore || Boolean(q);
  imageGrid.innerHTML = "";
  if (!items.length) {
    imageGrid.innerHTML = `<div class="empty-state">${imageState.items.length ? "Không tìm thấy hình ảnh phù hợp." : "Bucket picture hiện chưa có hình ảnh được hỗ trợ (JPG, PNG, GIF, WebP, AVIF, BMP)."}</div>`;
    return;
  }
  const fragment = document.createDocumentFragment();
  items.forEach((item) => {
    const card = document.createElement("article");
    card.className = "image-card";
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", `Xem hình ảnh ${item.title}`);
    const image = document.createElement("img");
    image.src = item.url;
    image.alt = item.title;
    image.loading = "lazy";
    image.decoding = "async";
    image.addEventListener("error", () => { image.alt = "Không thể tải hình ảnh"; card.classList.add("image-load-failed"); });
    const info = document.createElement("div");
    info.className = "image-card-info";
    const title = document.createElement("h3");
    title.className = "image-card-title";
    title.textContent = item.title;
    title.title = item.key;
    const meta = document.createElement("div");
    meta.className = "image-card-meta";
    const size = document.createElement("span");
    size.textContent = formatSize(item.size);
    const date = document.createElement("span");
    date.textContent = safeDate(item.uploaded);
    meta.append(size, date);
    info.append(title, meta);
    card.append(image, info);
    const open = () => openImageViewer(item);
    card.addEventListener("click", open);
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); }
    });
    fragment.append(card);
  });
  imageGrid.append(fragment);
}

async function fetchImages(cursor = null, reset = false) {
  if (imageState.loading) return;
  imageState.loading = true;
  imageErrorPanel.hidden = true;
  if (reset) {
    imageState.items = [];
    imageState.cursor = null;
    imageState.hasMore = false;
    imageGrid.innerHTML = '<div class="loading-card"><div class="spinner"></div><span>Đang đồng bộ hình ảnh từ R2…</span></div>';
  } else {
    loadMoreImagesBtn.disabled = true;
    loadMoreImagesBtn.textContent = "Đang tải…";
  }
  try {
    const params = new URLSearchParams({ limit: "60" });
    if (cursor) params.set("cursor", cursor);
    const response = await fetch(`/api/images?${params.toString()}`, { headers: { accept: "application/json" } });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.detail || payload.error || `HTTP ${response.status}`);
    imageState.items.push(...payload.images);
    imageState.cursor = payload.cursor;
    imageState.hasMore = Boolean(payload.truncated && payload.cursor);
    renderImages();
  } catch (error) {
    imageErrorPanel.hidden = false;
    imageErrorPanel.textContent = `Không thể tải kho hình ảnh: ${error.message}\\n\\nKiểm tra R2 binding PICTURES và bucket picture.`;
    if (!imageState.items.length) imageGrid.innerHTML = '<div class="empty-state">Không thể kết nối kho hình ảnh R2. Vui lòng thử làm mới.</div>';
  } finally {
    imageState.loading = false;
    loadMoreImagesBtn.disabled = false;
    loadMoreImagesBtn.innerHTML = 'Tải thêm hình ảnh <span>↓</span>';
  }
}

function openImageViewer(item) {
  imageViewerImage.src = item.url;
  imageViewerImage.alt = item.title;
  imageViewerCaption.textContent = item.title;
  imageViewer.hidden = false;
  document.body.style.overflow = "hidden";
}
function closeImageViewer() {
  imageViewer.hidden = true;
  imageViewerImage.removeAttribute("src");
  document.body.style.overflow = "";
}
document.getElementById("closeImageViewer").addEventListener("click", closeImageViewer);
imageViewer.addEventListener("click", (event) => {
  if (event.target.dataset.closeImage === "true") closeImageViewer();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !imageViewer.hidden) closeImageViewer();
});
document.getElementById("refreshImagesBtn").addEventListener("click", () => fetchImages(null, true));
loadMoreImagesBtn.addEventListener("click", () => imageState.cursor && fetchImages(imageState.cursor));
document.getElementById("imageSearchInput").addEventListener("input", (event) => {
  imageState.query = event.target.value.trim();
  renderImages();
});
fetchImages(null, true);
