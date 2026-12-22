/**
 * 식단 신호등 AI 분석 서버 (Cloudflare Worker)
 *
 * The web app sends a photo here; this worker calls the Gemini API with the
 * secret key (never shipped to the browser) and returns structured JSON.
 *
 *   POST /analyze/meal  { image, mediaType, foods: string[] } -> { items: [...] }
 *   POST /analyze/bp    { image, mediaType }                  -> { found, sys, dia, pulse }
 *   POST /analyze/food  { name }                              -> { serving, calories, sodium, ... }
 *
 * Secrets / vars (set with wrangler):
 *   GEMINI_API_KEY     secret, the Gemini API key (Google AI Studio)
 *   ALLOWED_ORIGINS    comma-separated origins allowed to call this worker
 *   GEMINI_MODEL       optional, overrides the default model
 */
import { ApiError, GoogleGenAI, ThinkingLevel } from "@google/genai";

export interface Env {
  GEMINI_API_KEY: string;
  ALLOWED_ORIGINS: string;
  GEMINI_MODEL?: string;
  /** Optional, only for local testing against a mock server */
  GEMINI_BASE_URL?: string;
}

/** Tried in order; the next one is used when a model is busy, slow or unavailable. */
const DEFAULT_MODELS = ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"];
/** Errors that the next model can't fix either (bad request or bad key). */
const FINAL_STATUSES = new Set([400, 401, 403]);
const MAX_IMAGE_BYTES = 4_000_000; // base64 length; the app sends ~640px JPEGs
const MEDIA_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
type MediaType = (typeof MEDIA_TYPES)[number];

const MEAL_SCHEMA = {
  type: "object",
  required: ["items"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        required: ["name", "food", "servings", "brothHalf", "calories", "sodium", "potassium", "carb", "pro", "fat"],
        properties: {
          name: { type: "string", description: "Specific Korean name of the dish actually seen" },
          food: { type: "string", description: "Exact name from the provided food list only if it is the same dish, otherwise empty string" },
          servings: { type: "number", enum: [0.5, 1, 1.5, 2] },
          brothHalf: { type: "boolean" },
          calories: { type: "integer" },
          sodium: { type: "integer" },
          potassium: { type: "integer" },
          carb: { type: "integer" },
          pro: { type: "integer" },
          fat: { type: "integer" },
        },
      },
    },
  },
} as const;

const FOOD_SCHEMA = {
  type: "object",
  required: ["serving", "calories", "sodium", "potassium", "carb", "pro", "fat"],
  properties: {
    serving: { type: "string", description: "Typical one serving in Korean, e.g. 1접시 50g" },
    calories: { type: "integer" },
    sodium: { type: "integer" },
    potassium: { type: "integer" },
    carb: { type: "integer" },
    pro: { type: "integer" },
    fat: { type: "integer" },
  },
} as const;

const BP_SCHEMA = {
  type: "object",
  required: ["found", "sys", "dia", "pulse"],
  properties: {
    found: { type: "boolean", description: "true only if a blood pressure monitor reading is clearly visible" },
    sys: { type: "integer", description: "Systolic (top number), 0 if not found" },
    dia: { type: "integer", description: "Diastolic (middle number), 0 if not found" },
    pulse: { type: "integer", description: "Pulse, 0 if not shown" },
  },
} as const;

