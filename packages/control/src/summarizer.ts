import type { TurnSummarizer } from './session-recap.js';

/**
 * Sends the prompt to the summarizer and aborts it after timeoutMs. Resolves to the reply and the
 * JSON its text holds from the first `{` to the last `}`, undefined when that is no JSON.
 */
export async function askSummarizer(
  summarizer: TurnSummarizer,
  prompt: string,
  timeoutMs: number,
): Promise<{ reply: Awaited<ReturnType<TurnSummarizer>>; value: unknown }> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const reply = await Promise.race([
      Promise.resolve().then(() => summarizer(prompt, controller.signal)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`timed out after ${timeoutMs} ms`));
        }, timeoutMs);
      }),
    ]);
    const { text } = reply;
    let value: unknown;
    try {
      value = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    } catch {
      value = undefined;
    }
    return { reply, value };
  } finally {
    clearTimeout(timer);
  }
}
