'use strict';
// The Anthropic Messages API with plain fetch (no SDK). The key comes from
// ANTHROPIC_API_KEY in .env and is never logged or shown.
const API_URL = 'https://api.anthropic.com/v1/messages';
const DEFAULT_MODEL = 'claude-sonnet-5-5';

class ClaudeError extends Error {
  constructor(message, { status, code } = {}) { super(message); this.status = status; this.code = code; }
}

// The key is read on every call (getApiKey), so a key entered in the Dashboard
// (Settings → Connections → module.env) works without a restart.
function createClaude({ apiKey, getApiKey = () => apiKey, fetch = globalThis.fetch, timeoutMs = 60000 }) {
  // Claude 5.5 models refuse forced tool choice (`any`/`tool`) with a 400, and thinking is on by
  // default: send `auto` only, no sampling settings, and leave room for thinking (#15).
  async function message({ model, system, messages, tools, maxTokens = 16000, effort }) {
    apiKey = getApiKey();
    if (!apiKey) throw new ClaudeError('The Anthropic key is not set. Ryan: enter it in Dashboard → Settings → Connections (on a laptop: ANTHROPIC_API_KEY in .env).', { code: 'config' });
    let res;
    try {
      res = await fetch(API_URL, {
        method: 'POST',
        redirect: 'error',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: model || DEFAULT_MODEL, max_tokens: maxTokens, system, messages, tools, tool_choice: { type: 'auto' }, ...(effort ? { output_config: { effort } } : {}) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const why = e && e.name === 'TimeoutError' ? 'took too long' : 'could not be reached';
      throw new ClaudeError(`Claude ${why}. Try again.`, { code: 'unreachable' });
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    if (!res.ok) {
      const kind = data?.error?.type || '';
      // Anthropic's own message never holds patient data; shown capped so the page can say why.
      const said = String(data?.error?.message || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      let msg = `Claude answered with an error (${res.status}${kind ? ` ${kind}` : ''})${said ? `: ${said}` : '.'}`;
      if (/credit balance/i.test(said)) msg = 'The Anthropic account is out of credit. Ryan: add credit at console.anthropic.com → Billing, then try again.';
      else if (/spend(ing)? limit|usage limit/i.test(said)) msg = 'The Anthropic account reached its spend limit. Ryan: raise it at console.anthropic.com → Limits, then try again.';
      else if (res.status === 401) msg = 'The Anthropic key was refused. Ryan: check it in Dashboard → Settings → Connections.';
      else if (res.status === 404 && /model/i.test(data?.error?.message || '')) msg = 'That Claude model name was not found. Check Settings → Claude model.';
      else if (res.status === 429 || res.status === 529) msg = 'Claude is busy right now. Wait a moment and try again.';
      throw new ClaudeError(msg, { status: res.status, code: kind || 'api' });
    }
    if (!data || !Array.isArray(data.content)) throw new ClaudeError('Claude sent an answer this page could not read.', { code: 'bad_answer' });
    return data;
  }
  return { message };
}

module.exports = { createClaude, ClaudeError, DEFAULT_MODEL, API_URL };
