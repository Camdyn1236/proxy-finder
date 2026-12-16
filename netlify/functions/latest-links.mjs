const YOUTUBE_HANDLES = ["Christopher2U", "iBellyGirl"];
const ITEMS_PER_SOURCE = 2;
const MAX_URL_LENGTH = 150;
const BLOCKLIST_TTL_MS = 60_000;
const BLOGGER_FEEDS = [
  "https://sktechhh.blogspot.com/feeds/posts/default?alt=atom&max-results=10",
  "https://futurebyte55.blogspot.com/feeds/posts/default?alt=atom&max-results=10",
];

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130 Safari/537.36";

const SPAM_HOSTS = [
  "googleusercontent.com",
  "ggpht.com",
  "gstatic.com",
  "blogger.com",
  "bp.blogspot.com",
];
const MEDIA_EXT = /\.(?:jpe?g|png|gif|webp|bmp|svg|ico|mp4|webm|mov|avi|mp3)(?:[?#].*)?$/i;

function decodeXml(v = "") {
  return v
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, c) => String.fromCodePoint(Number(c)))
    .replace(/&#x([\da-f]+);/gi, (_, c) => String.fromCodePoint(parseInt(c, 16)))
    .replace(/&amp;/g, "&");
}

function entriesFromFeed(xml) {
  return [...xml.matchAll(/<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi)].map(
    (m) => m[1],
  );
}

function rawTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? m[1] : "";
}

