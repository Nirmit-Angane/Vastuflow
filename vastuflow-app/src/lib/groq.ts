const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_COMPLETION_TOKENS = 1024;

const FALLBACK_MODELS = [
    "openai/gpt-oss-120b",
    "qwen/qwen3.8-27b",
    "openai/gpt-oss-20b",
];

const NON_CHAT_MODEL_PATTERN =
    /(whisper|orpheus|tts|playai|prompt-guard|llama-guard|safeguard|\bguard\b|embed|rerank|moderation|speech|audio|transcri)/i;

interface GroqModelInfo {
    id: string;
    active?: boolean;
    context_window?: number;
}

interface CachedModels {
    models: string[];
    expiresAt: number;
}

const modelCache = new Map<string, CachedModels>();

export class GroqApiError extends Error {
    status: number;

    constructor(message: string, status = 500) {
        super(message);
        this.name = "GroqApiError";
        this.status = status;
    }
}

function isChatCapableModel(model: GroqModelInfo): boolean {
    if (!model?.id) return false;
    if (model.active === false) return false;
    if (NON_CHAT_MODEL_PATTERN.test(model.id)) return false;
    if (typeof model.context_window === "number" && model.context_window < 2048) {
        return false;
    }
    return true;
}

function scoreModel(model: GroqModelInfo): number {
    const id = model.id.toLowerCase();
    let score = 0;

    if (id.includes("gpt-oss")) score += 60;
    else if (id.includes("qwen")) score += 55;
    else if (id.includes("llama")) score += 50;
    else if (id.includes("deepseek")) score += 45;
    else if (id.includes("gemma") || id.includes("mistral") || id.includes("mixtral")) score += 40;
    else if (id.includes("compound")) score += 15;
    else if (id.includes("allam")) score += 10;
    else score += 30;

    // Prefer larger parameter counts when encoded in the model id (e.g., 120b > 70b > 27b > 20b)
    const sizeMatch = id.match(/(\d+(?:\.\d+)?)b(?:\b|[-_])/);
    if (sizeMatch) {
        score += Math.min(parseFloat(sizeMatch[1]), 200) * 0.25;
    }

    if (typeof model.context_window === "number") {
        if (model.context_window >= 32768) score += 20;
        else if (model.context_window >= 8192) score += 10;
    }

    if (id.includes("preview") || id.includes("experimental")) {
        score -= 5;
    }

    return score;
}

async function discoverCandidateModels(apiKey: string, forceRefresh = false): Promise<string[]> {
    const preferredOverride = process.env.GROQ_MODEL?.trim();
    const cached = modelCache.get(apiKey);

    let discovered: string[] = [];

    if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
        discovered = cached.models;
    } else {
        try {
            const res = await fetch(`${GROQ_BASE_URL}/models`, {
                method: "GET",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                },
                cache: "no-store",
            });

            if (res.status === 401) {
                throw new GroqApiError("Groq API Key is invalid or unauthorized (401).", 401);
            }

            if (res.ok) {
                const payload = (await res.json()) as { data?: GroqModelInfo[] };
                const list = Array.isArray(payload?.data) ? payload.data : [];
                discovered = list
                    .filter(isChatCapableModel)
                    .sort((a, b) => scoreModel(b) - scoreModel(a))
                    .map((m) => m.id);

                if (discovered.length > 0) {
                    modelCache.set(apiKey, {
                        models: discovered,
                        expiresAt: Date.now() + MODEL_CACHE_TTL_MS,
                    });
                }
            }
        } catch (error) {
            if (error instanceof GroqApiError && error.status === 401) {
                throw error;
            }
            // Fall through to cached or static fallback models if /models is unreachable
            if (cached?.models?.length) {
                discovered = cached.models;
            }
        }
    }

    const combined = [
        ...(preferredOverride ? [preferredOverride] : []),
        ...discovered,
        ...FALLBACK_MODELS,
    ];

    // Deduplicate while preserving priority order
    return Array.from(new Set(combined));
}

