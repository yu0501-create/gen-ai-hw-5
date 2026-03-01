// ── Tool declarations (sent to Gemini so it knows what functions exist) ───────

// IMPORTANT NOTE embedded in every description:
// The user message always begins with "[CSV columns: col1, col2, ...]".
// Always copy column names character-for-character from that list.
// Never guess, abbreviate, or change capitalisation.

const COL_NOTE = 'Use the exact column name as it appears in the [CSV columns: ...] header at the top of the message — copy it character-for-character, preserving spaces and capitalisation.';

export const CSV_TOOL_DECLARATIONS = [
  {
    name: 'compute_column_stats',
    description:
      'Compute descriptive statistics (mean, median, std, min, max, count) for a numeric column. ' + COL_NOTE,
    parameters: {
      type: 'OBJECT',
      properties: {
        column: {
          type: 'STRING',
          description: 'Exact column name copied from [CSV columns: ...]. Example: if the header says "Favorite Count" pass "Favorite Count", not "favorite_count".',
        },
      },
      required: ['column'],
    },
  },
  {
    name: 'get_value_counts',
    description:
      'Count occurrences of each unique value in a column (for categorical data). ' + COL_NOTE,
    parameters: {
      type: 'OBJECT',
      properties: {
        column: {
          type: 'STRING',
          description: 'Exact column name copied from [CSV columns: ...]. ' + COL_NOTE,
        },
        top_n: { type: 'NUMBER', description: 'How many top values to return (default 10)' },
      },
      required: ['column'],
    },
  },
  {
    name: 'get_top_tweets',
    description:
      'Return the top or bottom N tweets sorted by any metric, including the computed "engagement" column ' +
      '(Favorite Count / View Count). Returns tweet text + all key metrics in a readable format. ' +
      'Use this when someone asks for the best/worst/most/least performing tweets, ' +
      'e.g. "show me the 10 most engaging tweets" or "what are the least viewed tweets". ' +
      'The "engagement" column is always available once a CSV is loaded.',
    parameters: {
      type: 'OBJECT',
      properties: {
        sort_column: {
          type: 'STRING',
          description: 'Metric to sort by. Use "engagement" for engagement ratio, or any exact column name from [CSV columns: ...].',
        },
        n: { type: 'NUMBER', description: 'Number of tweets to return (default 10).' },
        ascending: {
          type: 'BOOLEAN',
          description: 'false = highest first (top performers), true = lowest first (worst performers). Default false.',
        },
      },
      required: ['sort_column'],
    },
  },
  {
    name: 'compute_stats_json',
    description:
      'Compute descriptive statistics (mean, median, std, min, max) for a numeric field in the loaded YouTube channel JSON. Use when the user asks for stats, averages, or summary metrics.',
    parameters: {
      type: 'OBJECT',
      properties: {
        field: {
          type: 'STRING',
          description:
            'Numeric field name from the YouTube JSON, e.g., view_count, like_count, comment_count, duration.',
        },
      },
      required: ['field'],
    },
  },
  {
    name: 'plot_metric_vs_time',
    description:
      'Plot a numeric YouTube field against release_date over time. Use for "plot views over time" or "likes vs time".',
    parameters: {
      type: 'OBJECT',
      properties: {
        field: {
          type: 'STRING',
          description: 'Numeric field name from the YouTube JSON (view_count, like_count, comment_count, duration).',
        },
      },
      required: ['field'],
    },
  },
  {
    name: 'play_video',
    description:
      'Select a YouTube video to play from the loaded channel JSON by partial title, ordinal position, or most_viewed.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Partial title match for the video.' },
        ordinal: { type: 'NUMBER', description: '1-based ordinal position (e.g., 1 for first video).' },
        most_viewed: { type: 'BOOLEAN', description: 'Set true to pick the most viewed video.' },
      },
    },
  },
  {
    name: 'generateImage',
    description:
      'Generate an image from a text prompt and an anchor image. The user must provide a text prompt and drag in an anchor image.',
    parameters: {
      type: 'OBJECT',
      properties: {
        prompt: { type: 'STRING', description: 'Text prompt describing the desired image.' },
      },
      required: ['prompt'],
    },
  },
];

// ── Parse a CSV line, respecting quoted fields ────────────────────────────────

const parseLine = (line) => {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
};

// ── Parse a full CSV text into an array of row objects ────────────────────────

