import { NextRequest, NextResponse } from "next/server";
import { chatWithLLM, toChatMessages } from "@/lib/llm";
import { WELFARE_AGENT_PROMPT } from "@/lib/prompts";
import { searchSchemes, type UserProfile } from "@/lib/myscheme";
import schemes from "@/data/schemes.json";
import { matchSchemes } from "@/lib/schemes";
import type { CitizenProfile, Scheme } from "@/lib/types";
import { rateLimit, getRateLimitKey } from "@/lib/rate-limit";

/**
 * Extract [PROFILE_COMPLETE: {...}] from LLM response
 */
function extractProfile(text: string): UserProfile | null {
  const match = text.match(/\[PROFILE_COMPLETE:\s*(\{[^}]+\})\]/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

/**
 * Convert myScheme profile to local CitizenProfile for fallback matching
 */
function toLocalProfile(profile: UserProfile): CitizenProfile {
  const casteMap: Record<string, "general" | "obc" | "sc" | "st" | "ews"> = {
    General: "general",
    OBC: "obc",
    SC: "sc",
    ST: "st",
  };
  return {
    gender:
      profile.gender === "Male"
        ? "male"
        : profile.gender === "Female"
          ? "female"
          : "other",
    age: profile.age,
    state: profile.state,
    category: casteMap[profile.caste || "General"] || "general",
    bplCard: profile.isBpl,
    hasDisability: profile.disability,
  };
}

export async function POST(req: NextRequest) {
  try {
    // Rate limit: 30 messages per minute per IP
    const limited = rateLimit(getRateLimitKey(req, "chat"), { maxRequests: 30, windowMs: 60_000 });
    if (limited) {
      return NextResponse.json(
        { error: "Too many requests. Please wait a moment." },
        { status: 429, headers: { "Retry-After": String(limited.retryAfter) } }
      );
    }

    const { messages, language = "hi" } = await req.json();

    if (!messages || !Array.isArray(messages)) {
      return NextResponse.json(
        { error: "Messages array required" },
        { status: 400 }
      );
    }

    const langInstruction =
      language === "hi"
        ? "\n\nIMPORTANT: Respond in Hindi (Devanagari script). Use simple Hindi that everyone can understand. Ensure any scheme name (name) or benefit description (benefit) inside [SCHEME_CARD] tags is also translated into Hindi."
        : "\n\nIMPORTANT: Respond in simple English. Ensure all [SCHEME_CARD] tags use English contents.";

    const systemPrompt = WELFARE_AGENT_PROMPT + langInstruction;

    const chatMessages = toChatMessages(
      messages.map((m: { role: string; content: string }) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      }))
    );

    // Step 1: Get initial LLM response
    let response = await chatWithLLM(chatMessages, systemPrompt);

    // Step 2: Check if the LLM emitted a [PROFILE_COMPLETE] tag
    const profile = extractProfile(response);

    if (profile) {
      console.log("[Adhikaar] Profile detected, searching myScheme.gov.in:", profile);

      let schemeData = "";

      try {
        // Try live myScheme.gov.in API
        const result = await searchSchemes(profile, {
          lang: language,
          size: 15,
        });

        if (result.total > 0) {
          // Add context about BPL/distress status for the LLM to prioritize
          const extraContext = [];
          if (profile.isBpl) extraContext.push("BPL card holder");
          if (profile.isEconomicDistress) extraContext.push("in economic distress");

          schemeData = `\n\n[SYSTEM: Live search results from myScheme.gov.in — ${result.total} schemes found for this profile.`;
          if (extraContext.length > 0) {
            schemeData += ` Note: User is ${extraContext.join(" and ")} — prioritize schemes for economically weaker sections.`;
          }
          schemeData += ` Top matches:\n`;
          schemeData += result.schemes
            .slice(0, 10)
            .map(
              (s, i) =>
                `${i + 1}. ${s.schemeName} (${s.schemeShortTitle || s.slug}) — ${s.briefDescription?.slice(0, 150)}... | Ministry: ${s.nodalMinistryName} | Benefit: ${s.benefitTypes || "Various"} | Level: ${s.level}`
            )
            .join("\n");
          schemeData += `\n\nPresent the top 5 most relevant schemes using [SCHEME_CARD] tags. Source: myScheme.gov.in (${result.total} total matches)]`;

          console.log(`[Adhikaar] myScheme returned ${result.total} schemes`);
        } else {
          throw new Error("No results from myScheme API");
        }
      } catch (apiError) {
        // Fallback to local static schemes
        console.log("[Adhikaar] myScheme API failed, falling back to local data:", apiError);

        const localProfile = toLocalProfile(profile);
        const matched = matchSchemes(localProfile, schemes as Scheme[]);

        if (matched.length > 0) {
          schemeData = `\n\n[SYSTEM: Local scheme database results — ${matched.length} matches found:\n`;
          schemeData += matched
            .slice(0, 8)
            .map(
              (m, i) =>
                `${i + 1}. ${m.scheme.name} — ${m.scheme.description} | Benefit: ${m.scheme.maxBenefit} | Eligibility: ${m.eligibilityScore}% | Documents needed: ${m.scheme.documentsRequired.join(", ")}`
            )
            .join("\n");
          schemeData += `\n\nPresent the top 5 using [SCHEME_CARD] tags. When the user picks a scheme, list the exact documents they'll need from the "Documents needed" field above. Note: using local database (offline mode).]`;
        }
      }

      if (schemeData) {
        // Step 3: Feed scheme data back to LLM for a formatted response
        const followUpMessages = [
          ...chatMessages,
          { role: "assistant" as const, content: response },
          { role: "user" as const, content: schemeData },
        ];

        response = await chatWithLLM(followUpMessages, systemPrompt);
      }
    }

    return NextResponse.json({ message: response });
  } catch (error) {
    console.error("Chat API error:", error);
    return NextResponse.json(
      { error: "Failed to process chat message" },
      { status: 500 }
    );
  }
}
