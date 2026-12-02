/**
 * ═══════════════════════════════════════════════════════
 *   SummarizeAI  ·  Multi-Provider Backend
 *   Groq | Hugging Face | OpenAI | Anthropic | Gemini
 * ═══════════════════════════════════════════════════════
 */

require("dotenv").config();
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const pdfParse = require("pdf-parse");
const { HfInference } = require("@huggingface/inference");
const { OpenAI } = require("openai");
const Anthropic = require("@anthropic-ai/sdk");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const Groq = require("groq-sdk");

const app = express();

/* ── CENTRALIZED MODEL & CLIENT CONFIG ──────────────── */
const DEFAULT_GROQ_MODEL = "openai/gpt-oss-20b";
const GROQ_MODEL = (process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL).trim() || DEFAULT_GROQ_MODEL;
const MAX_INPUT_CHARS = 100000;

// Initialize Clients safely (prevent crash if keys are missing)
const hf = process.env.HF_TOKEN ? new HfInference(process.env.HF_TOKEN) : null;
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }) : null;
const genAI = process.env.GEMINI_API_KEY ? new GoogleGenerativeAI(process.env.GEMINI_API_KEY) : null;
const groq = process.env.GROQ_API_KEY ? new Groq({ apiKey: process.env.GROQ_API_KEY }) : null;

/* ── MIDDLEWARE ─────────────────────────────────────── */
app.use(cors());
app.use(express.json({ limit: "10mb" }));

// Configure PDF file upload
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: (_req, file, cb) => {
    const isPdfMime = file.mimetype === "application/pdf";
    const isPdfExt = file.originalname && file.originalname.toLowerCase().endsWith(".pdf");
    if (isPdfMime || isPdfExt) {
      cb(null, true);
    } else {
      cb(new ApiError(400, "Invalid file type. Please upload a valid PDF file."));
    }
  },
});

/* ── HELPERS & ERROR HANDLING ───────────────────────── */
class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const LENGTH_MAP = {
  short: "2–3 concise sentences",
  medium: "1–2 well-structured paragraphs",
  long: "3–4 detailed paragraphs",
};