export const parseCsvToRows = (text) => {
  const lines = text.split('\n').filter((l) => l.trim());
  if (lines.length < 2) return { headers: [], rows: [] };
  const headers = parseLine(lines[0]).map((h) => h.replace(/^"|"$/g, ''));
  const rows = lines.slice(1).map((line) => {
    const vals = parseLine(line);
    const obj = {};
    headers.forEach((h, i) => {
      obj[h] = (vals[i] || '').replace(/^"|"$/g, '');
    });
    return obj;
  });
  return { headers, rows };
};

// ── Column lookup (case-insensitive + whitespace-tolerant) ───────────────────
// Gemini often passes column names in a slightly different case than the CSV header.
// This finds the actual header key so the lookup always works.

const resolveCol = (rows, name) => {
  if (!rows.length || !name) return name;
  const keys = Object.keys(rows[0]);
  // 1. exact match
  if (keys.includes(name)) return name;
  const norm = (s) => s.toLowerCase().replace(/[\s_-]+/g, '');
  const target = norm(name);
  // 2. normalised match
  return keys.find((k) => norm(k) === target) || name;
};

// ── Math helpers ──────────────────────────────────────────────────────────────

const numericValues = (rows, col) =>
  rows.map((r) => parseFloat(r[col])).filter((v) => !isNaN(v));

const median = (sorted) =>
  sorted.length % 2 === 0
    ? (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
    : sorted[Math.floor(sorted.length / 2)];

const fmt = (n) => +n.toFixed(4);

// ── Build a slim CSV with only the key analytical columns ────────────────────
// Extracts text, language, type, engagement metrics, and the computed engagement
// ratio. Returns a plain CSV string Gemini can read directly in its context —
// no base64 or Python needed. ~6-10k tokens for a 250-row tweet dataset.

const SLIM_PATTERNS = [
  /^text$/i,
  /^language$/i,
  /^type$/i,
  /^view.?count$/i,
  /^reply.?count$/i,
  /^retweet.?count$/i,
  /^quote.?count$/i,
  /^favorite.?count$/i,
  /^(created.?at|timestamp|date)$/i,
  /^engagement$/i,            // computed column added by enrichWithEngagement
];

export const buildSlimCsv = (rows, headers) => {
  if (!rows.length || !headers.length) return '';

  // Pick columns that match any slim pattern, preserving header order
  const slimHeaders = headers.filter((h) => SLIM_PATTERNS.some((re) => re.test(h)));
  if (!slimHeaders.length) return '';

  const escapeCell = (v) => {
    const s = String(v ?? '');
    return s.includes(',') || s.includes('"') || s.includes('\n')
      ? `"${s.replace(/"/g, '""')}"`
      : s;
  };

  const lines = [
    slimHeaders.join(','),
    ...rows.map((r) => slimHeaders.map((h) => escapeCell(r[h])).join(',')),
  ];
  return lines.join('\n');
};

// ── Enrich rows with computed engagement column ───────────────────────────────
// Adds engagement = Favorite Count / View Count to every row.
// Returns { rows: enrichedRows, headers: updatedHeaders }.
// Safe to call even if the columns aren't present (skips gracefully).

export const enrichWithEngagement = (rows, headers) => {
  if (!rows.length) return { rows, headers };

  // Auto-detect favorite and view columns
  const favCol =
    headers.find((h) => /favorite.?count/i.test(h)) ||
    headers.find((h) => /^likes?$/i.test(h));
  const viewCol =
    headers.find((h) => /view.?count/i.test(h)) ||
    headers.find((h) => /^views?$/i.test(h));

  if (!favCol || !viewCol) return { rows, headers };
  if (headers.includes('engagement')) return { rows, headers }; // already added

  const enriched = rows.map((r) => {
    const fav  = parseFloat(r[favCol]);
    const view = parseFloat(r[viewCol]);
    const eng  = !isNaN(fav) && !isNaN(view) && view > 0
      ? +(fav / view).toFixed(6)
      : null;
    return { ...r, engagement: eng };
  });

  return { rows: enriched, headers: [...headers, 'engagement'] };
};

// ── Dataset summary (auto-computed when CSV is loaded) ───────────────────────
// Returns a compact markdown string describing every column so Gemini always
// has exact column names, types, and value distributions in its context.

export const computeDatasetSummary = (rows, headers) => {
  if (!rows.length || !headers.length) return '';

  const lines = [`**Dataset: ${rows.length} rows × ${headers.length} columns**\n`];
  const numericCols = [];
  const categoricalCols = [];

  headers.forEach((h) => {
    const vals = rows.map((r) => r[h]).filter((v) => v !== '' && v !== undefined && v !== null);
    const numVals = vals.map((v) => parseFloat(v)).filter((v) => !isNaN(v));
    const numericRatio = numVals.length / (vals.length || 1);

    if (numericRatio >= 0.8 && numVals.length > 0) {
      const mean = numVals.reduce((a, b) => a + b, 0) / numVals.length;
      numericCols.push({
        name: h,
        count: numVals.length,
        mean: +mean.toFixed(2),
        min: Math.min(...numVals),
        max: Math.max(...numVals),
      });
    } else {
      const counts = {};
      vals.forEach((v) => { counts[v] = (counts[v] || 0) + 1; });
      const top = Object.entries(counts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([v, n]) => `${v} (${n})`)
        .join(', ');
      categoricalCols.push({ name: h, unique: Object.keys(counts).length, top });
    }
  });

  if (numericCols.length) {
    lines.push('**Numeric columns** (exact names — use these verbatim in tool calls):');
    numericCols.forEach((c) => {
      lines.push(`  • "${c.name}": mean=${c.mean}, min=${c.min}, max=${c.max}, n=${c.count}`);
    });
  }

  if (categoricalCols.length) {
    lines.push('\n**Categorical columns** (exact names — use these verbatim in tool calls):');
    categoricalCols.forEach((c) => {
      lines.push(`  • "${c.name}": ${c.unique} unique values — top: ${c.top}`);
    });
  }

  return lines.join('\n');
};

// ── Client-side tool executor ─────────────────────────────────────────────────

const normalizeJsonValue = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const num = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
  return Number.isNaN(num) ? null : num;
};