function parseJsonFromContent(rawContent: string): Record<string, unknown> {
    const cleaned = rawContent
        .replace(/<think>[\s\S]*?<\/think>/gi, "")
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();

    try {
        const parsed = JSON.parse(cleaned);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
    } catch {
        // Attempt extracting the first JSON object if extra prose surrounds it
        const firstBrace = cleaned.indexOf("{");
        const lastBrace = cleaned.lastIndexOf("}");
        if (firstBrace !== -1 && lastBrace > firstBrace) {
            const candidate = cleaned.slice(firstBrace, lastBrace + 1);
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                return parsed as Record<string, unknown>;
            }
        }
    }

    throw new Error("Model did not return a valid JSON object");
}

async function requestChatCompletion(
    apiKey: string,
    model: string,
    systemPrompt: string,
    userPrompt: string,
    useJsonObjectFormat: boolean
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; bodyText: string }> {
    const payload: Record<string, unknown> = {
        model,
        messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
        ],
        temperature: 0.3,
        max_completion_tokens: DEFAULT_MAX_COMPLETION_TOKENS,
    };

    if (useJsonObjectFormat) {
        payload.response_format = { type: "json_object" };
    }

    const response = await fetch(`${GROQ_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        cache: "no-store",
    });

    if (!response.ok) {
        return {
            ok: false,
            status: response.status,
            bodyText: await response.text(),
        };
    }

    const json = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
    };
    const content = json.choices?.[0]?.message?.content;

    if (!content) {
        return {
            ok: false,
            status: 502,
            bodyText: "Empty response from Groq",
        };
    }

    const parsed = parseJsonFromContent(content);
    return { ok: true, data: parsed };
}

export interface GroqJsonCompletionOptions<T> {
    systemPrompt: string;
    userPrompt: string;
    validate: (parsed: Record<string, unknown>) => T;
}

/**
 * Executes a Groq chat completion returning validated JSON, automatically discovering
 * compatible models for the active GROQ_API_KEY and falling back across candidates.
 */
export async function generateGroqJson<T>({
    systemPrompt,
    userPrompt,
    validate,
}: GroqJsonCompletionOptions<T>): Promise<{ result: T; model: string }> {
    const apiKey = process.env.GROQ_API_KEY?.trim();
    if (!apiKey) {
        throw new GroqApiError("Groq API Key not configured", 500);
    }

    const candidates = await discoverCandidateModels(apiKey);
    let refreshedAfterError = false;
    let lastErrorMessage = "No compatible Groq chat model succeeded";

    for (let i = 0; i < candidates.length; i++) {
        const model = candidates[i];

        try {
            let attempt = await requestChatCompletion(apiKey, model, systemPrompt, userPrompt, true);

            // Retry once without response_format if the model rejects json_object mode
            if (
                !attempt.ok &&
                attempt.status === 400 &&
                /response_format|json_validate_failed|json_object/i.test(attempt.bodyText)
            ) {
                attempt = await requestChatCompletion(apiKey, model, systemPrompt, userPrompt, false);
            }

            if (attempt.ok) {
                const validated = validate(attempt.data);
                return { result: validated, model };
            }

            if (attempt.status === 401) {
                throw new GroqApiError(`Groq API Error: 401 ${attempt.bodyText}`, 401);
            }

            lastErrorMessage = `Groq API Error (${model}): ${attempt.status} ${attempt.bodyText}`;

            // If cached model list returned a retired/missing model, refresh once from /models
            if (
                !refreshedAfterError &&
                (attempt.status === 404 ||
                    /model_not_found|decommissioned|does not exist/i.test(attempt.bodyText))
            ) {
                refreshedAfterError = true;
                modelCache.delete(apiKey);
                const refreshed = await discoverCandidateModels(apiKey, true);
                const remaining = new Set(candidates.slice(i + 1));
                for (const m of refreshed) {
                    if (m !== model && !remaining.has(m)) {
                        candidates.push(m);
                    }
                }
            }
        } catch (error) {
            if (error instanceof GroqApiError && error.status === 401) {
                throw error;
            }
            const err = error as Error;
            lastErrorMessage = `Groq API Error (${model}): ${err.message}`;
        }
    }

    throw new GroqApiError(lastErrorMessage, 502);
}
