import { config } from '../config';
import {
  GEMINI_CIRCUIT_COOLDOWN_MS,
  GEMINI_CIRCUIT_FAILURE_THRESHOLD,
  GEMINI_MAX_HALF_OPEN_PROBES,
  GEMINI_MAX_RETRY_AFTER_MS,
  GeminiCircuitBreaker,
  GeminiCircuitBreakerOptions,
  GeminiCircuitMetrics,
  GeminiCircuitOpenError,
  GeminiFailureCategory,
  GeminiHttpError,
  GeminiInvalidResponseError,
  MAX_GEMINI_RESPONSE_BYTES,
  classifyGeminiFailure,
  parseGeminiRetryAfterHeader,
  readBoundedGeminiJsonResponse,
  safeCancelGeminiBody,
} from './geminiResilience';

export {
  GEMINI_CIRCUIT_COOLDOWN_MS,
  GEMINI_CIRCUIT_FAILURE_THRESHOLD,
  GEMINI_MAX_HALF_OPEN_PROBES,
  GEMINI_MAX_RETRY_AFTER_MS,
  MAX_GEMINI_RESPONSE_BYTES,
};

export interface AiAdvisorRequest {
  query: string;
  context?: {
    location?: { latitude: number; longitude: number; name?: string };
    targetSpecies?: string;
    tide?: string;
    weather?: string;
  };
}

export interface AiAdvisorResponse {
  answer: string;
  tips: string[];
  recommendedGear?: {
    rod?: string;
    line?: string;
    hookSize?: string;
    bait?: string;
  };
  safetyNotice?: string;
  source: 'gemini' | 'rule_engine';
}

export const GEMINI_ENDPOINT_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent';
const GEMINI_TIMEOUT_MS = 5000;

interface GeminiResponsePayload {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: unknown;
      }>;
    };
  }>;
}

let geminiCircuitBreaker = new GeminiCircuitBreaker();
let geminiMaxResponseBytes = MAX_GEMINI_RESPONSE_BYTES;

export function getGeminiCircuitMetrics(): GeminiCircuitMetrics {
  return geminiCircuitBreaker.getMetrics();
}

export function getPassiveGeminiCircuitMetrics(): {
  state: string;
  consecutiveFailures: number;
  totalCalls: number;
  totalFailures: number;
  totalSuccesses: number;
  totalRejections: number;
} {
  return geminiCircuitBreaker.getPassiveMetrics();
}

export function resetGeminiResilience(): void {
  geminiCircuitBreaker = new GeminiCircuitBreaker();
  geminiMaxResponseBytes = MAX_GEMINI_RESPONSE_BYTES;
}

export function configureGeminiResilienceForTesting(options?: {
  circuitBreaker?: GeminiCircuitBreakerOptions;
  maxResponseBytes?: number;
}): void {
  geminiCircuitBreaker = new GeminiCircuitBreaker(options?.circuitBreaker);
  geminiMaxResponseBytes =
    options?.maxResponseBytes !== undefined &&
    Number.isFinite(options.maxResponseBytes) &&
    options.maxResponseBytes >= 0
      ? Math.floor(options.maxResponseBytes)
      : MAX_GEMINI_RESPONSE_BYTES;
}

function logGeminiWarning(event: {
  provider: 'gemini';
  category: GeminiFailureCategory;
  status?: number;
  timedOut: boolean;
}): void {
  console.warn('[AI_PROVIDER_WARNING]', {
    provider: event.provider,
    category: event.category,
    ...(event.status !== undefined ? { status: event.status } : {}),
    timedOut: event.timedOut,
  });
}

