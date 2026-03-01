import { GoogleGenerativeAI } from '@google/generative-ai';
import { CSV_TOOL_DECLARATIONS } from './csvTools';

const genAI = new GoogleGenerativeAI(process.env.REACT_APP_GEMINI_API_KEY || '');

const DEFAULT_MODEL_CANDIDATES = [
  process.env.REACT_APP_GEMINI_MODEL,
  'gemini-1.5-flash-latest',
  'gemini-1.5-pro-latest',
  'gemini-1.5-flash',
  'gemini-1.5-pro',
].filter(Boolean);

const SEARCH_TOOL = { googleSearch: {} };
const CODE_EXEC_TOOL = { codeExecution: {} };

export const CODE_KEYWORDS = /\b(plot|chart|graph|analyz|statistic|regression|correlat|histogram|visualiz|calculat|compute|run code|write code|execute|pandas|numpy|matplotlib|csv|data)\b/i;

let cachedPrompt = null;
let cachedModelCandidates = null;

const isModelNotFoundError = (err) => {
  const msg = String(err?.message || '');
  return /404|not found|no longer available|not supported/i.test(msg);
};

const normalizeModelName = (name) =>
  name ? String(name).replace(/^models\//, '') : '';

const getModelCandidates = async () => {
  if (cachedModelCandidates?.length) return cachedModelCandidates;
  const envModel = process.env.REACT_APP_GEMINI_MODEL;
  let candidates = [];
  try {
    const localRes = await fetch('/api/gemini/models');
    if (localRes.ok) {
      const localData = await localRes.json();
      if (Array.isArray(localData.models) && localData.models.length) {
        candidates = localData.models;
      }
    }
  } catch {
    candidates = [];
  }
  if (!candidates.length) candidates = DEFAULT_MODEL_CANDIDATES;
  if (envModel && !candidates.includes(envModel)) {
    candidates = [envModel, ...candidates];
  }
  cachedModelCandidates = candidates;
  return cachedModelCandidates;
};

async function loadSystemPrompt() {
  if (cachedPrompt) return cachedPrompt;
  try {
    const res = await fetch('/prompt_chat.txt');
    cachedPrompt = res.ok ? (await res.text()).trim() : '';
  } catch {
    cachedPrompt = '';
  }
  return cachedPrompt;
}

// Yields:
//   { type: 'text', text }           — streaming text chunks
//   { type: 'fullResponse', parts }  — when code was executed; replaces streamed text
//   { type: 'grounding', data }      — Google Search metadata
//
// fullResponse parts: { type: 'text'|'code'|'result'|'image', ... }
//
// useCodeExecution: pass true to use codeExecution tool (CSV/analysis),
//                   false (default) to use googleSearch tool.
// Note: Gemini does not support both tools simultaneously.
export const streamChat = async function* (history, newMessage, imageParts = [], useCodeExecution = false) {
  const systemInstruction = await loadSystemPrompt();
  const tools = useCodeExecution ? [CODE_EXEC_TOOL] : [SEARCH_TOOL];

  const baseHistory = history.map((m) => ({
    role: m.role === 'user' ? 'user' : 'model',
    parts: [{ text: m.content || '' }],
  }));

  const chatHistory = systemInstruction
    ? [
        {
          role: 'user',
          parts: [{ text: `Follow these instructions in every response:\n\n${systemInstruction}` }],
        },
        { role: 'model', parts: [{ text: "Got it! I'll follow those instructions." }] },
        ...baseHistory,
      ]
    : baseHistory;

  const parts = [
    { text: newMessage },
    ...imageParts.map((img) => ({
      inlineData: { mimeType: img.mimeType || 'image/png', data: img.data },
    })),
  ].filter((p) => p.text !== undefined || p.inlineData !== undefined);

  const modelCandidates = await getModelCandidates();
  let lastErr = null;
  for (const modelName of modelCandidates) {
    try {
      const model = genAI.getGenerativeModel({ model: modelName, tools });
      const chat = model.startChat({ history: chatHistory });
      const result = await chat.sendMessageStream(parts);

      // Stream text chunks for live display
      for await (const chunk of result.stream) {
        const chunkParts = chunk.candidates?.[0]?.content?.parts || [];
        for (const part of chunkParts) {
          if (part.text) yield { type: 'text', text: part.text };
        }
      }

      // After stream: inspect all response parts
      const response = await result.response;
      const allParts = response.candidates?.[0]?.content?.parts || [];

      const hasCodeExecution = allParts.some(
        (p) =>
          p.executableCode ||
          p.codeExecutionResult ||
          (p.inlineData && p.inlineData.mimeType?.startsWith('image/'))
      );

      if (hasCodeExecution) {
        // Build ordered structured parts to replace the streamed text
        const structuredParts = allParts
          .map((p) => {
            if (p.text) return { type: 'text', text: p.text };
            if (p.executableCode)
              return {
                type: 'code',
                language: p.executableCode.language || 'PYTHON',
                code: p.executableCode.code,
              };
            if (p.codeExecutionResult)
              return {
                type: 'result',
                outcome: p.codeExecutionResult.outcome,
                output: p.codeExecutionResult.output,
              };
            if (p.inlineData)
              return { type: 'image', mimeType: p.inlineData.mimeType, data: p.inlineData.data };
            return null;
          })
          .filter(Boolean);

        yield { type: 'fullResponse', parts: structuredParts };
      }

      // Grounding metadata (search sources)
      const grounding = response.candidates?.[0]?.groundingMetadata;
      if (grounding) {
        console.log('[Search grounding]', grounding);
        yield { type: 'grounding', data: grounding };
      }
      return;
    } catch (err) {
      lastErr = err;
      if (isModelNotFoundError(err)) continue;
      throw err;
    }
  }
  throw lastErr || new Error('No available Gemini model.');
};

// ── Function-calling chat for CSV tools ───────────────────────────────────────
// Gemini picks a tool + args → executeFn runs it client-side (free) → Gemini
// receives the result and returns a natural-language answer.
//
// executeFn(toolName, args) → plain JS object with the result
// Returns the final text response from the model.

export const chatWithCsvTools = async (history, newMessage, csvHeaders, executeFn) => {
  const systemInstruction = await loadSystemPrompt();

  const baseHistory = history.map((m) => ({
    role: m.role === 'user' ? 'user' : 'model',
    parts: [{ text: m.content || '' }],
  }));

  const chatHistory = systemInstruction
    ? [
        {
          role: 'user',
          parts: [{ text: `Follow these instructions in every response:\n\n${systemInstruction}` }],
        },
        { role: 'model', parts: [{ text: "Got it! I'll follow those instructions." }] },
        ...baseHistory,
      ]
    : baseHistory;

  // Include column names so the model can match user intent to exact column names
  const msgWithContext = csvHeaders?.length
    ? `[CSV columns: ${csvHeaders.join(', ')}]\n\n${newMessage}`
    : newMessage;

  const modelCandidates = await getModelCandidates();
  let lastErr = null;
  for (const modelName of modelCandidates) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        tools: [{ functionDeclarations: CSV_TOOL_DECLARATIONS }],
      });
      const chat = model.startChat({ history: chatHistory });
      let response = (await chat.sendMessage(msgWithContext)).response;

      // Accumulate chart payloads and a log of every tool call made
      const charts = [];
      const toolCalls = [];

      // Function-calling loop (Gemini may chain multiple tool calls)
      for (let round = 0; round < 5; round++) {
        const parts = response.candidates?.[0]?.content?.parts || [];
        const funcCall = parts.find((p) => p.functionCall);
        if (!funcCall) break;

        const { name, args } = funcCall.functionCall;
        console.log('[CSV Tool]', name, args);
        const toolResult = await executeFn(name, args);
        console.log('[CSV Tool result]', toolResult);

        // Log the call for persistence
        toolCalls.push({ name, args, result: toolResult });

        // Capture chart payloads so the UI can render them
        if (toolResult?._chartType) {
          charts.push(toolResult);
        }

        response = (
          await chat.sendMessage([
            { functionResponse: { name, response: { result: toolResult } } },
          ])
        ).response;
      }

      return { text: response.text(), charts, toolCalls };
    } catch (err) {
      lastErr = err;
      if (isModelNotFoundError(err)) continue;
      throw err;
    }
  }
  throw lastErr || new Error('No available Gemini model.');
};
