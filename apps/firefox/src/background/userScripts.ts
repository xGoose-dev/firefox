/** Every dynamically supplied program passes through Firefox's userScripts API. */
export async function executeUserScript(sender: chrome.runtime.MessageSender, code: string): Promise<any> {
  const tabId = sender.tab?.id, documentId = sender.documentId;
  if (typeof tabId !== "number" || !documentId) throw new Error("A live page document is required");
  if (!chrome.userScripts?.execute) throw new Error("Open xgoose Settings and enable the optional User Scripts permission.");
  const results = await chrome.userScripts.execute({ target: { tabId, documentIds: [documentId] }, world: "MAIN", js: [{ code }] });
  const result = results.find(r => r.documentId === documentId);
  if (!result) throw new Error("The page changed; start a new run in the current document.");
  if (result.error) throw new Error(result.error);
  return result.result;
}
export async function executePage(sender: chrome.runtime.MessageSender, payload: { code: string; args?: unknown[]; timeoutMs?: number; execId: string }) {
  const timeout = Math.min(Math.max(payload.timeoutMs ?? 30000, 100), 600000);
  const code = `(async () => {
    const jobs = globalThis.__xgooseExecutions ??= new Map();
    const root = globalThis.xgoose ??= { skills: {} }, results = root.results ??= {};
    const id = ${JSON.stringify(payload.execId)}, ac = new AbortController();
    jobs.set(id, ac);
    let timer, timedOut = false;
    try {
      const work = (async (args, signal, xgoose, __execId) => {\n${payload.code}\n})(${JSON.stringify(payload.args ?? [])}, ac.signal, globalThis.xgoose, id);
      const stopped = new Promise((_, reject) => {
        ac.signal.addEventListener('abort', () => reject(ac.signal.reason), { once: true });
        timer = setTimeout(() => { timedOut = true; ac.abort(); }, ${timeout});
      });
      const result = await Promise.race([work, stopped]);
      results[id] = result;
      for (const key of Object.keys(results).slice(0, -20)) delete results[key];
      return { ok: true, result, resultId: id };
    } catch (error) {
      if (ac.signal.aborted) {
        const cause = timedOut ? 'js_exec timed out after ${timeout}ms' : 'js_exec was cancelled';
        return { ok: false, code: timedOut ? 'timeout' : 'cancelled', error: cause + '. Side effects may remain.' };
      }
      return { ok: false, error: String(error?.message ?? error) };
    }
    finally { clearTimeout(timer); jobs.delete(id); }
  })()`;
  const result = await executeUserScript(sender, code);
  if(!result || typeof result.ok!=="boolean") throw new Error("Page execution returned no result. The code may have a syntax error or the page may have changed. Inspect the page before retrying actions; their execution was not confirmed.");
  return result;
}