function countWords(text) {
  const trimmed = (text || "").trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function trimText(text, max = 20000) {
  return text.length > max ? text.slice(0, max) + "..." : text;
}

function parseBool(value) {
  return value === true || value === "true";
}

function validateTextInput(text) {
  if (typeof text !== "string" || !text.trim()) {
    throw new ApiError(400, "Input text is required and cannot be empty.");
  }
  if (text.length > MAX_INPUT_CHARS) {
    throw new ApiError(
      413,
      `Input text is too large (${text.length.toLocaleString()} characters). Maximum allowed is ${MAX_INPUT_CHARS.toLocaleString()} characters.`
    );
  }
}

function mapProviderError(error, provider) {
  if (error instanceof ApiError) return error;

  const status = error?.status || error?.statusCode || error?.response?.status;
  const code = error?.code || error?.error?.code;
  const msg = error?.message || "Unknown provider error";
  const lowerMsg = msg.toLowerCase();

  if (status === 401 || code === "invalid_api_key" || lowerMsg.includes("invalid api key")) {
    return new ApiError(401, `${provider} API key is invalid or unauthorized. Please check your .env configuration.`);
  }
  if (status === 404 || code === "model_not_found" || lowerMsg.includes("model_not_found")) {
    const modelHint = provider === "groq" ? ` (${GROQ_MODEL})` : "";
    return new ApiError(404, `${provider} model${modelHint} does not exist or is not accessible with your API key.`);
  }
  if (status === 429 || code === "rate_limit_exceeded" || lowerMsg.includes("rate limit")) {
    return new ApiError(429, `${provider} API rate limit exceeded. Please wait a moment and try again.`);
  }
  if (status === 413 || code === "context_length_exceeded" || lowerMsg.includes("context length")) {
    return new ApiError(413, `Input exceeds ${provider} model context limits. Please shorten the text and try again.`);
  }
  if (
    error?.name === "APIConnectionError" ||
    code === "ENOTFOUND" ||
    code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" ||
    lowerMsg.includes("connection error") ||
    lowerMsg.includes("fetch failed")
  ) {
    return new ApiError(503, `Network error: Unable to reach ${provider} API. Please check your internet connection.`);
  }

  return new ApiError(500, `${provider} error: ${msg}`);
}

/**
 * Provider-specific AI calls
 * Each returns { text: string, model: string }
 */
async function callHF(prompt, systemMsg) {
  if (!hf) throw new ApiError(500, "Hugging Face is not configured (missing HF_TOKEN).");

  try {
    const model = "HuggingFaceH4/zephyr-7b-beta";
    const response = await hf.textGeneration({
      model,
      inputs: `<|system|>\n${systemMsg}</s>\n<|user|>\n${prompt}</s>\n<|assistant|>`,
      parameters: {
        max_new_tokens: 800,
        temperature: 0.7,
        return_full_text: false,
        wait_for_model: true,
      },
    });
    return { text: response.generated_text.trim(), model };
  } catch {
    console.warn("Primary HF model busy, trying BART summarizer...");
    try {
      const backupModel = "facebook/bart-large-cnn";
      const backup = await hf.summarization({
        model: backupModel,
        inputs: prompt,
        parameters: { wait_for_model: true },
      });
      return { text: backup.summary_text.trim(), model: backupModel };
    } catch (innerError) {
      console.error("HF API Error:", innerError.message);
      throw new ApiError(503, "Hugging Face is currently overloaded. Please try again or switch providers.");
    }
  }
}

async function callOpenAI(prompt, systemMsg) {
  if (!openai) throw new ApiError(500, "OpenAI is not configured (missing OPENAI_API_KEY).");
  const model = "gpt-4o-mini";
  const response = await openai.chat.completions.create({
    model,
    messages: [
      { role: "system", content: systemMsg },
      { role: "user", content: prompt },
    ],
    max_tokens: 800,
  });
  return { text: response.choices[0].message.content.trim(), model };
}

async function callAnthropic(prompt, systemMsg) {
  if (!anthropic) throw new ApiError(500, "Anthropic is not configured (missing ANTHROPIC_API_KEY).");
  const model = "claude-3-haiku-20240307";
  const response = await anthropic.messages.create({
    model,
    max_tokens: 800,
    system: systemMsg,
    messages: [{ role: "user", content: prompt }],
  });
  return { text: response.content[0].text.trim(), model };
}

async function callGemini(prompt, systemMsg) {
  if (!genAI) throw new ApiError(500, "Gemini is not configured (missing GEMINI_API_KEY).");

  const modelsToTry = ["gemini-1.5-flash", "gemini-1.5-flash-latest", "gemini-pro", "gemini-1.0-pro"];
  let lastError;

  for (const modelName of modelsToTry) {
    try {
      const model = genAI.getGenerativeModel({ model: modelName });
      const fullPrompt = `${systemMsg}\n\n${prompt}`;
      const result = await model.generateContent(fullPrompt);
      const response = await result.response;
      return { text: response.text().trim(), model: modelName };
    } catch (e) {
      console.warn(`Gemini ${modelName} failed:`, e.message);
      lastError = e;
    }
  }
  throw new ApiError(500, `Gemini failed all models: ${lastError?.message || "Unknown error"}`);
}

async function callGroq(prompt, systemMsg) {
  if (!groq) {
    throw new ApiError(500, "Groq is not configured (missing GROQ_API_KEY).");
  }

  const response = await groq.chat.completions.create({
    model: GROQ_MODEL,
    messages: [
      { role: "system", content: systemMsg },
      { role: "user", content: prompt },
    ],
    max_completion_tokens: 2048,
    temperature: 0.4,
  });

  const content = response?.choices?.[0]?.message?.content?.trim();
  if (!content) {
    throw new ApiError(502, `Groq (${GROQ_MODEL}) returned an empty response. Please try again.`);
  }

  return {
    text: content,
    model: response.model || GROQ_MODEL,
  };
}

/**
 * Unified AI call dispatcher
 */
async function callAI(provider = "huggingface", prompt, systemMsg = "You are a helpful AI assistant.") {
  const normalized = (provider || "huggingface").toLowerCase();
  try {
    switch (normalized) {
      case "openai":
        return await callOpenAI(prompt, systemMsg);
      case "anthropic":
        return await callAnthropic(prompt, systemMsg);
      case "gemini":
        return await callGemini(prompt, systemMsg);
      case "groq":
        return await callGroq(prompt, systemMsg);
      case "huggingface":
      default:
        return await callHF(prompt, systemMsg);
    }
  } catch (error) {
    const mapped = mapProviderError(error, normalized);
    console.error(`[${normalized}] API Error (${mapped.status}):`, mapped.message);
    throw mapped;
  }
}

function buildSummaryPrompt(text, { length = "medium", bullets = false, language = "English" }, sourceLabel = "text") {
  const target = LENGTH_MAP[length] || LENGTH_MAP.medium;
  const isBullets = parseBool(bullets);
  return `Summarize the following ${sourceLabel} in ${language}.
Format: ${isBullets ? "Bullet points (use • or - for each point)" : "Standard paragraphs"}.
Length: ${target}.
Output ONLY the summary.

TEXT:
${trimText(text)}`;
}

/* ── API ENDPOINTS ──────────────────────────────────── */

// 1. Summarize Raw Text
app.post("/api/summarize", async (req, res) => {
  try {
    const { text, length = "medium", bullets = false, language = "English", provider = "huggingface" } = req.body || {};
    validateTextInput(text);

    const prompt = buildSummaryPrompt(text, { length, bullets, language }, "text");
    const result = await callAI(provider, prompt, "You are an expert summarizer.");

    res.json({
      summary: result.text,
      inputWords: countWords(text),
      outputWords: countWords(result.text),
      model: result.model,
      provider,
    });
  } catch (err) {
    const status = err.status || 500;
    res.status(status).json({ error: err.message });
  }
});

// 2. Summarize PDF
app.post("/api/summarize-pdf", upload.single("pdf"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No PDF file uploaded." });
    }

    let parsed;
    try {
      // Pass a fresh Uint8Array (byteOffset 0) for pdf-parse@1.1.1 compatibility with pooled Multer buffers
      parsed = await pdfParse(new Uint8Array(req.file.buffer));
    } catch (pdfErr) {
      console.error("PDF parse error:", pdfErr.message);
      return res.status(422).json({
        error: "Failed to extract text from PDF. The file may be corrupted, invalid, or password-protected.",
      });
    }

    const text = parsed?.text || "";
    if (!text.trim() || text.trim().length < 20) {
      return res.status(422).json({
        error: "Could not extract enough readable text from PDF (it may be empty or image-only).",
      });
    }

    const { length = "medium", bullets = false, language = "English", provider = "huggingface" } = req.body || {};
    const prompt = buildSummaryPrompt(text, { length, bullets, language }, "PDF content");
    const result = await callAI(provider, prompt, "You are an expert summarizer.");

    res.json({
      summary: result.text,
      rawText: text,
      filename: req.file.originalname,
      inputWords: countWords(text),
      outputWords: countWords(result.text),
      model: result.model,
      provider,
    });
  } catch (err) {
    const status = err.status || 500;
    res.status(status).json({ error: err.message });
  }
});

