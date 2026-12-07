/** Starter requests inserted by the /llm-* slash commands. */

export interface LlmTemplate {
  slash: string
  label: string
  url: string
  headers: [string, string][]
  body: unknown
}

const messages = [{ role: 'user', content: 'Explain server-sent events in two sentences.' }]
const json: [string, string] = ['Content-Type', 'application/json']

export const LLM_TEMPLATES: LlmTemplate[] = [
  {
    slash: 'llm-openai',
    label: 'OpenAI Stream',
    url: 'https://api.openai.com/v1/chat/completions',
    headers: [['Authorization', 'Bearer {{OPENAI_API_KEY}}'], json],
    body: { model: 'gpt-4.1-mini', stream: true, stream_options: { include_usage: true }, messages },
  },
  {
    slash: 'llm-anthropic',
    label: 'Anthropic Stream',
    url: 'https://api.anthropic.com/v1/messages',
    headers: [['x-api-key', '{{ANTHROPIC_API_KEY}}'], ['anthropic-version', '2023-06-01'], json],
    body: { model: 'claude-sonnet-5-5', max_tokens: 1024, stream: true, messages },
  },
  {
    slash: 'llm-gemini',
    label: 'Google Gemini Stream',
    url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    headers: [['x-goog-api-key', '{{GEMINI_API_KEY}}'], json],
    body: { contents: [{ role: 'user', parts: [{ text: messages[0].content }] }] },
  },
  {
    slash: 'llm-bedrock',
    label: 'Amazon Bedrock Stream',
    url: 'https://bedrock-runtime.{{AWS_REGION}}.amazonaws.com/model/{{BEDROCK_MODEL_ID}}/converse-stream',
    headers: [['Authorization', 'Bearer {{AWS_BEARER_TOKEN_BEDROCK}}'], json],
    body: { messages: [{ role: 'user', content: [{ text: messages[0].content }] }] },
  },
  {
    slash: 'llm-meta',
    label: 'Meta Llama Stream',
    url: 'https://api.llama.com/v1/chat/completions',
    headers: [['Authorization', 'Bearer {{LLAMA_API_KEY}}'], json],
    body: { model: '{{LLAMA_MODEL}}', stream: true, messages },
  },
  {
    slash: 'llm-cohere',
    label: 'Cohere Stream',
    url: 'https://api.cohere.com/v2/chat',
    headers: [['Authorization', 'Bearer {{COHERE_API_KEY}}'], json],
    body: { model: '{{COHERE_MODEL}}', stream: true, messages },
  },
  {
    slash: 'llm-ollama',
    label: 'Ollama Stream',
    url: 'http://localhost:11434/api/chat',
    headers: [json],
    body: { model: 'llama3.2', stream: true, messages },
  },
]