export class AiAssistantService {
  public static async askAdvisor(req: AiAdvisorRequest): Promise<AiAdvisorResponse> {
    const userPrompt = req.query.toLowerCase();
    const apiKey = typeof config.geminiApiKey === 'string' ? config.geminiApiKey.trim() : '';

    // If Gemini API key is configured, query Gemini Generative Language API via header auth
    if (apiKey) {
      try {
        const answer = await geminiCircuitBreaker.execute(async () => {
          const timeoutSignal = AbortSignal.timeout(GEMINI_TIMEOUT_MS);
          const geminiRes = await fetch(GEMINI_ENDPOINT_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    {
                      text: `You are the Smart Fishing Morocco AI Advisor, an expert in Atlantic & Mediterranean surfcasting, rock fishing, and offshore angling in Morocco.
Context: ${JSON.stringify(req.context || {})}
User question: ${req.query}
Provide a clear answer, fishing tips, recommended gear, and safety precautions.`,
                    },
                  ],
                },
              ],
            }),
            signal: timeoutSignal,
          });

          if (!geminiRes.ok) {
            await safeCancelGeminiBody(geminiRes.body);
            const shouldCheckRetryAfter =
              geminiRes.status === 429 || (geminiRes.status >= 500 && geminiRes.status < 600);
            const retryAfterMs = shouldCheckRetryAfter
              ? parseGeminiRetryAfterHeader(
                  geminiRes.headers?.get('retry-after'),
                  geminiCircuitBreaker.now()
                )
              : undefined;
            throw new GeminiHttpError(geminiRes.status, retryAfterMs);
          }

          const data = await readBoundedGeminiJsonResponse(
            geminiRes,
            geminiMaxResponseBytes,
            timeoutSignal
          );

          const payload =
            typeof data === 'object' && data !== null ? (data as GeminiResponsePayload) : undefined;
          const candidates = Array.isArray(payload?.candidates) ? payload.candidates : undefined;
          const parts = Array.isArray(candidates?.[0]?.content?.parts)
            ? candidates[0].content?.parts
            : undefined;
          const text = parts?.[0]?.text;

          if (typeof text === 'string' && text.trim() !== '') {
            return text;
          }

          throw new GeminiInvalidResponseError(geminiRes.status);
        });

        return {
          answer,
          tips: [
            'Time your cast 2 hours before high tide for peak strike rates.',
            'Use fresh local Moroccan sardine or ragworm for best results.',
          ],
          source: 'gemini',
        };
      } catch (err: unknown) {
        const classified = classifyGeminiFailure(err);
        if (!(err instanceof GeminiCircuitOpenError)) {
          logGeminiWarning({
            provider: 'gemini',
            category: classified.category,
            status: classified.statusCode,
            timedOut: classified.timedOut,
          });
        } else {
          logGeminiWarning({
            provider: 'gemini',
            category: 'circuit_open',
            timedOut: false,
          });
        }
      }
    }

    // Expert rule-based response for Moroccan waters
    return this.generateExpertAdvice(userPrompt, req.context);
  }

  private static generateExpertAdvice(query: string, context?: AiAdvisorRequest['context']): AiAdvisorResponse {
    if (query.includes('bass') || query.includes('loubina') || query.includes('loup')) {
      return {
        answer:
          'European Seabass (Loubina) in Moroccan waters thrives in oxygenated white water, surf breaks, and rocky outlets. They feed aggressively on incoming tides near dawn or dusk.',
        tips: [
          'Fish during rising tides with 1.0m - 1.8m wave height for optimal foam cover.',
          'Effective lures: 12-14cm sinking minnows, soft plastic sandeels, and live sardine.',
          'Look for current breaks and rip currents where baitfish wash out.',
        ],
        recommendedGear: {
          rod: '2.7m - 3.0m Spinning rod (15-50g action)',
          line: 'PE 1.2 - 1.5 Braid with 0.35mm fluorocarbon leader',
          hookSize: '1/0 to 3/0 Wide gape hook',
          bait: 'Live sardine, Korean ragworm, or jerkbait lures',
        },
        safetyNotice: 'Watch out for rogue waves when fishing from Atlantic rock ledges.',
        source: 'rule_engine',
      };
    }

    if (query.includes('bream') || query.includes('sar') || query.includes('dorade')) {
      return {
        answer:
          'Sar (White Seabream) and Dorade Royale are abundant on Moroccan rock reefs and sandy embayments. They favor surging wave action that dislodges crustaceans and mollusks.',
        tips: [
          'Crushed sea urchin or sardine paste (broumé) acts as an irresistible groundbait.',
          'Fish the rising tide into full high tide close to submerged rocks.',
          'Use sensitive quiver tips to detect light taps.',
        ],
        recommendedGear: {
          rod: '4.2m - 4.5m Surfcasting or Bolognese rock rod',
          line: '0.28mm Monofilament or PE 1.0 Braid with 0.22mm Fluorocarbon leader',
          hookSize: '#2 to #6 Chinu hooks',
          bait: 'Fresh shrimp, crab chunks, mussels, or lugworm',
        },
        safetyNotice: 'Ensure non-slip wading boots on wet, weed-covered rocky shelves.',
        source: 'rule_engine',
      };
    }

    if (query.includes('dakhla') || query.includes('corvina') || query.includes('meagre') || query.includes('courbine')) {
      return {
        answer:
          'Meagre (Courbine) in the Moroccan Sahara/Dakhla is a world-class target. Massive specimens cruise sandy gutters and lagoons hunting mullet and cephalopods.',
        tips: [
          'Night sessions during new or full moon tides offer maximum success.',
          'Target drop-offs and channels with strong tidal current.',
          'Allow the fish to run before setting strong circle hooks.',
        ],
        recommendedGear: {
          rod: 'Heavy surfcasting rod 4.5m (100-250g casting weight)',
          line: '0.45mm - 0.50mm Monofilament with 0.70mm shock leader',
          hookSize: '4/0 - 6/0 Forged hook',
          bait: 'Whole fresh cuttlefish, whole fresh squid, or live mullet',
        },
        safetyNotice: 'Always carry a GPS and high-lumen headlamp for night shore fishing.',
        source: 'rule_engine',
      };
    }

    return {
      answer:
        'Welcome to the Smart Fishing Morocco Advisor. Moroccan coasts offer world-class fishing influenced by the Atlantic swell and Canary Current. We recommend matching your tackle to the targeted spot, observing tide transitions, and honoring minimum legal catch sizes.',
      tips: [
        'Rising tide (2 hours before high) is consistently the most productive tide phase.',
        'Match wave height: 0.8m to 1.6m is prime for coastal shore and surfcasting.',
        'Check water clarity: murky water favors smelly natural baits, crystal water favors lures.',
      ],
      recommendedGear: {
        rod: 'Medium-heavy surfcasting or spinning setup',
        line: 'PE 1.2 braid with fluorocarbon shock leader',
        hookSize: '#1 - 2/0 All-purpose marine hooks',
        bait: 'Moroccan Atlantic sardine, shrimp, or squid',
      },
      safetyNotice: 'Never turn your back on the Atlantic swell. Check safety indices before heading out.',
      source: 'rule_engine',
    };
  }
}
