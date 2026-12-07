/**
 * LLM layer: one adapter per vendor wire format. An adapter recognises a parsed
 * event payload and translates it into a vendor-neutral delta. Supporting a new
 * vendor means adding one entry here.
 */

export type LlmVendor = 'anthropic' | 'openai' | 'openai-responses' | 'gemini' | 'bedrock' | 'titan' | 'meta' | 'cohere' | 'ollama'

export interface ToolDelta {
  /** Identifies the call across deltas; omitted = continue the latest call. */
  key?: string
  name?: string
  args?: string
}

export interface LlmDelta {
  text?: string
  reasoning?: string
  tools?: ToolDelta[]
  model?: string
  finish?: string
  inputTokens?: number
  outputTokens?: number
  error?: string
}

export interface LlmAdapter {
  id: LlmVendor
  label: string
  /** True when this payload identifies the format (used for auto detection). */
  matches(json: any, eventType: string): boolean
  read(json: any, eventType: string, seq: number): LlmDelta
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)
const list = (v: unknown): any[] => (Array.isArray(v) ? v : [])
const join = (parts: unknown[]) => str(parts.filter((p) => typeof p === 'string').join(''))
const errorText = (e: any): string | undefined => (e ? str(e.message) ?? str(e) ?? JSON.stringify(e) : undefined)

const anthropic: LlmAdapter = {
  id: 'anthropic',
  label: 'Anthropic Messages',
  matches: (j) => ['message_start', 'content_block_start', 'content_block_delta', 'message_delta'].includes(j.type) || (j.type === 'error' && !!j.error?.type),
  read(j) {
    switch (j.type) {
      case 'message_start':
        return { model: str(j.message?.model), inputTokens: num(j.message?.usage?.input_tokens) }
      case 'content_block_start': {
        const block = j.content_block
        if (block?.type === 'tool_use' || block?.type === 'server_tool_use') return { tools: [{ key: String(j.index), name: str(block.name) }] }
        return { text: str(block?.text) }
      }
      case 'content_block_delta':
        return {
          text: str(j.delta?.text),
          reasoning: str(j.delta?.thinking),
          tools: str(j.delta?.partial_json) ? [{ key: String(j.index), args: j.delta.partial_json }] : undefined,
        }
      case 'message_delta':
        return { finish: str(j.delta?.stop_reason), inputTokens: num(j.usage?.input_tokens), outputTokens: num(j.usage?.output_tokens) }
      case 'error':
        return { error: errorText(j.error) }
      default:
        return {}
    }
  },
}

/** Chat Completions and legacy Completions, including OpenAI-compatible servers (Azure, Mistral, Groq, DeepSeek, OpenRouter, vLLM…). */
const openai: LlmAdapter = {
  id: 'openai',
  label: 'OpenAI chat / compatible',
  matches: (j) => Array.isArray(j.choices) && (/^(chat\.completion|text_completion)/.test(j.object ?? '') || !!j.choices[0]?.delta || typeof j.choices[0]?.text === 'string'),
  read(j) {
    const choice = list(j.choices).find((c) => (c?.index ?? 0) === 0)
    const delta = choice?.delta
    const usage = j.usage ?? j.x_groq?.usage
    return {
      model: str(j.model),
      text: str(delta?.content) ?? str(delta?.refusal) ?? str(choice?.text),
      reasoning: str(delta?.reasoning_content) ?? str(delta?.reasoning),
      tools: delta?.tool_calls
        ? list(delta.tool_calls).map((t) => ({ key: t.index !== undefined || t.id ? String(t.index ?? t.id) : undefined, name: str(t.function?.name), args: str(t.function?.arguments) }))
        : undefined,
      finish: str(choice?.finish_reason),
      inputTokens: num(usage?.prompt_tokens),
      outputTokens: num(usage?.completion_tokens),
      error: errorText(j.error),
    }
  },
}

