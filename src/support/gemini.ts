import { config } from '../config.js';

/** Minimal Gemini REST client for function calling. */
export interface Part {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: unknown; id?: string };
}
export interface Content {
  role: 'user' | 'model';
  parts: Part[];
}
export type ToolMode = 'ANY' | 'AUTO' | 'NONE'; // ANY: the model must call a tool

export async function generate(
  model: string, system: string, contents: Content[], tools: unknown[], mode: ToolMode, signal: AbortSignal,
): Promise<Content> {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': config.GEMINI_API_KEY! },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents,
      tools: [{ functionDeclarations: tools }],
      toolConfig: { functionCallingConfig: { mode } },
      generationConfig: { temperature: 0, maxOutputTokens: 1024 },
    }),
    signal,
  });
  if (!res.ok) throw new Error(`Gemini ${model} returned ${res.status}`);
  const json = (await res.json()) as { candidates?: { content?: Content }[] };
  const content = json.candidates?.[0]?.content;
  if (!content?.parts?.length) throw new Error(`Gemini ${model} returned no content`);
  // Returned unchanged: its parts carry signatures the next request must include.
  return content;
}
