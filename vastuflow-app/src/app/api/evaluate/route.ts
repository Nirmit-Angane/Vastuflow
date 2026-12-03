import { NextResponse } from "next/server";
import { generateGroqJson, GroqApiError } from "@/lib/groq";

const VALID_STATUSES = new Set(["best", "good", "bad", "worst"] as const);
type VastuStatus = "best" | "good" | "bad" | "worst";

export async function POST(req: Request) {
    try {
        const { itemName, zone } = await req.json();

        if (!itemName || !zone) {
            return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
        }

        const prompt = `You are an expert in Vastu Shastra.
A user has placed a custom item named "${itemName}" in the "${zone}" zone of their floor plan.

Please evaluate this placement based on Vastu principles and provide:
1. Status: One of "best", "good", "bad", "worst".
2. Reasoning: A brief explanation (1-2 sentences) why this status was chosen.
3. Fix: A practical remedy (1-2 sentences) if the status is bad or worst. If the status is good or best, provide a tip to enhance its energy.

Respond strictly in valid JSON format with exactly these three keys: "status", "reasoning", and "fix". Do not include Markdown blocks or any other text.`;

        const { result } = await generateGroqJson({
            systemPrompt: "You output strict JSON. No markdown backticks.",
            userPrompt: prompt,
            validate: (parsed) => {
                const rawStatus = typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : "";
                const reasoning = typeof parsed.reasoning === "string" ? parsed.reasoning.trim() : "";
                const fix = typeof parsed.fix === "string" ? parsed.fix.trim() : "";

                if (!VALID_STATUSES.has(rawStatus as VastuStatus) || !reasoning || !fix) {
                    throw new Error("Response missing valid 'status', 'reasoning', or 'fix' fields");
                }

                return {
                    status: rawStatus as VastuStatus,
                    reasoning,
                    fix,
                };
            },
        });

        return NextResponse.json(result);
    } catch (error: unknown) {
        const status = error instanceof GroqApiError ? error.status : 500;
        const err = error as Error;
        console.error("Evaluation API Error:", err);
        return NextResponse.json({ error: err.message || "Failed to evaluate placement" }, { status });
    }
}
