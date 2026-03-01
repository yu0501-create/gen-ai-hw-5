require('dotenv').config();
const express = require('express');
const { MongoClient, ObjectId } = require('mongodb');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const cors = require('cors');
const { downloadChannelData } = require('./youtube');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

const URI = process.env.REACT_APP_MONGODB_URI || process.env.MONGODB_URI || process.env.REACT_APP_MONGO_URI;
const DB = 'chatapp';
const genAI = new GoogleGenerativeAI(process.env.REACT_APP_GEMINI_API_KEY || process.env.GEMINI_API_KEY || '');
const USERS_COLLECTION = 'users';

let db;
const memoryStore = {
  users: [],
  sessions: [],
};

const makeId = () =>
  typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

async function connect() {
  if (!URI) {
    console.warn('MongoDB URI missing. Using in-memory storage.');
    return;
  }
  const client = await MongoClient.connect(URI);
  db = client.db(DB);
  console.log('MongoDB connected');
}

app.get('/', (req, res) => {
  res.send(`
    <html>
      <body style="font-family:sans-serif;padding:2rem;background:#00356b;color:white;min-height:100vh;display:flex;align-items:center;justify-content:center;margin:0">
        <div style="text-align:center">
          <h1>Chat API Server</h1>
          <p>Backend is running. Use the React app at <a href="http://localhost:3000" style="color:#ffd700">localhost:3000</a></p>
          <p><a href="/api/status" style="color:#ffd700">Check DB status</a></p>
        </div>
      </body>
    </html>
  `);
});

