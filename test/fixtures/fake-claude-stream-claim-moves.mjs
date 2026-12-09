#!/usr/bin/env node
// A session that claims what CLAIMS lists, in order: [{ say, recordId, status, dataModelId }] (CREW-4646).
process.stdin.resume();
process.stdin.on('end', () => {
  const usage = { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const lines = [{ type: 'system', subtype: 'init', session_id: 'sess-moves' }];
  for (const c of JSON.parse(process.env.CLAIMS)) {
    lines.push({ type: 'assistant', message: { role: 'assistant', content: [
      { type: 'text', text: c.say },
      { type: 'tool_use', name: 'mcp__tablation__records_controller_update', input: { dataModelId: c.dataModelId ?? 'issues', recordId: c.recordId, body: { status: c.status ?? 'in_progress' } } },
    ], usage } });
  }
  lines.push({ type: 'result', subtype: 'success', session_id: 'sess-moves', num_turns: lines.length, total_cost_usd: 0.01 });
  for (const l of lines) process.stdout.write(`${JSON.stringify(l)}\n`);
});