const openaiResponses: LlmAdapter = {
  id: 'openai-responses',
  label: 'OpenAI Responses',
  matches: (j) => typeof j.type === 'string' && j.type.startsWith('response.'),
  read(j) {
    const key = String(j.output_index ?? 0)
    switch (j.type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        return { text: str(j.delta) }
      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta':
        return { reasoning: str(j.delta) }
      case 'response.output_item.added':
        return j.item?.type === 'function_call' ? { tools: [{ key, name: str(j.item.name) }] } : {}
      case 'response.function_call_arguments.delta':
        return { tools: [{ key, args: str(j.delta) }] }
      case 'response.created':
        return { model: str(j.response?.model) }
      case 'response.completed':
      case 'response.incomplete':
      case 'response.failed':
        return {
          model: str(j.response?.model),
          finish: str(j.response?.incomplete_details?.reason) ?? str(j.response?.status),
          inputTokens: num(j.response?.usage?.input_tokens),
          outputTokens: num(j.response?.usage?.output_tokens),
          error: errorText(j.response?.error),
        }
      case 'error':
        return { error: errorText(j.error ?? j.message) }
      default:
        return {}
    }
  },
}

/** Google Gemini and Vertex AI `streamGenerateContent?alt=sse`. */
const gemini: LlmAdapter = {
  id: 'gemini',
  label: 'Google Gemini',
  matches: (j) => Array.isArray(j.candidates) || (!!j.usageMetadata && !!j.modelVersion),
  read(j, _type, seq) {
    const candidate = list(j.candidates).find((c) => (c?.index ?? 0) === 0)
    const parts = list(candidate?.content?.parts)
    const calls = parts.filter((p) => p?.functionCall)
    return {
      model: str(j.modelVersion),
      text: join(parts.filter((p) => !p?.thought).map((p) => p?.text)),
      reasoning: join(parts.filter((p) => p?.thought).map((p) => p?.text)),
      tools: calls.length ? calls.map((p, i) => ({ key: `${seq}-${i}`, name: str(p.functionCall.name), args: JSON.stringify(p.functionCall.args ?? {}) })) : undefined,
      finish: str(candidate?.finishReason) ?? str(j.promptFeedback?.blockReason),
      inputTokens: num(j.usageMetadata?.promptTokenCount),
      outputTokens: num(j.usageMetadata?.candidatesTokenCount),
      error: errorText(j.error),
    }
  },
}

/** Each Converse event with the field that proves it, since names like `metadata` are common elsewhere. */
const CONVERSE_SHAPES: Record<string, (body: any) => boolean> = {
  messageStart: (b) => typeof b?.role === 'string',
  contentBlockStart: (b) => typeof b?.contentBlockIndex === 'number',
  contentBlockDelta: (b) => typeof b?.contentBlockIndex === 'number',
  contentBlockStop: (b) => typeof b?.contentBlockIndex === 'number',
  messageStop: (b) => typeof b?.stopReason === 'string',
  metadata: (b) => typeof b?.usage?.inputTokens === 'number',
}

/** Converse payloads are named by the frame; Amazon Nova's invoke stream wraps them as `{eventName: payload}`. */
function converseEvent(j: any, eventType: string): [string, any] {
  const wrapped = Object.keys(CONVERSE_SHAPES).find((name) => typeof j[name] === 'object')
  return wrapped ? [wrapped, j[wrapped]] : [eventType, j]
}

const bedrock: LlmAdapter = {
  id: 'bedrock',
  label: 'Amazon Bedrock Converse',
  matches(j, eventType) {
    const [name, body] = converseEvent(j, eventType)
    return !!CONVERSE_SHAPES[name]?.(body)
  },
  read(j, eventType) {
    const [name, body] = converseEvent(j, eventType)
    const key = String(body?.contentBlockIndex ?? 0)
    switch (name) {
      case 'contentBlockStart':
        return body.start?.toolUse ? { tools: [{ key, name: str(body.start.toolUse.name) }] } : {}
      case 'contentBlockDelta':
        return {
          text: str(body.delta?.text),
          reasoning: str(body.delta?.reasoningContent?.text),
          tools: body.delta?.toolUse ? [{ key, args: str(body.delta.toolUse.input) }] : undefined,
        }
      case 'messageStop':
        return { finish: str(body.stopReason) }
      case 'metadata':
        return { inputTokens: num(body.usage?.inputTokens), outputTokens: num(body.usage?.outputTokens) }
      default:
        return {}
    }
  },
}

