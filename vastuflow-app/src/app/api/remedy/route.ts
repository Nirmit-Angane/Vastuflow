import { NextResponse } from "next/server";
import { generateGroqJson, GroqApiError } from "@/lib/groq";

export async function POST(req: Request) {
    try {
        const { itemType, zone, status } = await req.json();

        if (!itemType || !zone || !status) {
            return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
        }

        const prompt = `You are an expert in Vastu Shastra.
A user has placed a "${itemType}" in the "${zone}" zone of their floor plan.
According to Vastu principles, this placement is considered "${status}".

Since this placement is bad or worst, please provide:
1. A brief reasoning (1-2 sentences) explaining why this is considered ${status} in Vastu.
2. A practical, actionable remedy (1-2 sentences) to fix or mitigate this defect without requiring structural demolition. Focus on elemental correctors, colors, plants, or specific objects.

Respond strictly in valid JSON format with exactly these two keys: "reasoning" and "fix". Do not include Markdown blocks or any other text.`;

        const { result } = await generateGroqJson({
            systemPrompt: "You output strict JSON. No markdown backticks.",
            userPrompt: prompt,
            validate: (parsed) => {
                const reasoning = typeof parsed.reasoning === "string" ? parsed.reasoning.trim() : "";
                const fix = typeof parsed.fix === "string" ? parsed.fix.trim() : "";
                if (!reasoning || !fix) {
                    throw new Error("Response missing required 'reasoning' or 'fix' fields");
                }
                return { reasoning, fix };
            },
        });

        return NextResponse.json(result);
    } catch (error: unknown) {
        const status = error instanceof GroqApiError ? error.status : 500;
        const err = error as Error;
        console.error("Remedy API Error:", err);
        return NextResponse.json({ error: err.message || "Failed to generate remedy" }, { status });
    }
}