const extractVideoRows = (jsonData) => {
  if (!Array.isArray(jsonData)) return [];
  return jsonData.map((v, idx) => ({
    _index: idx,
    title: v.title || '',
    description: v.description || '',
    transcript: v.transcript || '',
    duration: v.duration ?? null,
    release_date: v.release_date || null,
    view_count: v.view_count ?? null,
    like_count: v.like_count ?? null,
    comment_count: v.comment_count ?? null,
    video_url: v.video_url || '',
    thumbnail_url: v.thumbnail_url || '',
  }));
};

const resolveJsonField = (field) => {
  if (!field) return field;
  const norm = field.toLowerCase().replace(/[\s_-]+/g, '');
  const map = {
    viewcount: 'view_count',
    views: 'view_count',
    likecount: 'like_count',
    likes: 'like_count',
    commentcount: 'comment_count',
    comments: 'comment_count',
    duration: 'duration',
    releasedate: 'release_date',
  };
  return map[norm] || field;
};

const parseReleaseDate = (dateStr) => {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
};

const getVideoIdFromUrl = (url) => {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.hostname === 'youtu.be') return u.pathname.split('/')[1] || null;
    const v = u.searchParams.get('v');
    if (v) return v;
    const parts = u.pathname.split('/').filter(Boolean);
    const shortsIdx = parts.indexOf('shorts');
    if (shortsIdx >= 0 && parts[shortsIdx + 1]) return parts[shortsIdx + 1];
    return null;
  } catch {
    return null;
  }
};

const sortByDate = (rows) =>
  [...rows].sort((a, b) => {
    const da = new Date(a.release_date || 0).getTime();
    const db = new Date(b.release_date || 0).getTime();
    return da - db;
  });

