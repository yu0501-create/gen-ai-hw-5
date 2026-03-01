const API =
  process.env.REACT_APP_API_URL ||
  (typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
    ? 'http://127.0.0.1:3001'
    : '');

const api = async (path, options = {}) => {
  const res = await fetch(`${API}${path}`, {
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json', ...options.headers },
    ...options,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text || res.statusText);
  return text ? JSON.parse(text) : {};
};

export const downloadChannelData = async (channelUrl, maxVideos = 10) => {
  return api('/api/youtube/channel', {
    method: 'POST',
    body: JSON.stringify({ channelUrl, maxVideos }),
  });
};

export const requestGeneratedImage = async (prompt, anchorImage) => {
  return api('/api/tools/generate-image', {
    method: 'POST',
    body: JSON.stringify({ prompt, anchorImage }),
  });
};