/** Amazon Titan on Bedrock's invoke stream. */
const titan: LlmAdapter = {
  id: 'titan',
  label: 'Amazon Titan',
  matches: (j) => typeof j.outputText === 'string',
  read: (j) => ({
    text: str(j.outputText),
    finish: str(j.completionReason),
    inputTokens: num(j.inputTextTokenCount),
    outputTokens: num(j.totalOutputTextTokenCount),
  }),
}

/** Meta: the Llama API's native events, and Llama models on Bedrock (`generation`). */
const meta: LlmAdapter = {
  id: 'meta',
  label: 'Meta Llama',
  matches: (j) => typeof j.event?.event_type === 'string' || typeof j.generation === 'string',
  read(j) {
    if (typeof j.generation === 'string') {
      return {
        text: str(j.generation),
        finish: str(j.stop_reason),
        inputTokens: num(j.prompt_token_count),
        outputTokens: num(j.generation_token_count),
      }
    }
    const event = j.event ?? {}
    const delta = event.delta
    const metric = (pattern: RegExp) => num(list(event.metrics).find((m) => pattern.test(m?.metric ?? ''))?.value)
    return {
      text: delta?.type === 'text' ? str(delta.text) : undefined,
      reasoning: delta?.type === 'reasoning' ? str(delta.reasoning) : undefined,
      tools: delta?.type === 'tool_call' ? [{ key: str(delta.id), name: str(delta.function?.name), args: str(delta.function?.arguments) }] : undefined,
      finish: str(event.stop_reason),
      inputTokens: metric(/prompt.*token/i),
      outputTokens: metric(/(completion|generat).*token/i),
      error: errorText(j.error),
    }
  },
}

const cohere: LlmAdapter = {
  id: 'cohere',
  label: 'Cohere v2 chat',
  matches: (j) => ['message-start', 'content-start', 'content-delta', 'tool-plan-delta', 'tool-call-start'].includes(j.type),
  read(j) {
    const message = j.delta?.message
    const key = String(j.index ?? 0)
    switch (j.type) {
      case 'content-delta':
        return { text: str(message?.content?.text), reasoning: str(message?.content?.thinking) }
      case 'tool-plan-delta':
        return { reasoning: str(message?.tool_plan) }
      case 'tool-call-start':
      case 'tool-call-delta':
        return { tools: [{ key, name: str(message?.tool_calls?.function?.name), args: str(message?.tool_calls?.function?.arguments) }] }
      case 'message-end': {
        const tokens = j.delta?.usage?.tokens ?? j.delta?.usage?.billed_units
        return { finish: str(j.delta?.finish_reason), inputTokens: num(tokens?.input_tokens), outputTokens: num(tokens?.output_tokens), error: errorText(j.delta?.error) }
      }
      default:
        return {}
    }
  },
}

/** Ollama `/api/chat` and `/api/generate` (NDJSON). */
const ollama: LlmAdapter = {
  id: 'ollama',
  label: 'Ollama',
  matches: (j) => typeof j.done === 'boolean' && (!!j.message || typeof j.response === 'string'),
  read(j, _type, seq) {
    const calls = list(j.message?.tool_calls)
    return {
      model: str(j.model),
      text: str(j.message?.content) ?? str(j.response),
      reasoning: str(j.message?.thinking) ?? str(j.thinking),
      tools: calls.length ? calls.map((t, i) => ({ key: `${seq}-${i}`, name: str(t.function?.name), args: JSON.stringify(t.function?.arguments ?? {}) })) : undefined,
      finish: j.done ? str(j.done_reason) ?? 'stop' : undefined,
      inputTokens: num(j.prompt_eval_count),
      outputTokens: num(j.eval_count),
      error: errorText(j.error),
    }
  },
}

/** Detection order: formats with unambiguous markers first. */
export const LLM_ADAPTERS: readonly LlmAdapter[] = [anthropic, openaiResponses, cohere, openai, gemini, meta, ollama, bedrock, titan]

export const adapterFor = (id: LlmVendor): LlmAdapter => LLM_ADAPTERS.find((a) => a.id === id)!
