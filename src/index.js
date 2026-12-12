const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "public, max-age=30, stale-while-revalidate=120",
  "x-content-type-options": "nosniff"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function encodeObjectKey(key) {
  return key.split("/").map((part) => encodeURIComponent(part)).join("/");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return json({
        ok: true,
        service: "FilmCloudflare",
        bucket: "lol",
        time: new Date().toISOString()
      });
    }

    if (url.pathname === "/api/images") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      if (!env.PICTURES) return json({ error: "R2 binding PICTURES is not configured" }, 500);
      const cursor = url.searchParams.get("cursor") || undefined;
      const prefix = url.searchParams.get("prefix") || undefined;
      const limitParam = Number(url.searchParams.get("limit") || 60);
      const limit = Math.min(Math.max(Number.isFinite(limitParam) ? limitParam : 60, 1), 100);
      try {
        const listed = await env.PICTURES.list({ limit, cursor, prefix });
        const images = listed.objects
          .filter((object) => /\.(jpe?g|png|gif|webp|avif|bmp)$/i.test(object.key))
          .map((object) => {
            const name = object.key.split("/").pop() || object.key;
            return {
              key: object.key,
              title: name.replace(/\.[^.]+$/, ""),
              size: object.size,
              uploaded: object.uploaded ? object.uploaded.toISOString() : null,
              etag: object.etag,
              url: `/media/picture/${encodeObjectKey(object.key)}`
            };
          });
        return json({ images, truncated: listed.truncated, cursor: listed.truncated ? listed.cursor : null, count: images.length });
      } catch (error) {
        return json({ error: "Không thể đọc danh sách hình ảnh từ R2.", detail: error instanceof Error ? error.message : String(error) }, 500);
      }
    }

    if (url.pathname.startsWith("/media/picture/")) {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
      if (!env.PICTURES) return new Response("R2 binding PICTURES is not configured", { status: 500 });
      let key;
      try {
        key = url.pathname.slice("/media/picture/".length).split("/").map(decodeURIComponent).join("/");
      } catch {
        return new Response("Invalid object key", { status: 400 });
      }
      if (!key) return new Response("Missing object key", { status: 400 });
      try {
        const object = await env.PICTURES.get(key);
        if (!object) return new Response("Image not found", { status: 404 });
        const headers = new Headers();
        object.writeHttpMetadata(headers);
        headers.set("etag", object.httpEtag);
        headers.set("cache-control", "public, max-age=3600, stale-while-revalidate=86400");
        headers.set("x-content-type-options", "nosniff");
        if (!headers.has("content-type")) {
          const ext = key.split(".").pop().toLowerCase();
          const types = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp" };
          headers.set("content-type", types[ext] || "application/octet-stream");
        }
        if (request.method === "HEAD") return new Response(null, { headers });
        return new Response(object.body, { headers });
      } catch (error) {
        return new Response(error instanceof Error ? error.message : "Unable to read image", { status: 500 });
      }
    }

    if (url.pathname === "/api/videos") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }

      if (!env.MOVIES || !env.PUBLIC_R2_BASE_URL) {
        return json({ error: "R2 binding or public base URL is not configured" }, 500);
      }

      const cursor = url.searchParams.get("cursor") || undefined;
      const prefix = url.searchParams.get("prefix") || undefined;
      const limitParam = Number(url.searchParams.get("limit") || 48);
      const limit = Math.min(Math.max(Number.isFinite(limitParam) ? limitParam : 48, 1), 100);

      try {
        const listed = await env.MOVIES.list({
          limit,
          cursor,
          prefix
        });

        const base = env.PUBLIC_R2_BASE_URL.replace(/\/+$/, "");
        const videos = listed.objects
          .filter((object) => /\.mp4$/i.test(object.key))
          .map((object) => {
            const name = object.key.split("/").pop() || object.key;
            const folder = object.key.includes("/")
              ? object.key.slice(0, object.key.lastIndexOf("/"))
              : "Phim lẻ";

            return {
              key: object.key,
              title: name.replace(/\.mp4$/i, ""),
              category: folder,
              size: object.size,
              uploaded: object.uploaded ? object.uploaded.toISOString() : null,
              etag: object.etag,
              url: `${base}/${encodeObjectKey(object.key)}`
            };
          });

        return json({
          videos,
          truncated: listed.truncated,
          cursor: listed.truncated ? listed.cursor : null,
          count: videos.length
        });
      } catch (error) {
        return json({
          error: "Không thể đọc danh sách video từ R2.",
          detail: error instanceof Error ? error.message : String(error)
        }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
