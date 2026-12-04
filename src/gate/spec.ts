import { Lexer, type Token } from 'marked';
import type { Transaction } from '../record/transaction.ts';
import { words } from '../record/traps.ts';
import { checkFacts, FactRefusal } from '../record/facts.ts';

export class SpecRefusal extends Error {
  override name = 'SpecRefusal';
}

export function claims(text: string): string[] {
  const found: string[] = [];
  function add(value: string): void {
    const claim = value.trim();
    if (claim !== '' && !found.includes(claim)) found.push(claim);
  }
  function walk(tokens: Token[]): void {
    for (const token of tokens) {
      if (token.type === 'codespan') add(token.text);
      if (token.type === 'code') for (const line of token.text.split('\n')) add(line);
      if ('tokens' in token && token.tokens) walk(token.tokens);
      if ('items' in token && token.items) walk(token.items);
      if (token.type === 'table') {
        for (const cell of token.header) walk(cell.tokens);
        for (const row of token.rows) for (const cell of row) walk(cell.tokens);
      }
    }
  }
  walk(Lexer.lex(text));
  return found;
}

export type Spec = { text: string; cases: Array<{ number: number; text: string }> };
export type SpecVerdict = { passes: boolean; refusals: Array<{ kind: 'trap' | 'claim'; subject: string; message: string }> };

function contains(haystack: string[], needle: string[]): boolean {
  if (needle.length === 0) return false;
  for (let start = 0; start <= haystack.length - needle.length; start++) {
    if (needle.every((word, index) => haystack[start + index] === word)) return true;
  }
  return false;
}

export async function checkSpec(tx: Transaction, jobId: string, spec: Spec): Promise<SpecVerdict> {
  const job = await tx.query<{ id: string }>('SELECT id FROM engine.jobs WHERE id = $1', [jobId]);
  if (job.rows.length === 0) throw new SpecRefusal(`job ${jobId} does not exist`);
  const refusals: SpecVerdict['refusals'] = [];
  const texts = [spec.text, ...spec.cases.map(item => item.text)].map(words);
  const traps = await tx.query<{ id: string; trigger: string }>('SELECT id, trigger FROM engine.traps ORDER BY recorded_at, id', []);
  for (const trap of traps.rows) {
    const trigger = words(trap.trigger);
    if (!texts.some(text => contains(text, trigger))) continue;
    const answer = await tx.query<{ fact_id: string | null; reason: string | null }>('SELECT fact_id, reason FROM engine.trap_answers WHERE job_id = $1 AND trap_id = $2 ORDER BY seq DESC LIMIT 1', [jobId, trap.id]);
    if (answer.rows.length === 0) {
      refusals.push({ kind: 'trap', subject: trap.id, message: `trap ${trap.id} is raised and has no answer` });
    } else if (answer.rows[0]!.fact_id !== null) {
      const factId = answer.rows[0]!.fact_id;
      try { await checkFacts(tx, [factId]); }
      catch (error) {
        if (!(error instanceof FactRefusal)) throw error;
        refusals.push({ kind: 'trap', subject: trap.id, message: `trap ${trap.id}'s answer cites fact ${factId}: ${error.message}` });
      }
    }
  }
  for (const claim of claims(spec.text)) {
    const mapping = await tx.query<{ fact_id: string | null; case_number: number | null }>('SELECT fact_id, case_number FROM engine.claim_maps WHERE job_id = $1 AND claim = $2 ORDER BY seq DESC LIMIT 1', [jobId, claim]);
    if (mapping.rows.length === 0) {
      refusals.push({ kind: 'claim', subject: claim, message: `claim ${JSON.stringify(claim)} is not mapped` });
    } else if (mapping.rows[0]!.fact_id !== null) {
      const factId = mapping.rows[0]!.fact_id;
      try { await checkFacts(tx, [factId]); }
      catch (error) {
        if (!(error instanceof FactRefusal)) throw error;
        refusals.push({ kind: 'claim', subject: claim, message: `claim ${JSON.stringify(claim)} cites fact ${factId}: ${error.message}` });
      }
    } else if (!spec.cases.some(item => item.number === mapping.rows[0]!.case_number)) {
      const caseNumber = mapping.rows[0]!.case_number;
      refusals.push({ kind: 'claim', subject: claim, message: `claim ${JSON.stringify(claim)} names case ${caseNumber}, which the spec does not have` });
    }
  }
  return { passes: refusals.length === 0, refusals };
}
