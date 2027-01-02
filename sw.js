const AUDIO = "enkrazh-audio-v1";
const STATIC = "enkrazh-static-v1"; // файлы Next.js с хешем в имени: не меняются никогда
const IMAGES = "enkrazh-images-v1"; // картинки и тайлы карты
const LIMITS = { [AUDIO]: 80, [STATIC]: 400, [IMAGES]: 2000 }; // файлов в каждом кэше
const IMAGE_TTL = 7 * 24 * 60 * 60 * 1000; // раз в неделю картинка проверяется заново
const downloads = new Map(); // чтобы один трек не качался дважды одновременно

// чужие сайты, картинки с которых тоже кладём в кэш
const IMAGE_HOSTS = /(^|\.)(googleusercontent\.com|drive\.google\.com)$/;
let imageSaves = 0;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
    event.waitUntil((async () => {
        for (const name of await caches.keys()) {
            if (name.startsWith("enkrazh-") && !(name in LIMITS)) await caches.delete(name);
        }
        await self.clients.claim();
    })());
});

self.addEventListener("fetch", (event) => {
    const { request } = event;
    const url = new URL(request.url);
    if (request.method !== "GET") return;

    const own = url.origin === self.location.origin;
    const isImage = request.destination === "image" || /\.(webp|avif|png|jpe?g|gif|svg)$/i.test(url.pathname);

    if (!own) {
        if (isImage && IMAGE_HOSTS.test(url.hostname)) event.respondWith(image(event, false));
        return;
    }

    if (/\.(mp3|m4a|ogg|opus|wav)$/i.test(url.pathname)) {
        event.respondWith(audio(event).catch(() => fetch(request)));
    } else if (url.pathname.includes("/_next/static/")) {
        event.respondWith(cached(event, STATIC, Infinity));
    } else if (isImage) {
        event.respondWith(image(event, true));
    }
});

async function save(name, url, response) {
    const cache = await caches.open(name);
    const ignoreSearch = new URL(url).origin === self.location.origin;
    await cache.delete(url, { ignoreSearch, ignoreVary: true });
    await cache.put(url, response);
    if (name === IMAGES && ++imageSaves % 25 !== 1) return;
    const keys = await cache.keys();
    await Promise.all(keys.slice(0, Math.max(0, keys.length - LIMITS[name])).map((k) => cache.delete(k)));
}

const find = async (name, url) => (await caches.open(name)).match(url, { ignoreVary: true });

async function cached(event, name, ttl) {
    const { request } = event;
    const hit = await find(name, request.url);
    if (hit && (ttl === Infinity || Date.now() - Date.parse(hit.headers.get("date") || 0) < ttl)) return hit;
    try {
        const response = await fetch(request);
        if (response.status === 200) event.waitUntil(save(name, request.url, response.clone()).catch(() => {}));
        return response;
    } catch (error) {
        if (hit) return hit;
        throw error;
    }
}

// картинка из кэша отдаётся сразу, а устаревшая обновляется в фоне
async function image(event, own) {
    const { url } = event.request;
    const hit = await find(IMAGES, url);
    if (!hit) return download(event, own).catch(() => fetch(event.request));

    const savedAt = Number(hit.headers.get("x-saved-at")) || Date.parse(hit.headers.get("date") || 0);
    if (Date.now() - savedAt >= IMAGE_TTL) event.waitUntil(download(event, own).catch(() => {}));
    return hit;
}

async function download(event, own) {
    const { url } = event.request;
    // чужие картинки просим через CORS: «непрозрачные» ответы браузер считает
    // за несколько мегабайт каждый, и место в кэше быстро кончается
    const options = own ? { cache: "no-cache" } : { cache: "no-cache", mode: "cors", credentials: "omit", referrerPolicy: "no-referrer" };
    const response = await fetch(url, options);
    if (response.status === 200) {
        const copy = response.clone();
        const headers = new Headers(copy.headers);
        headers.set("x-saved-at", String(Date.now()));
        event.waitUntil(save(IMAGES, url, new Response(copy.body, { headers })).catch(() => {}));
    }
    return response;
}

async function audio(event) {
    const url = event.request.url;
    const range = event.request.headers.get("range");

    let hit = await find(AUDIO, url);
    if (!hit && downloads.has(url)) {
        await downloads.get(url);
        hit = await find(AUDIO, url);
    }
    if (hit) return slice(hit, range);

    const request = fetch(url);
    const saving = request
        .then((r) => (r.status === 200 ? save(AUDIO, url, r.clone()) : undefined))
        .catch(() => {})
        .finally(() => downloads.delete(url));
    downloads.set(url, saving);
    event.waitUntil(saving);

    const response = await request;
    if (response.status !== 200) return response;
    const size = Number(response.headers.get("content-length"));
    const compressed = response.headers.has("content-encoding");

    if (!range) return response;
    if (range === "bytes=0-" && size && !compressed) {
        const headers = new Headers(response.headers);
        headers.set("content-range", `bytes 0-${size - 1}/${size}`);
        headers.set("accept-ranges", "bytes");
        return new Response(response.body, { status: 206, headers });
    }
    return slice(response, range);
}

async function slice(response, range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range || "");
    if (!match || (!match[1] && !match[2])) return response;
    const blob = await response.blob();
    const start = match[1] ? Number(match[1]) : Math.max(0, blob.size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(Number(match[2]), blob.size - 1) : blob.size - 1;
    if (start > end) {
        return new Response(null, { status: 416, headers: { "content-range": `bytes */${blob.size}` } });
    }
    return new Response(blob.slice(start, end + 1), {
        status: 206,
        headers: {
            "content-type": response.headers.get("content-type") || "audio/mpeg",
            "content-length": String(end - start + 1),
            "content-range": `bytes ${start}-${end}/${blob.size}`,
            "accept-ranges": "bytes",
        },
    });
}