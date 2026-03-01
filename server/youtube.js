const { YoutubeTranscript } = require('youtube-transcript');

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const YT_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

const fetchHtml = async (url) => {
  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  if (!res.ok) throw new Error(`Failed to fetch ${url} (status ${res.status})`);
  return res.text();
};

const parseCount = (raw) => {
  if (!raw) return null;
  const text = String(raw).replace(/[^0-9.,KMB]/gi, '').trim();
  if (!text) return null;
  const match = text.match(/([\d,.]+)\s*([KMB])?/i);
  if (!match) return null;
  const num = parseFloat(match[1].replace(/,/g, ''));
  if (Number.isNaN(num)) return null;
  const suffix = (match[2] || '').toUpperCase();
  const multiplier = suffix === 'K' ? 1e3 : suffix === 'M' ? 1e6 : suffix === 'B' ? 1e9 : 1;
  return Math.round(num * multiplier);
};

const extractJsonFrom = (text, startIndex) => {
  let i = startIndex;
  while (i < text.length && text[i] !== '{' && text[i] !== '[') i += 1;
  if (i >= text.length) return null;
  const open = text[i];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let j = i; j < text.length; j += 1) {
    const ch = text[j];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\') {
      escape = true;
      continue;
    }
    if (ch === '"' && !escape) {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === open) depth += 1;
    if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        const raw = text.slice(i, j + 1);
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
};

const extractJsonVar = (html, varName) => {
  const patterns = [
    `${varName} =`,
    `var ${varName} =`,
    `window["${varName}"] =`,
    `window['${varName}'] =`,
  ];
  for (const token of patterns) {
    const idx = html.indexOf(token);
    if (idx !== -1) {
      const json = extractJsonFrom(html, idx + token.length);
      if (json) return json;
    }
  }
  return null;
};

const collectVideoRenderers = (node, out) => {
  if (!node) return;
  if (Array.isArray(node)) {
    node.forEach((child) => collectVideoRenderers(child, out));
    return;
  }
  if (typeof node !== 'object') return;

  if (node.videoRenderer) out.push(node.videoRenderer);
  if (node.gridVideoRenderer) out.push(node.gridVideoRenderer);
  if (node.richItemRenderer?.content?.videoRenderer)
    out.push(node.richItemRenderer.content.videoRenderer);

  Object.values(node).forEach((child) => collectVideoRenderers(child, out));
};

const findFirst = (node, predicate) => {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findFirst(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (typeof node !== 'object') return null;
  if (predicate(node)) return node;
  for (const child of Object.values(node)) {
    const found = findFirst(child, predicate);
    if (found) return found;
  }
  return null;
};

const normalizeChannelUrl = (input) => {
  if (!input) return null;
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (!YT_HOSTS.has(url.hostname)) return null;
  if (!url.pathname || url.pathname === '/') return null;
  return `https://${url.hostname}${url.pathname}`;
};

const getVideoId = (renderer) => renderer.videoId || renderer?.navigationEndpoint?.watchEndpoint?.videoId;

const getVideoTitle = (renderer) => {
  const t = renderer?.title?.runs?.[0]?.text || renderer?.title?.simpleText;
  return t || '';
};

const getThumbnail = (renderer) => {
  const thumbs = renderer?.thumbnail?.thumbnails || [];
  return thumbs.length ? thumbs[thumbs.length - 1].url : null;
};

const fetchVideoDetails = async (videoId) => {
  const html = await fetchHtml(`https://www.youtube.com/watch?v=${videoId}`);
  const player = extractJsonVar(html, 'ytInitialPlayerResponse');
  const initialData = extractJsonVar(html, 'ytInitialData');

  const details = player?.videoDetails || {};
  const micro = player?.microformat?.playerMicroformatRenderer || {};

  let likeCount = null;
  let commentCount = null;

  if (initialData) {
    const primaryInfo = findFirst(initialData, (n) => n.videoPrimaryInfoRenderer);
    const renderer = primaryInfo?.videoPrimaryInfoRenderer;
    const buttons = renderer?.videoActions?.menuRenderer?.topLevelButtons || [];
    const likeText =
      buttons
        .map((b) => b.toggleButtonRenderer?.defaultText?.simpleText)
        .find(Boolean) ||
      buttons
        .map((b) => b.toggleButtonRenderer?.accessibility?.label)
        .find(Boolean) ||
      buttons
        .map((b) => b.toggleButtonRenderer?.defaultText?.accessibility?.accessibilityData?.label)
        .find(Boolean);
    likeCount = parseCount(likeText);

    const commentNode = findFirst(initialData, (n) => n.commentsEntryPointHeaderRenderer);
    const commentText =
      commentNode?.commentsEntryPointHeaderRenderer?.commentCount?.simpleText ||
      commentNode?.commentsEntryPointHeaderRenderer?.commentCount?.runs?.[0]?.text;
    commentCount = parseCount(commentText);
  }

  return {
    title: details.title || '',
    description: details.shortDescription || '',
    duration: details.lengthSeconds ? Number(details.lengthSeconds) : null,
    release_date: micro.publishDate || micro.uploadDate || null,
    view_count: details.viewCount ? Number(details.viewCount) : null,
    like_count: likeCount,
    comment_count: commentCount,
    thumbnail_url: details.thumbnail?.thumbnails?.slice(-1)?.[0]?.url || null,
  };
};

const fetchTranscript = async (videoId) => {
  try {
    const parts = await YoutubeTranscript.fetchTranscript(videoId);
    return parts.map((p) => p.text).join(' ');
  } catch {
    return null;
  }
};

const downloadChannelData = async (channelUrl, maxVideos = 10) => {
  const normalized = normalizeChannelUrl(channelUrl);
  if (!normalized) throw new Error('Please provide a valid YouTube channel URL.');

  const html = await fetchHtml(`${normalized.replace(/\/$/, '')}/videos`);
  const initialData = extractJsonVar(html, 'ytInitialData');
  if (!initialData) throw new Error('Unable to read channel data from YouTube.');

  const renderers = [];
  collectVideoRenderers(initialData, renderers);
  const videoIds = [];
  for (const r of renderers) {
    const id = getVideoId(r);
    if (id && !videoIds.includes(id)) videoIds.push(id);
    if (videoIds.length >= maxVideos) break;
  }

  if (!videoIds.length) throw new Error('No videos found for that channel.');

  const results = [];
  for (const id of videoIds) {
    const base = await fetchVideoDetails(id);
    const transcript = await fetchTranscript(id);
    results.push({
      title: base.title,
      description: base.description,
      transcript: transcript || null,
      duration: base.duration,
      release_date: base.release_date,
      view_count: base.view_count,
      like_count: base.like_count,
      comment_count: base.comment_count,
      video_url: `https://www.youtube.com/watch?v=${id}`,
      thumbnail_url: base.thumbnail_url,
    });
  }

  return results;
};

module.exports = { downloadChannelData };