app.get('/api/status', async (req, res) => {
  try {
    if (db) {
      const usersCount = await db.collection('users').countDocuments();
      const sessionsCount = await db.collection('sessions').countDocuments();
      return res.json({ usersCount, sessionsCount });
    }
    res.json({
      usersCount: memoryStore.users.length,
      sessionsCount: memoryStore.sessions.length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Users ────────────────────────────────────────────────────────────────────

app.post('/api/users', async (req, res) => {
  try {
    const { username, password, email, firstName, lastName } = req.body;
    if (!username || !password)
      return res.status(400).json({ error: 'Username and password required' });
    const name = String(username).trim().toLowerCase();
    const existing = db
      ? await db.collection(USERS_COLLECTION).findOne({ username: name })
      : memoryStore.users.find((u) => u.username === name);
    if (existing) return res.status(400).json({ error: 'Username already exists' });
    const hashed = await bcrypt.hash(password, 10);
    const doc = {
      username: name,
      password: hashed,
      email: email ? String(email).trim().toLowerCase() : null,
      firstName: firstName ? String(firstName).trim() : null,
      lastName: lastName ? String(lastName).trim() : null,
      createdAt: new Date().toISOString(),
    };
    if (db) {
      await db.collection(USERS_COLLECTION).insertOne(doc);
    } else {
      memoryStore.users.push({ ...doc, _id: makeId() });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password)
      return res.status(400).json({ error: 'Username and password required' });
    const name = username.trim().toLowerCase();
    const user = db
      ? await db.collection(USERS_COLLECTION).findOne({ username: name })
      : memoryStore.users.find((u) => u.username === name);
    if (!user) return res.status(401).json({ error: 'User not found' });
    const ok = await bcrypt.compare(password, user.password);
    if (!ok) return res.status(401).json({ error: 'Invalid password' });
    res.json({
      ok: true,
      username: name,
      firstName: user.firstName || '',
      lastName: user.lastName || '',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/users/profile', async (req, res) => {
  try {
    const { username } = req.query;
    if (!username) return res.status(400).json({ error: 'username required' });
    const user = db
      ? await db.collection(USERS_COLLECTION).findOne({ username })
      : memoryStore.users.find((u) => u.username === username);
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({
      username,
      firstName: user.firstName || '',
      lastName: user.lastName || '',
      email: user.email || '',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Sessions ─────────────────────────────────────────────────────────────────

app.get('/api/sessions', async (req, res) => {
  try {
    const { username } = req.query;
    if (!username) return res.status(400).json({ error: 'username required' });
    const sessions = db
      ? await db
          .collection('sessions')
          .find({ username })
          .sort({ createdAt: -1 })
          .toArray()
      : memoryStore.sessions
          .filter((s) => s.username === username)
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json(
      sessions.map((s) => ({
        id: db ? s._id.toString() : s._id,
        agent: s.agent || null,
        title: s.title || null,
        createdAt: s.createdAt,
        messageCount: (s.messages || []).length,
      }))
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sessions', async (req, res) => {
  try {
    const { username, agent } = req.body;
    if (!username) return res.status(400).json({ error: 'username required' });
    const { title } = req.body;
    const doc = {
      username,
      agent: agent || null,
      title: title || null,
      createdAt: new Date().toISOString(),
      messages: [],
    };
    if (db) {
      const result = await db.collection('sessions').insertOne(doc);
      return res.json({ id: result.insertedId.toString() });
    }
    const id = makeId();
    memoryStore.sessions.push({ ...doc, _id: id });
    res.json({ id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/sessions/:id', async (req, res) => {
  try {
    if (db) {
      await db.collection('sessions').deleteOne({ _id: new ObjectId(req.params.id) });
    } else {
      memoryStore.sessions = memoryStore.sessions.filter((s) => s._id !== req.params.id);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/sessions/:id/title', async (req, res) => {
  try {
    const { title } = req.body;
    if (db) {
      await db.collection('sessions').updateOne(
        { _id: new ObjectId(req.params.id) },
        { $set: { title } }
      );
    } else {
      const session = memoryStore.sessions.find((s) => s._id === req.params.id);
      if (session) session.title = title;
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Messages ─────────────────────────────────────────────────────────────────

app.post('/api/messages', async (req, res) => {
  try {
    const { session_id, role, content, imageData, charts, toolCalls } = req.body;
    if (!session_id || !role || content === undefined)
      return res.status(400).json({ error: 'session_id, role, content required' });
    const msg = {
      role,
      content,
      timestamp: new Date().toISOString(),
      ...(imageData && {
        imageData: Array.isArray(imageData) ? imageData : [imageData],
      }),
      ...(charts?.length && { charts }),
      ...(toolCalls?.length && { toolCalls }),
    };
    if (db) {
      await db.collection('sessions').updateOne(
        { _id: new ObjectId(session_id) },
        { $push: { messages: msg } }
      );
    } else {
      const session = memoryStore.sessions.find((s) => s._id === session_id);
      if (!session) return res.status(404).json({ error: 'Session not found' });
      session.messages.push(msg);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/messages', async (req, res) => {
  try {
    const { session_id } = req.query;
    if (!session_id) return res.status(400).json({ error: 'session_id required' });
    const doc = db
      ? await db.collection('sessions').findOne({ _id: new ObjectId(session_id) })
      : memoryStore.sessions.find((s) => s._id === session_id);
    const raw = doc?.messages || [];
    const msgs = raw.map((m, i) => {
      const arr = m.imageData
        ? Array.isArray(m.imageData)
          ? m.imageData
          : [m.imageData]
        : [];
      return {
        id: `${doc?._id || session_id}-${i}`,
        role: m.role,
        content: m.content,
        timestamp: m.timestamp,
        images: arr.length
          ? arr.map((img) => ({ data: img.data, mimeType: img.mimeType }))
          : undefined,
        charts: m.charts?.length ? m.charts : undefined,
        toolCalls: m.toolCalls?.length ? m.toolCalls : undefined,
      };
    });
    res.json(msgs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── YouTube channel download ────────────────────────────────────────────────

app.post('/api/youtube/channel', async (req, res) => {
  try {
    const { channelUrl, maxVideos } = req.body || {};
    const limit = Math.max(1, Math.min(100, Number(maxVideos) || 10));
    const data = await downloadChannelData(channelUrl, limit);
    res.json({ ok: true, videos: data });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Unable to download channel data.' });
  }
});

// ── Tools: image generation ──────────────────────────────────────────────────

app.post('/api/tools/generate-image', async (req, res) => {
  try {
    const { prompt, anchorImage } = req.body || {};
    if (!prompt || !anchorImage?.data) {
      return res.status(400).json({ error: 'prompt and anchorImage are required' });
    }
    const model = genAI.getGenerativeModel({
      model: 'gemini-2.0-flash-exp-image-generation',
      generationConfig: { responseModalities: ['Text', 'Image'] },
    });
    const result = await model.generateContent([
      { text: prompt },
      {
        inlineData: {
          data: anchorImage.data,
          mimeType: anchorImage.mimeType || 'image/png',
        },
      },
    ]);
    const parts = result?.response?.candidates?.[0]?.content?.parts || [];
    const imagePart = parts.find((p) => p.inlineData?.data);
    if (!imagePart) {
      return res.status(500).json({ error: 'No image returned from model.' });
    }
    res.json({
      ok: true,
      image: {
        data: imagePart.inlineData.data,
        mimeType: imagePart.inlineData.mimeType || 'image/png',
      },
      text: parts.filter((p) => p.text).map((p) => p.text).join('\n'),
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Image generation failed.' });
  }
});

// ── Gemini model discovery ───────────────────────────────────────────────────
app.get('/api/gemini/models', async (req, res) => {
  try {
    const apiKey = process.env.REACT_APP_GEMINI_API_KEY || process.env.GEMINI_API_KEY || '';
    if (!apiKey) return res.status(400).json({ error: 'Gemini API key missing.' });
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`;
    const response = await fetch(url);
    if (!response.ok) {
      const text = await response.text();
      return res.status(response.status).json({ error: text || 'Unable to list models.' });
    }
    const data = await response.json();
    const models = data?.models || [];
    const names = models
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(Boolean);
    res.json({ models: names });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Unable to list models.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3001;

connect()
  .catch((err) => {
    console.error('MongoDB connection failed:', err.message);
  })
  .finally(() => {
    app.listen(PORT, () => console.log(`Server on http://localhost:${PORT}`));
  });