export const executeTool = (toolName, args, rows, jsonData = null) => {
  const safeRows = Array.isArray(rows) ? rows : [];
  const availableHeaders = safeRows.length ? Object.keys(safeRows[0]) : [];
  console.group(`[CSV Tool] ${toolName}`);
  console.log('args:', args);
  console.log('rows loaded:', safeRows.length);
  console.log('available headers:', availableHeaders);
  console.groupEnd();

  switch (toolName) {
    case 'compute_column_stats': {
      const col = resolveCol(safeRows, args.column);
      console.log(`[compute_column_stats] resolved column: "${args.column}" → "${col}"`);
      const vals = numericValues(safeRows, col);
      if (!vals.length)
        return { error: `No numeric values found in column "${col}". Available columns: ${availableHeaders.join(', ')}` };
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const sorted = [...vals].sort((a, b) => a - b);
      const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length;
      return {
        column: col,
        count: vals.length,
        mean: fmt(mean),
        median: fmt(median(sorted)),
        std: fmt(Math.sqrt(variance)),
        min: Math.min(...vals),
        max: Math.max(...vals),
      };
    }

    case 'get_value_counts': {
      const col = resolveCol(safeRows, args.column);
      console.log(`[get_value_counts] resolved column: "${args.column}" → "${col}"`);
      const topN = args.top_n || 10;
      const counts = {};
      safeRows.forEach((r) => {
        const v = r[col];
        if (v !== undefined && v !== '') counts[v] = (counts[v] || 0) + 1;
      });
      const sorted = Object.entries(counts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, topN);
      return {
        column: col,
        total_rows: safeRows.length,
        value_counts: Object.fromEntries(sorted),
      };
    }

    case 'get_top_tweets': {
      const sortCol = resolveCol(safeRows, args.sort_column) || args.sort_column;
      console.log(`[get_top_tweets] sort="${sortCol}" n=${args.n} asc=${args.ascending}`);
      const n   = args.n || 10;
      const asc = args.ascending ?? false;

      // Detect text column for display
      const textCol =
        availableHeaders.find((h) => /^text$/i.test(h)) ||
        availableHeaders.find((h) => /text|content|tweet|body/i.test(h));

      // Detect key metric columns
      const favCol  = availableHeaders.find((h) => /favorite.?count/i.test(h));
      const viewCol = availableHeaders.find((h) => /view.?count/i.test(h));
      const engCol  = availableHeaders.includes('engagement') ? 'engagement' : null;

      const sorted = [...safeRows].sort((a, b) => {
        const av = parseFloat(a[sortCol]);
        const bv = parseFloat(b[sortCol]);
        if (!isNaN(av) && !isNaN(bv)) return asc ? av - bv : bv - av;
        return 0;
      });

      const topRows = sorted.slice(0, n).map((r, i) => {
        const out = { rank: i + 1 };
        if (textCol) out.text = String(r[textCol] || '').slice(0, 150);
        if (favCol)  out[favCol]  = r[favCol];
        if (viewCol) out[viewCol] = r[viewCol];
        if (engCol)  out.engagement = r.engagement;
        return out;
      });

      if (!topRows.length)
        return { error: `No rows found. Column "${sortCol}" may not exist. Available: ${availableHeaders.join(', ')}` };

      return {
        sort_column: sortCol,
        direction: asc ? 'ascending (lowest first)' : 'descending (highest first)',
        count: topRows.length,
        tweets: topRows,
      };
    }

    default:
      break;
  }

  // ── YouTube JSON tools ─────────────────────────────────────────────────────
  const videoRows = extractVideoRows(jsonData);
  if (!videoRows.length) return { error: `Unknown tool: ${toolName}` };

  switch (toolName) {
    case 'compute_stats_json': {
      const field = resolveJsonField(args.field);
      const vals = videoRows.map((r) => normalizeJsonValue(r[field])).filter((v) => v !== null);
      if (!vals.length)
        return { error: `No numeric values found for "${field}".` };
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const sorted = [...vals].sort((a, b) => a - b);
      const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length;
      return {
        field,
        count: vals.length,
        mean: fmt(mean),
        median: fmt(median(sorted)),
        std: fmt(Math.sqrt(variance)),
        min: Math.min(...vals),
        max: Math.max(...vals),
      };
    }

    case 'plot_metric_vs_time': {
      const field = resolveJsonField(args.field);
      const items = sortByDate(
        videoRows
          .map((r) => ({
            title: r.title,
            release_date: parseReleaseDate(r.release_date),
            value: normalizeJsonValue(r[field]),
          }))
          .filter((r) => r.release_date && r.value !== null)
      );
      if (!items.length) return { error: `No data points for "${field}".` };
      return {
        _chartType: 'metric_time',
        metric: field,
        data: items.map((r) => ({
          name: new Date(r.release_date).toLocaleDateString(),
          title: r.title,
          value: r.value,
          rawDate: r.release_date,
        })),
      };
    }

    case 'play_video': {
      const { query, ordinal, most_viewed } = args || {};
      let selected = null;
      const ordered = sortByDate(videoRows);
      if (most_viewed) {
        selected = [...videoRows].sort((a, b) => (b.view_count || 0) - (a.view_count || 0))[0];
      } else if (ordinal) {
        const idx = Math.max(1, Number(ordinal)) - 1;
        selected = ordered[idx] || null;
      } else if (query) {
        const q = String(query).toLowerCase();
        selected = videoRows.find((v) => v.title.toLowerCase().includes(q));
      }
      if (!selected) return { error: 'No matching video found.' };
      const videoId = getVideoIdFromUrl(selected.video_url);
      const thumbnail =
        selected.thumbnail_url ||
        (videoId ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg` : '');
      return {
        _kind: 'video_card',
        title: selected.title,
        video_url: selected.video_url,
        thumbnail_url: thumbnail,
      };
    }

    case 'generateImage': {
      return {
        error:
          'generateImage is handled by the server image generation endpoint with an anchor image.',
      };
    }

    default:
      return { error: `Unknown tool: ${toolName}` };
  }
};