// 3. Extract Keywords
app.post("/api/keywords", async (req, res) => {
  try {
    const { text, provider = "huggingface" } = req.body || {};
    validateTextInput(text);

    const prompt = `Extract 5-8 key phrases from this text. Return ONLY a comma-separated list.\n\nTEXT:\n${trimText(text)}`;
    const result = await callAI(provider, prompt, "You are a keyword extractor.");
    const keywords = result.text.split(",").map((k) => k.trim()).filter(Boolean);
    res.json({ keywords, model: result.model });
  } catch (err) {
    const status = err.status || 500;
    res.status(status).json({ error: err.message });
  }
});

// 4. Chat with Document
app.post("/api/chat", async (req, res) => {
  try {
    const { text, question, provider = "huggingface" } = req.body || {};
    validateTextInput(text);
    if (typeof question !== "string" || !question.trim()) {
      return res.status(400).json({ error: "Question is required and cannot be empty." });
    }

    const system = `Answer based ONLY on this text: ${trimText(text, 10000)}`;
    const result = await callAI(provider, question, system);
    res.json({ answer: result.text, model: result.model });
  } catch (err) {
    const status = err.status || 500;
    res.status(status).json({ error: err.message });
  }
});

// 5. Health Check
app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    groqModel: GROQ_MODEL,
    groqConfigured: Boolean(groq),
    providers: ["Hugging Face", "OpenAI", "Anthropic", "Gemini", "Groq"],
  });
});

// Multer & global error middleware
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "Uploaded PDF exceeds the 10MB size limit." });
    }
    return res.status(400).json({ error: `File upload error: ${err.message}` });
  }
  const status = err.status || 500;
  res.status(status).json({ error: err.message || "Internal server error" });
});

/* ── START SERVER ───────────────────────────────────── */
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`\x1b[35m[SummarizeAI] Backend ready on port ${PORT} (Groq model: ${GROQ_MODEL})\x1b[0m`);
});