function corsHeaders(origin: string | null, env: Env): Record<string, string> {
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = origin !== null && allowed.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : "null",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(body: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}

async function askGemini(
  env: Env,
  image: string,
  mediaType: MediaType,
  instruction: string,
  schema: Record<string, unknown>,
): Promise<unknown> {
  const ai = new GoogleGenAI({
    apiKey: env.GEMINI_API_KEY,
    httpOptions: { timeout: 15_000, ...(env.GEMINI_BASE_URL ? { baseUrl: env.GEMINI_BASE_URL } : {}) },
  });
  const models = env.GEMINI_MODEL ? [env.GEMINI_MODEL, ...DEFAULT_MODELS] : DEFAULT_MODELS;
  let lastError: unknown;
  for (const model of [...new Set(models)]) {
    try {
      return await generateOnce(ai, model, image, mediaType, instruction, schema);
    } catch (err) {
      lastError = err;
      if (err instanceof ApiError && FINAL_STATUSES.has(err.status)) throw err;
      console.warn("model failed, trying next", model, err instanceof ApiError ? err.status : String(err).slice(0, 80));
    }
  }
  throw lastError;
}

async function generateOnce(
  ai: GoogleGenAI,
  model: string,
  image: string,
  mediaType: MediaType,
  instruction: string,
  schema: Record<string, unknown>,
): Promise<unknown> {
  const response = await ai.models.generateContent({
    model,
    contents: [
      {
        role: "user",
        parts: image ? [{ inlineData: { mimeType: mediaType, data: image } }, { text: instruction }] : [{ text: instruction }],
      },
    ],
    config: {
      responseMimeType: "application/json",
      responseJsonSchema: schema,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    },
  });
  const text = response.text;
  if (!text) throw new Error("empty response");
  return JSON.parse(text);
}

function mealInstruction(foods: string[]): string {
  return [
    "이 사진은 한국 사용자의 한 끼 식사입니다. 사진 속 음식을 하나도 빠짐없이 찾아 주세요.",
    "먼저 사진 속 그릇·접시·반찬통·칸을 하나씩 모두 세고, 그릇마다 무엇이 담겼는지 봅니다.",
    "칸이 나뉜 반찬통은 칸마다 따로, 사진 가장자리에 걸친 그릇이나 뚜껑 덮인 통도 놓치지 마세요.",
    "",
    "각 음식마다:",
    "- name: 실제로 보이는 음식의 구체적인 한국어 이름 (예: 풋고추, 진미채볶음, 소고기볶음, 고추장아찌). 목록과 상관없이 보이는 그대로",
    "- food: 아래 목록에 '같은 음식'이 있을 때만 목록의 이름을 그대로. 비슷해 보이거나 같은 종류일 뿐이면 빈 문자열",
    "  (틀린 예: 풋고추를 쌈채소로, 진미채를 무생채로, 장아찌·조림을 배추김치로, 다진 고기 볶음을 장조림으로 고르지 마세요)",
    "- servings: 목록의 1인분 기준으로 본 양 (0.5, 1, 1.5, 2 중 하나). 그릇 크기와 남은 양을 보고 판단",
    "- brothHalf: 국물 음식인데 국물이 절반 이하로 남아 있거나 덜어 낸 것이 보이면 true, 아니면 false",
    "- calories, sodium(mg), potassium(mg), carb(g), pro(g), fat(g): 그 양 기준 추정치 (목록에 있는 음식도 채움)",
    "음식이 아닌 것(식탁보, 수저, 컵 등)은 넣지 마세요. 음식이 없으면 items를 빈 배열로.",
    "",
    "음식 목록: " + foods.join(", "),
  ].join("\n");
}

function foodInstruction(name: string): string {
  return [
    `한국 음식 "${name}"의 보통 1인분 영양 성분을 추정해 주세요.`,
    "반찬이면 한 끼에 덜어 먹는 한 접시 기준, 요리나 한 그릇 음식이면 1인분 기준으로.",
    "serving은 그 기준 양(예: 1접시 50g), 나머지는 그 양의 calories, sodium(mg), potassium(mg), carb(g), pro(g), fat(g).",
  ].join("\n");
}

const BP_INSTRUCTION = [
  "이 사진은 가정용 혈압계 화면입니다. 화면에 표시된 측정값을 읽어 주세요.",
  "보통 위가 수축기(SYS), 가운데가 이완기(DIA), 아래가 맥박(PULSE)입니다.",
  "숫자가 또렷하지 않거나 혈압계 화면이 아니면 found를 false로, 숫자는 0으로.",
].join("\n");

function readBody(body: unknown): { image: string; mediaType: MediaType; foods: string[] } | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const image = typeof b.image === "string" ? b.image : "";
  const mediaType = MEDIA_TYPES.find((m) => m === b.mediaType);
  if (!image || image.length > MAX_IMAGE_BYTES || !mediaType) return null;
  const foods = Array.isArray(b.foods) ? b.foods.filter((f): f is string => typeof f === "string").slice(0, 400) : [];
  return { image, mediaType, foods };
}

/** Food typed by the user that is not in the app's list: estimate one serving from its name */
async function analyzeFoodName(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
  const name = typeof body?.name === "string" ? body.name.replace(/[\u0000-\u001f"]/g, "").trim().slice(0, 40) : "";
  if (!name) return json({ error: "bad request" }, 400, cors);
  try {
    return json(await askGemini(env, "", "image/jpeg", foodInstruction(name), FOOD_SCHEMA), 200, cors);
  } catch (err) {
    if (err instanceof ApiError && err.status === 429) return json({ error: "busy" }, 429, cors);
    console.error("food estimate failed", err);
    return json({ error: "analysis failed" }, 502, cors);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("Origin");
    const cors = corsHeaders(origin, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (cors["Access-Control-Allow-Origin"] === "null") return json({ error: "origin not allowed" }, 403, cors);
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405, cors);

    const path = new URL(request.url).pathname;
    if (path === "/analyze/food") return analyzeFoodName(request, env, cors);
    const input = readBody(await request.json().catch(() => null));
    if (!input) return json({ error: "bad request" }, 400, cors);

    try {
      if (path === "/analyze/meal") {
        const result = await askGemini(env, input.image, input.mediaType, mealInstruction(input.foods), MEAL_SCHEMA);
        return json(result, 200, cors);
      }
      if (path === "/analyze/bp") {
        const result = await askGemini(env, input.image, input.mediaType, BP_INSTRUCTION, BP_SCHEMA);
        return json(result, 200, cors);
      }
      return json({ error: "not found" }, 404, cors);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) return json({ error: "busy" }, 429, cors);
      if (err instanceof ApiError) {
        // Gemini's error text never contains the API key; return a short form so failures can be diagnosed.
        console.error("gemini error", err.status, err.message);
        return json({ error: "ai error", status: err.status, detail: String(err.message).slice(0, 300) }, 502, cors);
      }
      console.error("analysis failed", err);
      return json({ error: "analysis failed", detail: String(err).slice(0, 200) }, 500, cors);
    }
  },
};
