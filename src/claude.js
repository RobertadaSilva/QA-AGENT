import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync, execSync } from 'child_process';

const MAX_RETRIES = 3;
const TIMEOUT = 300000;
const isWindows = process.platform === 'win32';

function stripAnsi(str) {
  return str.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '').replace(/\x1B\].*?\x07/g, '');
}

// Remove eventual frase introdutória antes do primeiro bloco markdown
function cleanOutput(str) {
  const lines = str.split('\n');
  const start = lines.findIndex(l => l.startsWith('#') || l.startsWith('- ') || l.startsWith('1.'));
  return start >= 0 ? lines.slice(start).join('\n').trim() : str.trim();
}

function buildArgs() {
  const args = ['-p', '--output-format', 'text'];
  if (process.env.CLAUDE_MODEL) args.push('--model', process.env.CLAUDE_MODEL);
  return args;
}

function tryVersion(cmd) {
  execFileSync(cmd, ['--version'], { encoding: 'utf-8', timeout: 15000, stdio: 'pipe', shell: isWindows });
}

export function detectClaude() {
  const envPath = process.env.CLAUDE_PATH;
  if (envPath) {
    try {
      tryVersion(envPath);
      console.log('   ✅ claude encontrado (CLAUDE_PATH)');
      return { mode: 'direct', cmd: envPath };
    } catch {}
  }

  try {
    tryVersion('claude');
    console.log('   ✅ claude encontrado (PATH)');
    return { mode: 'direct', cmd: 'claude' };
  } catch {}

  if (isWindows) {
    const wslPaths = ['wsl.exe', 'C:\\Windows\\System32\\wsl.exe'];
    for (const wsl of wslPaths) {
      try {
        execSync(`"${wsl}" bash -lc "claude --version"`, { encoding: 'utf-8', timeout: 15000, stdio: 'pipe' });
        console.log('   ✅ claude encontrado (via WSL)');
        return { mode: 'wsl', cmd: wsl };
      } catch {}
    }
  }

  console.error('❌ claude não encontrado. Defina CLAUDE_PATH no .env ou instale o Claude Code no PATH.');
  process.exit(1);
}

export function callClaude(prompt, claude, options = {}) {
  const minLength = options.minLength ?? 50;
  const throwOnFail = options.throwOnFail ?? false;
  const args = buildArgs();

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      let raw;
      if (claude.mode === 'wsl') {
        const tmpFile = path.join(os.tmpdir(), '.claude-prompt-tmp.txt');
        fs.writeFileSync(tmpFile, prompt);
        const winPath = path.resolve(tmpFile).replace(/\\/g, '/');
        const wslPath = '/mnt/' + winPath[0].toLowerCase() + winPath.slice(2);
        try {
          raw = execSync(`"${claude.cmd}" bash -lc "claude ${args.join(' ')} < '${wslPath}'"`, {
            encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, timeout: TIMEOUT
          });
        } finally {
          try { fs.unlinkSync(tmpFile); } catch {}
        }
      } else {
        raw = execFileSync(claude.cmd, args, {
          input: prompt, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, timeout: TIMEOUT,
          env: process.env, shell: isWindows
        });
      }
      const output = cleanOutput(stripAnsi(raw));
      if (!output || output.length < minLength) throw new Error('Resposta vazia ou muito curta');
      return output;
    } catch (err) {
      console.error(`⚠️  Tentativa ${attempt}/${MAX_RETRIES} falhou: ${err.message}`);
      if (attempt === MAX_RETRIES) {
        if (throwOnFail) throw new Error('Falha após todas as tentativas');
        console.error('❌ Falha após todas as tentativas');
        process.exit(1);
      }
    }
  }
}
