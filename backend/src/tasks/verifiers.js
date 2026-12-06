// Objective verifiers — "the model says it's correct" is never enough.
// Each verifier returns { type, passed, detail }.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sha256 } from "../util.js";

const custom = new Map();

/** Register a programmatic verifier (e.g. engineering validation of a DXF, unit checks, …). */
export function registerVerifier(name, fn) {
  custom.set(name, fn);
}

function extractNumber(output, pattern) {
  if (pattern) {
    const m = output.match(new RegExp(pattern, "i"));
    return m ? parseFloat(m[1].replace(/,/g, "")) : NaN;
  }
  const answer = output.match(/answer\s*[:=]\s*\**\s*(-?[\d,]*\.?\d+(?:e[+-]?\d+)?)/i);
  if (answer) return parseFloat(answer[1].replace(/,/g, ""));
  const all = output.match(/-?\d[\d,]*\.?\d*(?:e[+-]?\d+)?/gi);
  return all ? parseFloat(all.at(-1).replace(/,/g, "")) : NaN;
}

function insideDir(base, rel) {
  const full = path.resolve(base, rel);
  return full.startsWith(path.resolve(base) + path.sep) || full === path.resolve(base) ? full : null;
}

export async function runVerifier(v, { output, task, allowCommands = [] }) {
  const type = v.type;
  try {
    switch (type) {
      case "contains": {
        const ok = v.caseSensitive ? output.includes(v.text) : output.toLowerCase().includes(String(v.text).toLowerCase());
        return { type, passed: ok, detail: ok ? `contains "${v.text}"` : `missing required text "${v.text}"` };
      }
      case "not_contains": {
        const ok = !output.toLowerCase().includes(String(v.text).toLowerCase());
        return { type, passed: ok, detail: ok ? `does not contain "${v.text}"` : `contains forbidden text "${v.text}"` };
      }
      case "regex": {
        const ok = new RegExp(v.pattern, v.flags ?? "").test(output);
        return { type, passed: ok, detail: ok ? `matches /${v.pattern}/` : `does not match /${v.pattern}/` };
      }
      case "numeric_answer": {
        const got = extractNumber(output, v.pattern);
        const tol = v.tolerance ?? 1e-6;
        const ok = Number.isFinite(got) && Math.abs(got - v.expected) <= tol * Math.max(1, Math.abs(v.expected));
        return { type, passed: ok, detail: ok ? `answer ${got} = expected ${v.expected}` : `answer ${Number.isFinite(got) ? got : "not found"} ≠ expected ${v.expected} (tolerance ${tol})` };
      }
      case "json": {
        const m = output.match(/```(?:json)?\s*([\s\S]*?)```/) ?? [null, output];
        const obj = JSON.parse(m[1]);
        const missing = (v.requiredKeys ?? []).filter((k) => !(k in obj));
        return { type, passed: missing.length === 0, detail: missing.length ? `JSON missing keys: ${missing.join(", ")}` : "valid JSON with required keys" };
      }
      case "file_exists": {
        const full = insideDir(task.workspaceDir, v.path);
        const ok = Boolean(full && fs.existsSync(full));
        return { type, passed: ok, detail: ok ? `${v.path} exists` : `${v.path} not found in task workspace` };
      }
      case "file_sha256": {
        const full = insideDir(task.workspaceDir, v.path);
        const ok = Boolean(full && fs.existsSync(full) && sha256(fs.readFileSync(full, "utf8")) === v.sha256);
        return { type, passed: ok, detail: ok ? `${v.path} hash matches` : `${v.path} hash mismatch or missing` };
      }
      case "command": {
        // Runs a test command WITHOUT a shell; the executable must be allow-listed in config.
        if (!allowCommands.includes(v.command)) return { type, passed: false, detail: `command '${v.command}' is not allow-listed` };
        const cwd = v.cwd ? insideDir(task.workspaceDir, v.cwd) ?? task.repoPath : task.repoPath ?? task.workspaceDir;
        const res = await new Promise((resolve) => {
          execFile(v.command, v.args ?? [], { cwd, timeout: v.timeoutMs ?? 120_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) =>
            resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }),
          );
        });
        const ok = res.code === (v.expectExitCode ?? 0);
        return { type, passed: ok, detail: `${v.command} ${(v.args ?? []).join(" ")} → exit ${res.code}${ok ? "" : `\n${(res.stderr || res.stdout).slice(-1500)}`}` };
      }
      case "custom": {
        const fn = custom.get(v.name);
        if (!fn) return { type, passed: false, detail: `custom verifier '${v.name}' is not registered` };
        const r = await fn({ output, task, params: v.params ?? {} });
        return { type: `custom:${v.name}`, passed: Boolean(r.passed), detail: r.detail ?? "" };
      }
      default:
        return { type, passed: false, detail: `unknown verifier type '${type}'` };
    }
  } catch (err) {
    return { type, passed: false, detail: `verifier error: ${err.message}` };
  }
}

export async function runVerifiers(verifiers, ctx) {
  const results = [];
  for (const v of verifiers ?? []) results.push(await runVerifier(v, ctx));
  return results;
}
