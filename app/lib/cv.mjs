/**
 * Read the candidate CV that is configured in Settings -> "CV PDF Full Path".
 *
 * The app ships with no dependencies, so PDF support is best-effort:
 *   1. `pdftotext` if it is on PATH
 *   2. Python + PyMuPDF (`pymupdf`)
 *   3. Python + pypdf
 *
 * Extracted text is cached under app/data/ keyed by path + mtime, so repeated
 * refinements do not re-extract the PDF.
 */
import { existsSync, statSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, '..', 'data');
const MAX_CV_CHARS = 12000;

const PYTHON_PDF_SCRIPT = `
import sys
path = sys.argv[1]
text = ""
try:
    import pymupdf
    doc = pymupdf.open(path)
    text = "\\n".join(page.get_text() for page in doc)
    doc.close()
except Exception:
    try:
        from pypdf import PdfReader
        reader = PdfReader(path)
        text = "\\n".join((page.extract_text() or "") for page in reader.pages)
    except Exception as exc:
        sys.stderr.write(str(exc))
        sys.exit(1)
sys.stdout.write(text)
`;

function normalize(raw) {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractPdf(path) {
  const errors = [];

  try {
    const out = execFileSync('pdftotext', ['-layout', path, '-'], {
      encoding: 'utf8',
      maxBuffer: 24 * 1024 * 1024,
      timeout: 30000,
      windowsHide: true,
    });
    if (String(out).trim()) return out;
  } catch (err) {
    errors.push(`pdftotext: ${err.message || err}`);
  }

  const pythons = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  for (const python of pythons) {
    try {
      const out = execFileSync(python, ['-c', PYTHON_PDF_SCRIPT, path], {
        encoding: 'utf8',
        maxBuffer: 24 * 1024 * 1024,
        timeout: 45000,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
      if (String(out).trim()) return out;
    } catch (err) {
      errors.push(`${python}: ${err.message || err}`);
    }
  }

  throw new Error(
    'Could not extract text from the CV PDF. Install pdftotext or Python with pymupdf/pypdf, ' +
    'or provide a text (.txt/.md) CV. Details: ' + errors.join(' | ')
  );
}

function cachePath(path, stat) {
  const hash = createHash('sha1')
    .update(`${path}|${stat.size}|${Math.trunc(stat.mtimeMs)}`)
    .digest('hex')
    .slice(0, 16);
  return join(DATA, 'cv-cache', `${hash}.txt`);
}

/**
 * @param {string} cvPath Absolute path from Settings.
 * @returns {{ text: string, error: string|null, cached: boolean }}
 */
export function readCvText(cvPath) {
  if (!cvPath || !String(cvPath).trim()) {
    return { text: '', error: 'CV path is not set. Add it in Settings -> "CV PDF Full Path".', cached: false };
  }

  const path = String(cvPath).trim();
  if (!existsSync(path)) {
    return { text: '', error: `CV file not found: ${path}`, cached: false };
  }

  let stat;
  try {
    stat = statSync(path);
  } catch (err) {
    return { text: '', error: `Cannot read CV file: ${err.message || err}`, cached: false };
  }

  const cache = cachePath(path, stat);
  if (existsSync(cache)) {
    try {
      const cached = readFileSync(cache, 'utf8');
      if (cached.trim()) return { text: cached.slice(0, MAX_CV_CHARS), error: null, cached: true };
    } catch {
      /* fall through and re-extract */
    }
  }

  const ext = extname(path).toLowerCase();
  let raw = '';
  try {
    if (ext === '.txt' || ext === '.md' || ext === '.markdown') {
      raw = readFileSync(path, 'utf8');
    } else if (ext === '.pdf') {
      raw = extractPdf(path);
    } else if (ext === '.docx') {
      return {
        text: '',
        error: 'DOCX CVs are not supported yet. Save the CV as PDF or plain text (.txt).',
        cached: false,
      };
    } else {
      return {
        text: '',
        error: `Unsupported CV format "${ext || '(none)'}". Use PDF, TXT, or MD.`,
        cached: false,
      };
    }
  } catch (err) {
    return { text: '', error: String(err.message || err), cached: false };
  }

  const text = normalize(raw).slice(0, MAX_CV_CHARS);
  if (!text) {
    return {
      text: '',
      error: 'No text could be extracted from the CV. If it is a scanned PDF, use a text-based PDF or OCR it first.',
      cached: false,
    };
  }

  try {
    mkdirSync(dirname(cache), { recursive: true });
    writeFileSync(cache, text, 'utf8');
  } catch {
    /* cache is optional */
  }

  return { text, error: null, cached: false };
}
