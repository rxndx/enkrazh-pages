const AUDIO = "enkrazh-audio-v1";
const STATIC = "enkrazh-static-v1"; // файлы Next.js с хешем в имени: не меняются никогда
const IMAGES = "enkrazh-images-v1"; // картинки и тайлы карты
const LIMITS = { [AUDIO]: 80, [STATIC]: 400, [IMAGES]: 2000 }; // файлов в каждом кэше
const IMAGE_TTL = 7 * 24 * 60 * 60 * 1000; // раз в неделю картинка проверяется заново
const downloads = new Map(); // чтобы один трек не качался дважды одновременно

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
    if (request.method !== "GET" || url.origin !== self.location.origin) return;

    if (/\.(mp3|m4a|ogg|opus|wav)$/i.test(url.pathname)) {
        event.respondWith(audio(event).catch(() => fetch(request)));
    } else if (url.pathname.includes("/_next/static/")) {
        event.respondWith(cached(event, STATIC, Infinity));
    } else if (/\.(webp|avif|png|jpe?g|gif|svg)$/i.test(url.pathname)) {
        event.respondWith(cached(event, IMAGES, IMAGE_TTL));
    }
});

async function save(name, url, response) {
    const cache = await caches.open(name);
    await cache.delete(url, { ignoreSearch: true, ignoreVary: true });
    await cache.put(url, response);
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