function cleanUrl(u) {
  return u.replace(/[.,!?;:'"*_]+$/g, "");
}

function normalizeUrl(value) {
  try {
    const u = new URL(value);
    u.protocol = "https:";
    u.hash = "";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    return u.toString().replace(/\/$/, "");
  } catch {
    return value;
  }
}

function isSpam(value) {
  if (value.length > MAX_URL_LENGTH) return true;
  if (/[\[\]()\s]/.test(value)) return true;
  let u;
  try {
    u = new URL(value);
  } catch {
    return true;
  }
  const host = u.hostname.toLowerCase();
  if (SPAM_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return true;
  if (/blogspot\.[a-z.]+$/.test(host) && /^\/img\//.test(u.pathname)) return true;
  if (MEDIA_EXT.test(u.pathname)) return true;
  return false;
}

function extractUrls(text) {
  const urls = new Set();
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`\\\[\]()]+/gi)) urls.add(cleanUrl(m[0]));
  for (const m of text.matchAll(
    /(?:^|[\s])((?:www\.)?(?:[a-z\d-]+\.)+[a-z]{2,}(?:\/[^\s<>"'\[\]()]*)?)/gim,
  )) {
    const d = cleanUrl(m[1]);
    if (d && !/^https?:\/\//i.test(d)) urls.add(`https://${d}`);
  }
  return [...urls];
}

// Blocklist lives in the static assets, read via the ASSETS binding.
let blocklistCache = { at: 0, patterns: [] };

async function loadBlocklist(env, request) {
  const now = Date.now();
  if (blocklistCache.at && now - blocklistCache.at < BLOCKLIST_TTL_MS) {
    return blocklistCache.patterns;
  }
  for (const name of ["/blocklist.txt", "/blocklist"]) {
    try {
      const res = await env.ASSETS.fetch(new URL(name, request.url));
      if (!res.ok) continue;
      const txt = await res.text();
      let data;
      try {
        data = JSON.parse(txt.replace(/^Value\s*\r?\n/, ""));
      } catch {
        data = txt.split(/\r?\n/); // plain-text fallback: one pattern per line
      }
      if (!Array.isArray(data)) data = [data];
      blocklistCache = {
        at: now,
        patterns: data.map((e) => String(e).trim().toLowerCase()).filter(Boolean),
      };
      break;
    } catch {
      // try next candidate path
    }
  }
  return blocklistCache.patterns;
}

function compileBlocklist(patterns) {
  return patterns.map((p) => {
    const pattern = p.replace(/^https?:\/\//, "");
    const expression = pattern.includes("*")
      ? new RegExp(
          `^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*")}(?:[?#].*)?$`,
          "i",
        )
      : null;
    return { pattern, expression };
  });
}

function isBlocked(value, rules) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return true;
  }
  const host = url.hostname.toLowerCase();
  if (/^[a-z]{2}$/i.test(host.split(".").pop() || "")) return true;
  const candidate = `${host}${url.pathname}${url.search}`.toLowerCase();
  return rules.some(({ pattern, expression }) => {
    if (expression) return expression.test(candidate);
    if (pattern.includes("/")) return candidate.includes(pattern);
    if (pattern.includes(".")) return host === pattern || host.endsWith(`.${pattern}`);
    return host.includes(pattern);
  });
}

async function fetchText(url) {
  const r = await fetch(url, {
    headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) throw new Error(`Request failed (${r.status})`);
  return r.text();
}

async function youtubeUrls(handle) {
  const page = await fetchText(`https://www.youtube.com/@${encodeURIComponent(handle)}`);
  const channelId =
    page.match(/"externalId"\s*:\s*"(UC[\w-]{22})"/)?.[1] ||
    page.match(/itemprop="channelId" content="(UC[\w-]{22})"/)?.[1] ||
    page.match(/"channelId"\s*:\s*"(UC[\w-]{22})"/)?.[1];
  if (!channelId) return [];
  const feed = await fetchText(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
  const ids = entriesFromFeed(feed)
    .map((e) => ({ id: rawTag(e, "yt:videoId").trim(), date: Date.parse(rawTag(e, "published")) || 0 }))
    .filter((v) => v.id)
    .sort((a, b) => b.date - a.date)
    .slice(0, ITEMS_PER_SOURCE)
    .map((v) => v.id);

  const lists = await Promise.all(
    ids.map(async (id) => {
      try {
        const html = await fetchText(`https://www.youtube.com/watch?v=${id}`);
        const start = html.indexOf("ytInitialPlayerResponse");
        const body = html.slice(start >= 0 ? start : 0);
        const m =
          body.match(/"shortDescription"\s*:\s*"((?:\\.|[^"\\])*)"/) ||
          body.match(/"attributedDescription"\s*:\s*\{\s*"content"\s*:\s*"((?:\\.|[^"\\])*)"/);
        let desc = "";
        if (m) {
          try {
            desc = JSON.parse(`"${m[1]}"`);
          } catch {
            desc = m[1];
          }
        }
        return extractUrls(desc);
      } catch {
        return [];
      }
    }),
  );
  return lists.flat();
}

async function bloggerUrls(feedUrl) {
  const feed = await fetchText(feedUrl);
  return entriesFromFeed(feed)
    .map((entry) => ({
      entry,
      date: Date.parse(rawTag(entry, "published") || rawTag(entry, "pubDate")) || 0,
    }))
    .sort((a, b) => b.date - a.date)
    .slice(0, ITEMS_PER_SOURCE)
    .flatMap(({ entry }) => {
      const html = decodeXml(rawTag(entry, "content") || rawTag(entry, "description"));
      const hrefs = [...html.matchAll(/href=["'](https?:[^"']+)["']/gi)].map((m) =>
        decodeXml(m[1]),
      );
      const text = html.replace(/<[^>]*>/g, " ");
      return [...hrefs, ...extractUrls(text)];
    });
}

export default {
  async fetch(request, env) {
    const [patterns, results] = await Promise.all([
      loadBlocklist(env, request),
      Promise.allSettled([
        ...BLOGGER_FEEDS.map(bloggerUrls),
        ...YOUTUBE_HANDLES.map(youtubeUrls),
      ]),
    ]);
    const rules = compileBlocklist(patterns);
    const all = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));

    const seen = new Set();
    const final = [];
    for (const raw of all) {
      const url = cleanUrl(raw);
      if (!/^https?:\/\//i.test(url) || isSpam(url) || isBlocked(url, rules)) continue;
      const key = normalizeUrl(url).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      final.push(url);
    }

    return new Response(final.join("\n"), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "public, max-age=300",
      },
    });
  },
};
