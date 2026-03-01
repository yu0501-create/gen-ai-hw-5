import { useState, useEffect, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { streamChat, chatWithCsvTools, CODE_KEYWORDS } from '../services/gemini';
import {
  parseCsvToRows,
  executeTool,
  computeDatasetSummary,
  enrichWithEngagement,
  buildSlimCsv,
} from '../services/csvTools';
import {
  getSessions,
  createSession,
  deleteSession,
  saveMessage,
  loadMessages,
  getUserProfile,
} from '../services/mongoApi';
import { downloadChannelData, requestGeneratedImage } from '../services/youtubeApi';
import EngagementChart from './EngagementChart';
import MetricTimeChart from './MetricTimeChart';
import './Chat.css';

// ── Helpers ───────────────────────────────────────────────────────────────────

const chatTitle = () => {
  const d = new Date();
  return `Chat · ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
};

// Encode a string to base64 safely (handles unicode/emoji in tweet text etc.)
const toBase64 = (str) => {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
};

const parseCSV = (text) => {
  const lines = text.split('\n').filter((l) => l.trim());
  if (!lines.length) return null;
  const headers = lines[0].split(',').map((h) => h.trim().replace(/^"|"$/g, ''));
  const rowCount = lines.length - 1;

  // Short human-readable preview (header + first 5 rows) for context
  const preview = lines.slice(0, 6).join('\n');

  // Full CSV as base64 — avoids ALL string-escaping issues in Python code execution
  // (tweet text with quotes, apostrophes, emojis, etc. all break triple-quoted strings)
  const raw = text.length > 500000 ? text.slice(0, 500000) : text;
  const base64 = toBase64(raw);
  const truncated = text.length > 500000;

  return { headers, rowCount, preview, base64, truncated };
};

// Extract plain text from a message (for history only — never returns base64)
const messageText = (m) => {
  if (m.parts) return m.parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  return m.content || '';
};

// ── Structured part renderer (code execution responses) ───────────────────────

function StructuredParts({ parts }) {
  return (
    <>
      {parts.map((part, i) => {
        if (part.type === 'text' && part.text?.trim()) {
          return (
            <div key={i} className="part-text">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{part.text}</ReactMarkdown>
            </div>
          );
        }
        if (part.type === 'code') {
          return (
            <div key={i} className="part-code">
              <div className="part-code-header">
                <span className="part-code-lang">
                  {part.language === 'PYTHON' ? 'Python' : part.language}
                </span>
              </div>
              <pre className="part-code-body">
                <code>{part.code}</code>
              </pre>
            </div>
          );
        }
        if (part.type === 'result') {
          const ok = part.outcome === 'OUTCOME_OK';
          return (
            <div key={i} className="part-result">
              <div className="part-result-header">
                <span className={`part-result-badge ${ok ? 'ok' : 'err'}`}>
                  {ok ? '✓ Output' : '✗ Error'}
                </span>
              </div>
              <pre className="part-result-body">{part.output}</pre>
            </div>
          );
        }
        if (part.type === 'image') {
          return (
            <img
              key={i}
              src={`data:${part.mimeType};base64,${part.data}`}
              alt="Generated plot"
              className="part-image"
            />
          );
        }
        return null;
      })}
    </>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export default function Chat({ user, onLogout }) {
  const username = user?.username;
  const [userProfile, setUserProfile] = useState({
    firstName: user?.firstName || '',
    lastName: user?.lastName || '',
  });
  const [sessions, setSessions] = useState([]);
  const [activeSessionId, setActiveSessionId] = useState(null);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [images, setImages] = useState([]);
  const [csvContext, setCsvContext] = useState(null);     // pending attachment chip
  const [sessionCsvRows, setSessionCsvRows] = useState(null);    // parsed rows for JS tools
  const [sessionCsvHeaders, setSessionCsvHeaders] = useState(null); // headers for tool routing
  const [csvDataSummary, setCsvDataSummary] = useState(null);    // auto-computed column stats summary
  const [sessionSlimCsv, setSessionSlimCsv] = useState(null);   // key-columns CSV string sent directly to Gemini
  const [jsonContext, setJsonContext] = useState(null); // pending JSON attachment
  const [sessionJsonData, setSessionJsonData] = useState(null); // parsed YouTube channel JSON
  const [sessionJsonBase64, setSessionJsonBase64] = useState(null);
  const [jsonTruncated, setJsonTruncated] = useState(false);
  const [jsonError, setJsonError] = useState('');
  const [activeTab, setActiveTab] = useState('chat');
  const [channelUrl, setChannelUrl] = useState('');
  const [maxVideos, setMaxVideos] = useState(10);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [downloadError, setDownloadError] = useState('');
  const [downloadResult, setDownloadResult] = useState(null);
  const [streaming, setStreaming] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [openMenuId, setOpenMenuId] = useState(null);
  const [lightbox, setLightbox] = useState(null);

  const bottomRef = useRef(null);
  const inputRef = useRef(null);
  const abortRef = useRef(false);
  const fileInputRef = useRef(null);
  // Set to true immediately before setActiveSessionId() is called during a send
  // so the messages useEffect knows to skip the reload (streaming is in progress).
  const justCreatedSessionRef = useRef(false);

  // On login: load sessions from DB; 'new' means an unsaved pending chat
  useEffect(() => {
    const init = async () => {
      try {
        const list = await getSessions(username);
        setSessions(list);
      } catch {
        setSessions([]);
      } finally {
        setActiveSessionId('new'); // always start with a fresh empty chat on login
      }
    };
    init();
  }, [username]);

  useEffect(() => {
    const hydrateProfile = async () => {
      if (!username) return;
      if (user?.firstName || user?.lastName) return;
      try {
        const profile = await getUserProfile(username);
        setUserProfile({
          firstName: profile.firstName || '',
          lastName: profile.lastName || '',
        });
      } catch {
        // ignore missing profile
      }
    };
    hydrateProfile();
  }, [username, user]);

  useEffect(() => {
    const saved = localStorage.getItem('chatapp_json_data');
    if (!saved) return;
    try {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) {
        setSessionJsonData(parsed);
        setJsonContext({ name: 'saved_channel_data.json', size: saved.length });
      }
    } catch {
      // ignore corrupt JSON
    }
  }, []);

  useEffect(() => {
    if (!sessionJsonData) return;
    try {
      localStorage.setItem('chatapp_json_data', JSON.stringify(sessionJsonData));
    } catch {
      // ignore storage failures
    }
  }, [sessionJsonData]);

  useEffect(() => {
    if (!sessionJsonData) {
      setSessionJsonBase64(null);
      setJsonTruncated(false);
      return;
    }
    try {
      const raw = JSON.stringify(sessionJsonData);
      const truncated = raw.length > 500000;
      const payload = truncated ? raw.slice(0, 500000) : raw;
      setSessionJsonBase64(toBase64(payload));
      setJsonTruncated(truncated);
    } catch {
      setSessionJsonBase64(null);
      setJsonTruncated(false);
    }
  }, [sessionJsonData]);

  useEffect(() => {
    if (!activeSessionId || activeSessionId === 'new') {
      setMessages([]);
      return;
    }
    if (String(activeSessionId).startsWith('local-')) {
      return;
    }
    // If a session was just created during an active send, messages are already
    // in state and streaming is in progress — don't wipe them.
    if (justCreatedSessionRef.current) {
      justCreatedSessionRef.current = false;
      return;
    }
    setMessages([]);
    loadMessages(activeSessionId).then(setMessages);
  }, [activeSessionId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  useEffect(() => {
    if (!openMenuId) return;
    const handler = () => setOpenMenuId(null);
    document.addEventListener('click', handler);
    return () => document.removeEventListener('click', handler);
  }, [openMenuId]);

  // ── Session management ──────────────────────────────────────────────────────

  const handleNewChat = () => {
    setActiveSessionId('new');
    setMessages([]);
    setInput('');
    setImages([]);
    setCsvContext(null);
    setSessionCsvRows(null);
    setSessionCsvHeaders(null);
    setJsonContext(null);
    setSessionJsonData(null);
    setJsonError('');
  };

  const handleSelectSession = (sessionId) => {
    if (sessionId === activeSessionId) return;
    setActiveSessionId(sessionId);
    setInput('');
    setImages([]);
    setCsvContext(null);
    setSessionCsvRows(null);
    setSessionCsvHeaders(null);
    setJsonContext(null);
    setSessionJsonData(null);
    setJsonError('');
  };

  const handleDeleteSession = async (sessionId, e) => {
    e.stopPropagation();
    setOpenMenuId(null);
    await deleteSession(sessionId);
    const remaining = sessions.filter((s) => s.id !== sessionId);
    setSessions(remaining);
    if (activeSessionId === sessionId) {
      setActiveSessionId(remaining.length > 0 ? remaining[0].id : 'new');
      setMessages([]);
    }
  };

  // ── File handling ───────────────────────────────────────────────────────────

  const fileToBase64 = (file) =>
    new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result.split(',')[1]);
      r.onerror = reject;
      r.readAsDataURL(file);
    });

  const fileToText = (file) =>
    new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsText(file);
    });

  const handleDrop = async (e) => {
    e.preventDefault();
    setDragOver(false);
    const files = [...e.dataTransfer.files];

    const csvFiles = files.filter((f) => f.name.endsWith('.csv') || f.type === 'text/csv');
    const jsonFiles = files.filter((f) => f.name.endsWith('.json') || f.type === 'application/json');
    const imageFiles = files.filter((f) => f.type.startsWith('image/'));

    if (csvFiles.length > 0) {
      const file = csvFiles[0];
      const text = await fileToText(file);
      const parsed = parseCSV(text);
      if (parsed) {
        setCsvContext({ name: file.name, ...parsed });
        // Parse rows, add computed engagement col, build summary + slim CSV
        const raw = parseCsvToRows(text);
        const { rows, headers } = enrichWithEngagement(raw.rows, raw.headers);
        setSessionCsvHeaders(headers);
        setSessionCsvRows(rows);
        setCsvDataSummary(computeDatasetSummary(rows, headers));
        setSessionSlimCsv(buildSlimCsv(rows, headers));
      }
    }

    if (jsonFiles.length > 0) {
      const file = jsonFiles[0];
      try {
        const text = await fileToText(file);
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed)) throw new Error('JSON must be an array of video objects.');
        setJsonContext({ name: file.name, size: file.size });
        setSessionJsonData(parsed);
        setJsonError('');
      } catch (err) {
        setJsonError(err.message || 'Failed to parse JSON.');
        setJsonContext(null);
        setSessionJsonData(null);
      }
    }

    if (imageFiles.length > 0) {
      const newImages = await Promise.all(
        imageFiles.map(async (f) => ({
          data: await fileToBase64(f),
          mimeType: f.type,
          name: f.name,
        }))
      );
      setImages((prev) => [...prev, ...newImages]);
    }
  };

  const handleFileSelect = async (e) => {
    const files = [...e.target.files];
    e.target.value = '';

    const csvFiles = files.filter((f) => f.name.endsWith('.csv') || f.type === 'text/csv');
    const jsonFiles = files.filter((f) => f.name.endsWith('.json') || f.type === 'application/json');
    const imageFiles = files.filter((f) => f.type.startsWith('image/'));

    if (csvFiles.length > 0) {
      const text = await fileToText(csvFiles[0]);
      const parsed = parseCSV(text);
      if (parsed) {
        setCsvContext({ name: csvFiles[0].name, ...parsed });
        const raw = parseCsvToRows(text);
        const { rows, headers } = enrichWithEngagement(raw.rows, raw.headers);
        setSessionCsvHeaders(headers);
        setSessionCsvRows(rows);
        setCsvDataSummary(computeDatasetSummary(rows, headers));
        setSessionSlimCsv(buildSlimCsv(rows, headers));
      }
    }

    if (jsonFiles.length > 0) {
      try {
        const text = await fileToText(jsonFiles[0]);
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed)) throw new Error('JSON must be an array of video objects.');
        setJsonContext({ name: jsonFiles[0].name, size: jsonFiles[0].size });
        setSessionJsonData(parsed);
        setJsonError('');
      } catch (err) {
        setJsonError(err.message || 'Failed to parse JSON.');
        setJsonContext(null);
        setSessionJsonData(null);
      }
    }
    if (imageFiles.length > 0) {
      const newImages = await Promise.all(
        imageFiles.map(async (f) => ({
          data: await fileToBase64(f),
          mimeType: f.type,
          name: f.name,
        }))
      );
      setImages((prev) => [...prev, ...newImages]);
    }
  };

  // ── Stop generation ─────────────────────────────────────────────────────────

  const handlePaste = async (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageItems = items.filter((item) => item.type.startsWith('image/'));
    if (!imageItems.length) return;
    e.preventDefault();
    const newImages = await Promise.all(
      imageItems.map(
        (item) =>
          new Promise((resolve) => {
            const file = item.getAsFile();
            if (!file) return resolve(null);
            const reader = new FileReader();
            reader.onload = () =>
              resolve({ data: reader.result.split(',')[1], mimeType: file.type, name: 'pasted-image' });
            reader.readAsDataURL(file);
          })
      )
    );
    setImages((prev) => [...prev, ...newImages.filter(Boolean)]);
  };

  const handleStop = () => {
    abortRef.current = true;
  };

  // ── Send message ────────────────────────────────────────────────────────────

  const handleSend = async () => {
    const text = input.trim();
    if ((!text && !images.length && !csvContext && !jsonContext) || streaming) return;
    if (!activeSessionId) setActiveSessionId('new');
    const capturedImages = [...images];

    const isFirstAssistantMessage = messages.every((m) => m.role !== 'model');

    // Lazily create the session in DB on the very first message
    let sessionId = activeSessionId || 'new';
    if (sessionId === 'new') {
      const title = chatTitle();
      try {
        const { id } = await createSession(username, 'lisa', title);
        sessionId = id;
        justCreatedSessionRef.current = true; // tell useEffect to skip the reload
        setActiveSessionId(id);
        setSessions((prev) => [
          { id, agent: 'lisa', title, createdAt: new Date().toISOString(), messageCount: 0 },
          ...prev,
        ]);
      } catch {
        sessionId = `local-${Date.now()}`;
        justCreatedSessionRef.current = true;
        setActiveSessionId(sessionId);
        setSessions((prev) => [
          { id: sessionId, agent: 'lisa', title, createdAt: new Date().toISOString(), messageCount: 0 },
          ...prev,
        ]);
      }
    }

    // ── Routing intent (computed first so we know whether Python/base64 is needed) ──
    // PYTHON_ONLY = things the client tools genuinely cannot produce
    const PYTHON_ONLY_KEYWORDS = /\b(regression|scatter|histogram|seaborn|matplotlib|numpy|time.?series|heatmap|box.?plot|violin|distribut|linear.?model|logistic|forecast|trend.?line)\b/i;
    const wantPythonOnly = PYTHON_ONLY_KEYWORDS.test(text);
    const wantsImageGeneration = /\b(generate|create|make|edit)\b.*\bimage\b/i.test(text);
    const wantCode = CODE_KEYWORDS.test(text) && !sessionCsvRows && !sessionJsonData;
    const capturedCsv = csvContext;
    const capturedJson = jsonContext;
    // Base64 is only worth sending when Gemini will actually run Python
    const needsBase64 = !!capturedCsv && wantPythonOnly;
    // Mode selection:
    //   useTools        — CSV loaded + no Python needed → client-side JS tools (free, fast)
    //   useCodeExecution — Python explicitly needed (regression, histogram, etc.)
    //   else            — Google Search streaming (also used for "tell me about this file")
    const useTools = (sessionCsvRows || sessionJsonData) && !wantPythonOnly && !wantCode;
    const useCodeExecution = wantPythonOnly || wantCode;

    // ── Build prompt ─────────────────────────────────────────────────────────
    // sessionSummary: auto-computed column stats, included with every message
    const sessionSummary = csvDataSummary || '';
    // slimCsv: key columns only (text, type, metrics, engagement) as plain readable CSV
    // ~6-10k tokens — Gemini reads it directly so it can answer from context or call tools
    const slimCsvBlock = sessionSlimCsv
      ? `\n\nFull dataset (key columns):\n\`\`\`csv\n${sessionSlimCsv}\n\`\`\``
      : '';

    const csvPrefix = capturedCsv
      ? needsBase64
        // Python path: send base64 so Gemini can load it with pandas
        ? `[CSV File: "${capturedCsv.name}" | ${capturedCsv.rowCount} rows | Columns: ${capturedCsv.headers.join(', ')}]

${sessionSummary}${slimCsvBlock}

IMPORTANT — to load the full data in Python use this exact pattern:
\`\`\`python
import pandas as pd, io, base64
df = pd.read_csv(io.BytesIO(base64.b64decode("${capturedCsv.base64}")))
\`\`\`

---

`
        // Standard path: plain CSV text — no encoding needed
        : `[CSV File: "${capturedCsv.name}" | ${capturedCsv.rowCount} rows | Columns: ${capturedCsv.headers.join(', ')}]

${sessionSummary}${slimCsvBlock}

---

`
      : sessionSummary
      ? `[CSV columns: ${sessionCsvHeaders?.join(', ')}]\n\n${sessionSummary}\n\n---\n\n`
      : '';

    const needsJsonBase64 = (sessionJsonData || capturedJson) && useCodeExecution && sessionJsonBase64;
    const jsonIntro = capturedJson
      ? `[YouTube JSON file: "${capturedJson.name}" | ${sessionJsonData?.length || 0} videos]`
      : sessionJsonData?.length
      ? `[YouTube JSON loaded: ${sessionJsonData.length} videos]`
      : '';
    const jsonDetails =
      'YouTube JSON is an array of objects with fields like title, description, transcript, duration, release_date,\n' +
      'view_count, like_count, comment_count, video_url, thumbnail_url. Use tool calls for stats/plots.\n\n';
    const jsonPythonBlock = needsJsonBase64
      ? `IMPORTANT — to load the full JSON in Python use this exact pattern:
\`\`\`python
import json, base64
json_str = base64.b64decode("${sessionJsonBase64}").decode("utf-8")
data = json.loads(json_str)
\`\`\`
${jsonTruncated ? '\nNOTE: JSON was truncated to the first 500k characters.\n' : ''}\n`
      : '';
    const jsonPrefix = jsonIntro
      ? `${jsonIntro}\n${jsonDetails}${jsonPythonBlock}---\n\n`
      : '';

    // userContent  — displayed in bubble and stored in MongoDB (never contains base64)
    // promptForGemini — sent to the Gemini API (may contain the full prefix)
    const userContent = text || (images.length ? '(Image)' : capturedJson ? '(JSON attached)' : '(CSV attached)');
    const nameLine =
      userProfile.firstName || userProfile.lastName
        ? `User name: ${`${userProfile.firstName} ${userProfile.lastName}`.trim()}\n\n`
        : '';
    const firstReplyLine = isFirstAssistantMessage
      ? 'This is the first assistant reply in this session. Begin by greeting the user by name if provided.\n\n'
      : '';
    const promptForGemini =
      nameLine +
      firstReplyLine +
      csvPrefix +
      jsonPrefix +
      (text || (images.length ? 'What do you see in this image?' : capturedJson ? 'Please analyze this JSON data.' : 'Please analyze this CSV data.'));

    const userMsg = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: userContent,
      timestamp: new Date().toISOString(),
      images: [...images],
      csvName: capturedCsv?.name || null,
      jsonName: capturedJson?.name || null,
    };

    setMessages((m) => [...m, userMsg]);
    setInput('');
    setImages([]);
    setCsvContext(null);
    setJsonContext(null);
    setStreaming(true);

    // Store display text only — base64 is never persisted
    try {
      await saveMessage(sessionId, 'user', userContent, capturedImages.length ? capturedImages : null);
    } catch {
      // ignore persistence errors for local sessions
    }

    const imageParts = capturedImages.map((img) => ({ mimeType: img.mimeType, data: img.data }));

    // History: plain display text only — session summary handles CSV context on every message
    const history = messages
      .filter((m) => m.role === 'user' || m.role === 'model')
      .map((m) => ({ role: m.role, content: m.content || messageText(m) }));

    const assistantId = `a-${Date.now()}`;
    setMessages((m) => [
      ...m,
      { id: assistantId, role: 'model', content: '', timestamp: new Date().toISOString() },
    ]);

    abortRef.current = false;

    let fullContent = '';
    let groundingData = null;
    let structuredParts = null;
    let toolCharts = [];
    let toolCalls = [];

    try {
      if (wantsImageGeneration && !capturedImages.length) {
        throw new Error('Please attach an anchor image to use generateImage.');
      }
      if (wantsImageGeneration && capturedImages.length > 0) {
        const result = await requestGeneratedImage(text, capturedImages[0]);
        if (!result?.image?.data) throw new Error('No image returned');
        toolCalls = [
          {
            name: 'generateImage',
            args: { prompt: text },
            result: { _kind: 'generated_image', image: result.image },
          },
        ];
        setMessages((m) =>
          m.map((msg) =>
            msg.id === assistantId
              ? {
                  ...msg,
                  content: result.text || 'Here is your generated image.',
                  images: [
                    {
                      data: result.image.data,
                      mimeType: result.image.mimeType,
                      name: 'generated-image',
                    },
                  ],
                  toolCalls,
                }
              : msg
          )
        );
        fullContent = result.text || 'Here is your generated image.';
      } else if (useTools) {
        // ── Function-calling path: Gemini picks tool + args, JS executes ──────
        console.log('[Chat] useTools=true | rows:', sessionCsvRows?.length, '| headers:', sessionCsvHeaders);
        const { text: answer, charts: returnedCharts, toolCalls: returnedCalls } = await chatWithCsvTools(
          history,
          promptForGemini,
          sessionCsvHeaders,
          (toolName, args) => executeTool(toolName, args, sessionCsvRows, sessionJsonData)
        );
        fullContent = answer;
        toolCharts = returnedCharts || [];
        toolCalls = returnedCalls || [];
        console.log('[Chat] returnedCharts:', JSON.stringify(toolCharts));
        console.log('[Chat] toolCalls:', toolCalls.map((t) => t.name));
        setMessages((m) =>
          m.map((msg) =>
            msg.id === assistantId
              ? {
                  ...msg,
                  content: fullContent,
                  charts: toolCharts.length ? toolCharts : undefined,
                  toolCalls: toolCalls.length ? toolCalls : undefined,
                }
              : msg
          )
        );
      } else {
        // ── Streaming path: code execution or search ─────────────────────────
        for await (const chunk of streamChat(history, promptForGemini, imageParts, useCodeExecution)) {
          if (abortRef.current) break;
          if (chunk.type === 'text') {
            fullContent += chunk.text;
            setMessages((m) =>
              m.map((msg) => (msg.id === assistantId ? { ...msg, content: fullContent } : msg))
            );
          } else if (chunk.type === 'fullResponse') {
            structuredParts = chunk.parts;
            setMessages((m) =>
              m.map((msg) =>
                msg.id === assistantId ? { ...msg, content: '', parts: structuredParts } : msg
              )
            );
          } else if (chunk.type === 'grounding') {
            groundingData = chunk.data;
          }
        }
      }
    } catch (err) {
      const errText = `Error: ${err.message}`;
      setMessages((m) =>
        m.map((msg) => (msg.id === assistantId ? { ...msg, content: errText } : msg))
      );
      fullContent = errText;
    }

    if (groundingData) {
      setMessages((m) =>
        m.map((msg) => (msg.id === assistantId ? { ...msg, grounding: groundingData } : msg))
      );
    }

    // Save plain text + any tool charts to DB
    const savedContent = structuredParts
      ? structuredParts.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
      : fullContent;
    try {
      await saveMessage(
        sessionId,
        'model',
        savedContent,
        toolCalls?.find((t) => t.result?._kind === 'generated_image')
          ? [
              {
                data: toolCalls.find((t) => t.result?._kind === 'generated_image').result.image.data,
                mimeType: toolCalls.find((t) => t.result?._kind === 'generated_image').result.image.mimeType,
              },
            ]
          : null,
        toolCharts.length ? toolCharts : null,
        toolCalls.length ? toolCalls : null
      );
    } catch {
      // ignore persistence errors for local sessions
    }

    setSessions((prev) =>
      prev.map((s) => (s.id === sessionId ? { ...s, messageCount: s.messageCount + 2 } : s))
    );

    setStreaming(false);
    inputRef.current?.focus();
  };

  const removeImage = (i) => setImages((prev) => prev.filter((_, idx) => idx !== i));

  const downloadImage = (data, mimeType, filename) => {
    const link = document.createElement('a');
    link.href = `data:${mimeType};base64,${data}`;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const activeSession = sessions.find((s) => s.id === activeSessionId);
  const downloadJsonFile = (payload, filename) => {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleDownloadChannel = async () => {
    setDownloadError('');
    setDownloadResult(null);
    const limit = Math.max(1, Math.min(100, Number(maxVideos) || 10));
    if (!channelUrl.trim()) {
      setDownloadError('Please enter a YouTube channel URL.');
      return;
    }
    setDownloadProgress(5);
    try {
      const res = await downloadChannelData(channelUrl.trim(), limit);
      const videos = res.videos || [];
      if (!videos.length) throw new Error('No videos returned.');
      setDownloadProgress(80);
      setDownloadResult(videos);
      setSessionJsonData(videos);
      setJsonContext({ name: 'channel_data.json', size: JSON.stringify(videos).length });
      downloadJsonFile(videos, `channel_data_${limit}.json`);
      localStorage.setItem('chatapp_json_data', JSON.stringify(videos));
      setDownloadProgress(100);
    } catch (err) {
      setDownloadError(err.message || 'Failed to download channel data.');
      setDownloadProgress(0);
    }
  };

  const formatDate = (dateStr) => {
    const d = new Date(dateStr);
    const diffDays = Math.floor((Date.now() - d) / 86400000);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (diffDays === 0) return `Today · ${time}`;
    if (diffDays === 1) return `Yesterday · ${time}`;
    return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} · ${time}`;
  };

  // ── Render ──────────────────────────────────────────────────────────────────

  return (
    <div className="chat-layout">
      {/* ── Sidebar ──────────────────────────────── */}
      <aside className="chat-sidebar">
        <div className="sidebar-top">
          <h1 className="sidebar-title">Chat</h1>
          <button className="new-chat-btn" onClick={handleNewChat}>
            + New Chat
          </button>
        </div>

        <div className="sidebar-sessions">
          {sessions.map((session) => (
            <div
              key={session.id}
              className={`sidebar-session${session.id === activeSessionId ? ' active' : ''}`}
              onClick={() => handleSelectSession(session.id)}
            >
              <div className="sidebar-session-info">
                <span className="sidebar-session-title">{session.title}</span>
                <span className="sidebar-session-date">{formatDate(session.createdAt)}</span>
              </div>
              <div
                className="sidebar-session-menu"
                onClick={(e) => {
                  e.stopPropagation();
                  setOpenMenuId(openMenuId === session.id ? null : session.id);
                }}
              >
                <span className="three-dots">⋮</span>
                {openMenuId === session.id && (
                  <div className="session-dropdown">
                    <button
                      className="session-delete-btn"
                      onClick={(e) => handleDeleteSession(session.id, e)}
                    >
                      Delete
                    </button>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>

        <div className="sidebar-footer">
          <span className="sidebar-username">
            {userProfile.firstName || userProfile.lastName
              ? `${userProfile.firstName} ${userProfile.lastName}`.trim()
              : username}
          </span>
          <button onClick={onLogout} className="sidebar-logout">
            Log out
          </button>
        </div>
      </aside>

      {/* ── Main chat area ───────────────────────── */}
      <div className="chat-main">
        <>
        <header className="chat-header">
          <h2 className="chat-header-title">{activeSession?.title ?? 'New Chat'}</h2>
          <div className="chat-tabs">
            <button
              className={`chat-tab${activeTab === 'chat' ? ' active' : ''}`}
              onClick={() => setActiveTab('chat')}
            >
              Chat
            </button>
            <button
              className={`chat-tab${activeTab === 'download' ? ' active' : ''}`}
              onClick={() => setActiveTab('download')}
            >
              YouTube Channel Download
            </button>
          </div>
        </header>

        {activeTab === 'chat' ? (
          <>
            <div
              className={`chat-messages${dragOver ? ' drag-over' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
            >
              {messages.map((m) => (
                <div key={m.id} className={`chat-msg ${m.role}`}>
                  <div className="chat-msg-meta">
                    <span className="chat-msg-role">
                      {m.role === 'user'
                        ? userProfile.firstName || userProfile.lastName
                          ? `${userProfile.firstName} ${userProfile.lastName}`.trim()
                          : username
                        : 'Lisa'}
                    </span>
                    <span className="chat-msg-time">
                      {new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>

                  {/* CSV badge on user messages */}
                  {m.csvName && (
                    <div className="msg-csv-badge">
                      📄 {m.csvName}
                    </div>
                  )}
                  {m.jsonName && (
                    <div className="msg-json-badge">
                      🧠 {m.jsonName}
                    </div>
                  )}

                  {/* Image attachments */}
                  {m.images?.length > 0 && (
                    <div className="chat-msg-images">
                      {m.images.map((img, i) => (
                        <div key={i} className="chat-image-tile">
                          <img
                            src={`data:${img.mimeType};base64,${img.data}`}
                            alt=""
                            className="chat-msg-thumb"
                            onClick={() =>
                              setLightbox({ type: 'image', src: `data:${img.mimeType};base64,${img.data}` })
                            }
                          />
                          <button
                            type="button"
                            className="chat-image-download"
                            onClick={() => downloadImage(img.data, img.mimeType, img.name || `image_${i + 1}.png`)}
                          >
                            Download
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Message body */}
                  <div className="chat-msg-content">
                    {m.role === 'model' ? (
                      m.parts ? (
                        <StructuredParts parts={m.parts} />
                      ) : m.content ? (
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown>
                      ) : (
                        <span className="thinking-dots">
                          <span /><span /><span />
                        </span>
                      )
                    ) : (
                      m.content
                    )}
                  </div>

                  {/* Tool calls log */}
                  {m.toolCalls?.length > 0 && (
                    <details className="tool-calls-details">
                      <summary className="tool-calls-summary">
                        🔧 {m.toolCalls.length} tool{m.toolCalls.length > 1 ? 's' : ''} used
                      </summary>
                      <div className="tool-calls-list">
                        {m.toolCalls.map((tc, i) => (
                          <div key={i} className="tool-call-item">
                            <span className="tool-call-name">{tc.name}</span>
                            <span className="tool-call-args">{JSON.stringify(tc.args)}</span>
                            {tc.result && !tc.result._chartType && !tc.result._kind && (
                              <span className="tool-call-result">
                                → {JSON.stringify(tc.result).slice(0, 200)}
                                {JSON.stringify(tc.result).length > 200 ? '…' : ''}
                              </span>
                            )}
                            {tc.result?._chartType && (
                              <span className="tool-call-result">→ rendered chart</span>
                            )}
                          </div>
                        ))}
                      </div>
                    </details>
                  )}

                  {/* Engagement charts from tool calls */}
                  {m.charts?.map((chart, ci) => {
                    if (chart._chartType === 'engagement') {
                      return (
                        <EngagementChart
                          key={ci}
                          data={chart.data}
                          metricColumn={chart.metricColumn}
                        />
                      );
                    }
                    if (chart._chartType === 'metric_time') {
                      return (
                        <MetricTimeChart
                          key={ci}
                          data={chart.data}
                          metric={chart.metric}
                          onExpand={() => setLightbox({ type: 'chart', chart })}
                        />
                      );
                    }
                    return null;
                  })}

                  {m.toolCalls?.some((tc) => tc.result?._kind === 'video_card') && (
                    <div className="video-card-list">
                      {m.toolCalls
                        .filter((tc) => tc.result?._kind === 'video_card')
                        .map((tc, i) => (
                          <a
                            key={i}
                            href={tc.result.video_url}
                            target="_blank"
                            rel="noreferrer"
                            className="video-card"
                          >
                            <img src={tc.result.thumbnail_url} alt={tc.result.title} />
                            <div>
                              <h4>{tc.result.title}</h4>
                              <span>Open on YouTube ↗</span>
                            </div>
                          </a>
                        ))}
                    </div>
                  )}

                  {/* Search sources */}
                  {m.grounding?.groundingChunks?.length > 0 && (
                    <div className="chat-msg-sources">
                      <span className="sources-label">Sources</span>
                      <div className="sources-list">
                        {m.grounding.groundingChunks.map((chunk, i) =>
                          chunk.web ? (
                            <a key={i} href={chunk.web.uri} target="_blank" rel="noreferrer" className="source-link">
                              {chunk.web.title || chunk.web.uri}
                            </a>
                          ) : null
                        )}
                      </div>
                      {m.grounding.webSearchQueries?.length > 0 && (
                        <div className="sources-queries">
                          Searched: {m.grounding.webSearchQueries.join(' · ')}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
              <div ref={bottomRef} />
            </div>

            {dragOver && <div className="chat-drop-overlay">Drop CSV, JSON, or images here</div>}

            {/* ── Input area ── */}
            <div className="chat-input-area">
              {/* CSV chip */}
              {csvContext && (
                <div className="csv-chip">
                  <span className="csv-chip-icon">📄</span>
                  <span className="csv-chip-name">{csvContext.name}</span>
                  <span className="csv-chip-meta">
                    {csvContext.rowCount} rows · {csvContext.headers.length} cols
                  </span>
                  <button className="csv-chip-remove" onClick={() => setCsvContext(null)} aria-label="Remove CSV">×</button>
                </div>
              )}
              {jsonContext && (
                <div className="json-chip">
                  <span className="json-chip-icon">🧠</span>
                  <span className="json-chip-name">{jsonContext.name}</span>
                  <span className="json-chip-meta">{sessionJsonData?.length || 0} videos</span>
                  <button className="json-chip-remove" onClick={() => setJsonContext(null)} aria-label="Remove JSON">×</button>
                </div>
              )}
              {jsonError && <div className="json-error">{jsonError}</div>}

              {/* Image previews */}
              {images.length > 0 && (
                <div className="chat-image-previews">
                  {images.map((img, i) => (
                    <div key={i} className="chat-img-preview">
                      <img src={`data:${img.mimeType};base64,${img.data}`} alt="" />
                      <button type="button" onClick={() => removeImage(i)} aria-label="Remove">×</button>
                    </div>
                  ))}
                </div>
              )}

              {/* Hidden file picker */}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*,.csv,text/csv,.json,application/json"
                multiple
                style={{ display: 'none' }}
                onChange={handleFileSelect}
              />

              <div className="chat-input-row">
                <button
                  type="button"
                  className="attach-btn"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={streaming}
                  title="Attach image, CSV, or JSON"
                >
                  📎
                </button>
                <input
                  ref={inputRef}
                  type="text"
                  placeholder="Ask about YouTube data, plots, or images…"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && handleSend()}
                  onPaste={handlePaste}
                  disabled={streaming}
                />
                {streaming ? (
                  <button onClick={handleStop} className="stop-btn">
                    ■ Stop
                  </button>
                ) : (
                  <button
                    onClick={handleSend}
                    disabled={!input.trim() && !images.length && !csvContext && !jsonContext}
                  >
                    Send
                  </button>
                )}
              </div>
            </div>
          </>
        ) : (
          <div className="download-tab">
            <div className="download-card">
              <h3>YouTube Channel Download</h3>
              <label>
                Channel URL
                <input
                  type="text"
                  placeholder="https://www.youtube.com/@veritasium"
                  value={channelUrl}
                  onChange={(e) => setChannelUrl(e.target.value)}
                />
              </label>
              <label>
                Max videos (1-100)
                <input
                  type="number"
                  min="1"
                  max="100"
                  value={maxVideos}
                  onChange={(e) => setMaxVideos(e.target.value)}
                />
              </label>
              <button onClick={handleDownloadChannel} disabled={!channelUrl || streaming}>
                Download Channel Data
              </button>
              {downloadProgress > 0 && (
                <div className="progress-wrap">
                  <div className="progress-bar" style={{ width: `${downloadProgress}%` }} />
                </div>
              )}
              {downloadError && <div className="download-error">{downloadError}</div>}
              {downloadResult && (
                <div className="download-success">
                  Saved {downloadResult.length} videos. JSON downloaded and loaded for chat tools.
                </div>
              )}
            </div>
          </div>
        )}
        {lightbox && (
          <div className="lightbox" onClick={() => setLightbox(null)}>
            <div className="lightbox-content" onClick={(e) => e.stopPropagation()}>
              <button
                className="lightbox-close"
                onClick={() => setLightbox(null)}
                type="button"
              >
                ×
              </button>
              {lightbox.type === 'image' && (
                <img src={lightbox.src} alt="Preview" />
              )}
              {lightbox.type === 'chart' && (
                <MetricTimeChart
                  data={lightbox.chart.data}
                  metric={lightbox.chart.metric}
                  large
                  onExpand={() => {}}
                />
              )}
            </div>
          </div>
        )}
        </>
      </div>
    </div>
  );
}
