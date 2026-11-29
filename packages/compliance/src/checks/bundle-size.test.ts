// Adapted from freeappstore-online/platform at 57a9fef25b5ef47087b03ce770ba457dabfbabe1.
// Copyright (c) 2026 FreeAppStore. MIT; see lib/bundle-limits.LICENSE.
// PAS #523: aggregate initial budget and validated asset paths/manifest shapes.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { INITIAL_LOAD_MAX_GZIP_BYTES, LAZY_ASSET_MAX_BYTES } from '../lib/bundle-limits.js';
import { fsFileSource, mapFileSource } from '../lib/file-source.js';
import { checkBundleSize } from './bundle-size.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pas-compliance-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function writeAsset(name: string, content: string | Buffer): Promise<void> {
  const p = join(dir, 'web', 'dist', 'assets');
  await mkdir(dirname(join(p, name)), { recursive: true });
  // Build output is JavaScript, not arbitrary binary bytes; keep entropy fixtures valid ESM.
  const emitted = /\.(?:m|c)?js$/i.test(name) && Buffer.isBuffer(content)
    ? `export default ${JSON.stringify(content.toString('base64'))};` : content;
  await writeFile(join(p, name), emitted);
}

async function writeIndex(entry: string, preloads: string[] = []): Promise<void> {
  const links = preloads.map((p) => `<link rel="modulepreload" href="/assets/${p}">`).join('\n');
  const html = `<!doctype html><html><head>${links}<script type="module" src="/assets/${entry}"></script></head></html>`;
  await mkdir(join(dir, 'web', 'dist'), { recursive: true });
  await writeFile(join(dir, 'web', 'dist', 'index.html'), html);
}

async function writeViteManifest(manifest: unknown): Promise<void> {
  const p = join(dir, 'web', 'dist', '.vite');
  await mkdir(p, { recursive: true });
  await writeFile(join(p, 'manifest.json'), JSON.stringify(manifest));
}

function incompressible(bytes: number): Buffer {
  const buf = Buffer.alloc(bytes);
  let state = 0x12345678;
  for (let i = 0; i < buf.length; i++) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    buf[i] = state & 255;
  }
  return buf;
}

describe('checkBundleSize', () => {
  it('warns when web/dist not built', async () => {
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('warn');
    expect(r.detail).toMatch(/pnpm build/);
  });

  it('warns when no JS files in assets', async () => {
    const p = join(dir, 'web', 'dist', 'assets');
    await mkdir(p, { recursive: true });
    await writeFile(join(p, 'styles.css'), 'body{color:red}');
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('warn');
    expect(r.detail).toMatch(/no JS/);
  });

  it('passes when total initial JS is under 300KB gzipped', async () => {
    // ~100KB of repetitive content gzips to a few KB
    await writeAsset('index-abc.js', 'a'.repeat(100_000));
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('pass');
    expect(r.detail).toMatch(/index-abc\.js/);
    expect(r.detail).toMatch(/limit 300 KB/);
  });

  it('without an entry HTML, measures all JS files (conservative fallback)', async () => {
    await writeAsset('small.js', 'tiny');
    await writeAsset('big.js', 'a'.repeat(200_000));
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.detail).toMatch(/big\.js/);
  });

  it('fails when total initial JS exceeds 300KB gzipped', async () => {
    // Random bytes don't compress, so 400KB of randomness ~= 400KB gzipped.
    await writeAsset('huge.js', incompressible(400 * 1024));
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('fail');
    expect(r.suggestions?.length ?? 0).toBeGreaterThan(0);
  });

  it('passes a small entry even when a large dynamic JS chunk sits next to it', async () => {
    await writeAsset('index-abc.js', 'a'.repeat(1000));
    await writeAsset('ocr-chunk.js', incompressible(400 * 1024));
    await writeIndex('index-abc.js');
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('pass');
    expect(r.detail).toMatch(/index-abc\.js\): .*limit 300 KB/);
    expect(r.detail).toMatch(/lazy ocr-chunk\.js/);
  });

  it('passes a small entry with a large lazy wasm chunk', async () => {
    await writeAsset('index-abc.js', 'export default 1;\n');
    await writeAsset('tesseract-core.wasm', incompressible(400 * 1024));
    await writeIndex('index-abc.js');
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('pass');
    expect(r.detail).toMatch(/index-abc\.js/);
    expect(r.detail).toMatch(/lazy tesseract-core\.wasm/);
    expect(r.detail).toMatch(/limit 25 MB/);
  });

  it('fails when the entry chunk itself exceeds 300KB gzipped', async () => {
    await writeAsset('index-big.js', incompressible(400 * 1024));
    await writeAsset('ocr.wasm', incompressible(50_000));
    await writeIndex('index-big.js');
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('fail');
    expect(r.detail).toMatch(/index-big\.js/);
    expect(r.detail).toMatch(/limit 300 KB/);
  });

  it('counts a statically imported vendor chunk as initial load', async () => {
    await writeAsset('index-abc.js', 'import{n as e}from"./vendor-xyz.js";\n');
    await writeAsset('vendor-xyz.js', incompressible(400 * 1024));
    await writeIndex('index-abc.js');
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('fail');
    expect(r.detail).toMatch(/vendor-xyz\.js/);
  });

  it('does not count a dynamic import() chunk as initial load', async () => {
    await writeAsset(
      'index-abc.js',
      'export async function ocr(){return import("./ocr-chunk.js")}',
    );
    await writeAsset('ocr-chunk.js', incompressible(400 * 1024));
    await writeIndex('index-abc.js');
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('pass');
    expect(r.detail).toMatch(/index-abc\.js/);
    expect(r.detail).toMatch(/lazy ocr-chunk\.js/);
  });

  it('treats modulepreload hrefs as initial load', async () => {
    await writeAsset('index-abc.js', 'console.log(1)');
    await writeAsset('vendor-xyz.js', incompressible(400 * 1024));
    await writeIndex('index-abc.js', ['vendor-xyz.js']);
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('fail');
    expect(r.detail).toMatch(/vendor-xyz\.js/);
  });

  it('uses the Vite manifest: static imports count, dynamicImports do not', async () => {
    await writeAsset('index-abc.js', 'a'.repeat(1000));
    await writeAsset('vendor-xyz.js', 'a'.repeat(1000));
    await writeAsset('ocr-chunk.js', incompressible(400 * 1024));
    await writeViteManifest({
      'index.html': {
        file: 'index.html',
        src: 'index.html',
        isEntry: true,
        imports: ['src/main.tsx'],
        dynamicImports: ['src/ocr.ts'],
      },
      'src/main.tsx': {
        file: 'assets/index-abc.js',
        imports: ['_vendor'],
      },
      _vendor: { file: 'assets/vendor-xyz.js' },
      'src/ocr.ts': {
        file: 'assets/ocr-chunk.js',
        isDynamicEntry: true,
      },
    });
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('pass');
    expect(r.detail).toMatch(/lazy ocr-chunk\.js/);
  });

  it('counts the Vite HTML entry when its manifest file is the JS bundle', async () => {
    // Vite 5+ writes the entry chunk on the HTML key itself (`file` is the
    // hashed JS), and lists dynamic chunks only under dynamicImports.
    await writeAsset('index-abc.js', 'a'.repeat(1000));
    await writeAsset('ocr-chunk.js', incompressible(400 * 1024));
    await writeViteManifest({
      'index.html': {
        file: 'assets/index-abc.js',
        name: 'index',
        src: 'index.html',
        isEntry: true,
        dynamicImports: ['src/ocr.ts'],
      },
      'src/ocr.ts': {
        file: 'assets/ocr-chunk.js',
        src: 'src/ocr.ts',
        isDynamicEntry: true,
      },
    });
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('pass');
    expect(r.detail).toMatch(/index-abc\.js/);
    expect(r.detail).toMatch(/lazy ocr-chunk\.js/);
  });

  it('does not treat a Vite worker isEntry as initial load', async () => {
    await writeAsset('index-abc.js', 'a'.repeat(1000));
    await writeAsset('pdf.worker.js', incompressible(400 * 1024));
    await writeViteManifest({
      'index.html': {
        file: 'index.html',
        src: 'index.html',
        isEntry: true,
        imports: ['src/main.tsx'],
      },
      'src/main.tsx': { file: 'assets/index-abc.js' },
      'src/pdf.worker.ts': {
        file: 'assets/pdf.worker.js',
        src: 'src/pdf.worker.ts',
        isEntry: true,
      },
    });
    const r = await checkBundleSize(fsFileSource(dir));
    expect(r.status).toBe('pass');
    expect(r.detail).toMatch(/lazy pdf\.worker\.js/);
  });

  it('fails a lazy asset over the per-asset cap', async () => {
    await writeAsset('index-abc.js', 'export default 1;\n');
    await writeAsset('huge.wasm', incompressible(8 * 1024));
    await writeIndex('index-abc.js');
    const r = await checkBundleSize(fsFileSource(dir), { lazyMaxBytes: 1024 });
    expect(r.status).toBe('fail');
    expect(r.detail).toMatch(/huge\.wasm/);
    expect(r.detail).toMatch(/per lazy asset/);
    expect(r.suggestions?.some((s) => /lazy asset/i.test(s) || /compress/i.test(s))).toBe(true);
  });

  it('ignores source maps when applying the lazy cap', async () => {
    await writeAsset('index-abc.js', 'export default 1;\n');
    await writeAsset('index-abc.js.map', incompressible(8 * 1024));
    await writeIndex('index-abc.js');
    const r = await checkBundleSize(fsFileSource(dir), { lazyMaxBytes: 1024 });
    expect(r.status).toBe('pass');
    expect(r.detail).not.toMatch(/\.map/);
  });

  it('documents the production caps', () => {
    expect(INITIAL_LOAD_MAX_GZIP_BYTES).toBe(300 * 1024);
    expect(LAZY_ASSET_MAX_BYTES).toBe(25 * 1024 * 1024);
  });
});


describe('aggregate graph and invalid builds (#523)', () => {
  it('fails the aggregate budget when each individual chunk fits', async () => {
    await writeAsset('main.js', 'import "./a.js";import "./b.js";');
    await writeAsset('a.js', incompressible(800));
    await writeAsset('b.js', incompressible(800));
    await writeIndex('main.js');
    const result = await checkBundleSize(fsFileSource(dir), { initialMaxGzipBytes: 1200 });
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('initial JS total (3 files:');
  });

  it('counts shared imports, cycles, and preloads exactly once at the boundary', async () => {
    const files = { 'main.js': 'import "./a.js";import "./shared.js";', 'a.js': 'import "./shared.js";', 'shared.js': 'import "./main.js";export const x=1;' };
    for (const [name, content] of Object.entries(files)) await writeAsset(name, content);
    await writeIndex('main.js', ['shared.js']);
    const total = Object.values(files).reduce((sum, content) => sum + gzipSync(content).byteLength, 0);
    expect((await checkBundleSize(fsFileSource(dir), { initialMaxGzipBytes: total })).status).toBe('pass');
    expect((await checkBundleSize(fsFileSource(dir), { initialMaxGzipBytes: total - 1 })).status).toBe('fail');
  });

  it('supports nested assets and relative imports within assets', async () => {
    await writeAsset('pages/main.js', 'import "../vendor.js";');
    await writeAsset('vendor.js', 'export const n=1;');
    await writeIndex('pages/main.js');
    const result = await checkBundleSize(fsFileSource(dir));
    expect(result.status).toBe('pass');
    expect(result.detail).toContain('2 files:');
  });

  it('ignores imports in comments and strings', async () => {
    await writeAsset('main.js', '/* import "./missing.js"; */\nconst s=`;import "./missing.js";`;');
    await writeIndex('main.js');
    expect((await checkBundleSize(fsFileSource(dir))).status).toBe('pass');
  });

  it.each([null, [], { 'index.html': null }, { 'index.html': { file: 42 } },
    { 'index.html': { src: {} } }, { 'index.html': { imports: 'bad' } },
    { 'index.html': { imports: [42] } }, { 'index.html': { dynamicImports: [42] } },
    { 'index.html': { isDynamicEntry: 'true' } },
    { 'index.html': { isEntry: true, file: 'assets/main.js', imports: ['missing'] } },
  ])('fails a malformed manifest without throwing: %j', async (manifest) => {
    await writeAsset('main.js', 'export const n=1;');
    await writeViteManifest(manifest);
    const result = await checkBundleSize(fsFileSource(dir));
    expect(result.status).toBe('fail');
    expect(result.detail).toMatch(/manifest/i);
  });

  it('rejects invalid JSON instead of silently falling back', async () => {
    await writeAsset('main.js', 'export const n=1;');
    await writeViteManifest({});
    await writeFile(join(dir, 'web/dist/.vite/manifest.json'), '{');
    expect((await checkBundleSize(fsFileSource(dir))).detail).toContain('Invalid Vite manifest JSON');
  });

  it.each(['assets/../../private.js', 'assets/%2e%2e/private.js', 'assets/..\\private.js', '/private.js'])('rejects unsafe manifest file before any unsafe read: %s', async (file) => {
    const reads: string[] = [];
    const source = mapFileSource(new Map([
      ['web/dist/assets/main.js', 'export const n=1;'],
      ['web/dist/.vite/manifest.json', JSON.stringify({ 'index.html': { isEntry: true, file } })],
    ]));
    const originalRead = source.read;
    source.read = async (path) => { reads.push(path); return originalRead(path); };
    expect((await checkBundleSize(source)).status).toBe('fail');
    expect(reads).toEqual(['web/dist/.vite/manifest.json']);
  });

  it.each(['../private.js', './missing.js'])('fails an escaping or absent static import: %s', async (spec) => {
    await writeAsset('main.js', `import "${spec}";`);
    await writeIndex('main.js');
    expect((await checkBundleSize(fsFileSource(dir))).status).toBe('fail');
  });

  it('includes HTML preloads omitted by a stale manifest', async () => {
    await writeAsset('main.js', 'export const n=1;');
    await writeAsset('vendor.js', incompressible(2000));
    await writeIndex('main.js', ['vendor.js']);
    await writeViteManifest({ 'index.html': { isEntry: true, file: 'assets/main.js' } });
    expect((await checkBundleSize(fsFileSource(dir), { initialMaxGzipBytes: 1000 })).status).toBe('fail');
  });

  it.each(['model.onnx', 'model.bin', 'model.tflite', 'model.gguf', 'model.safetensors', 'model.ort', 'model.pt', 'model.pth', 'worker.js', 'engine.wasm'])('applies the separate cap to %s', async (name) => {
    await writeAsset('main.js', 'export const n=1;');
    await writeAsset(name, incompressible(2048));
    await writeIndex('main.js');
    const result = await checkBundleSize(fsFileSource(dir), { lazyMaxBytes: 1024 });
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('per lazy asset');
  });
});

describe('static import syntax budget regressions (#532)', () => {
  it.each([
    'import "/assets/vendor.js";',
    'import {\n n\n} from "./vendor.js";',
    'export {\n n\n} from "./vendor.js";',
    'function f(){}export * from "./vendor.js";',
    String.raw`import "./\u0076endor.js";`,
  ])('counts eager imports for %s', async (entry) => {
    await writeAsset('main.js', entry);
    await writeAsset('vendor.js', 'export const n=' + JSON.stringify(incompressible(2000).toString('base64')) + ';');
    await writeIndex('main.js');
    const result = await checkBundleSize(fsFileSource(dir), { initialMaxGzipBytes: 1000 });
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('initial JS total (2 files:');
  });
});


describe('unmeasurable initial dependencies (#532)', () => {
  it.each(['https://cdn.example/vendor.js', '//cdn.example/vendor.js', 'react', './extensionless'])('does not pass an unmeasurable static import %s', async (specifier) => {
    await writeAsset('main.js', `import ${JSON.stringify(specifier)};`);
    await writeIndex('main.js');
    expect((await checkBundleSize(fsFileSource(dir))).status).toBe('fail');
  });
  it.each(['https://cdn.example/large.js', 'https://cdn.example/large', '/assets/extensionless'])('does not pass unmeasurable script %s alongside a local entry', async (ref) => {
    await writeAsset('main.js', 'export default 1;');
    await writeIndex('main.js');
    await writeFile(join(dir, 'web/dist/index.html'), `<script src="/assets/main.js"></script><script src="${ref}"></script>`);
    expect((await checkBundleSize(fsFileSource(dir))).status).toBe('fail');
  });
  it('measures past the platform analytics loader and the PWA register script (#704)', async () => {
    await writeAsset('main.js', 'export default 1;');
    await writeFile(join(dir, 'web/dist/index.html'), '<script src="https://api.proappstore.online/v1/analytics.js?app=demo" defer></script><script type="module" src="/assets/main.js"></script><script id="vite-plugin-pwa:register-sw" src="/registerSW.js"></script>');
    const result = await checkBundleSize(fsFileSource(dir));
    expect(result.status).toBe('pass');
    expect(result.detail).toContain('1 files:');
  });
  it.each(['https://api.proappstore.online/v1/other.js', 'https://evil.test/v1/analytics.js', '/assets/../registerSW.js', '/sub/registerSW.js'])('still refuses a look-alike %s (#704)', async (ref) => {
    await writeAsset('main.js', 'export default 1;');
    await writeFile(join(dir, 'web/dist/index.html'), `<script type="module" src="/assets/main.js"></script><script src="${ref}"></script>`);
    expect((await checkBundleSize(fsFileSource(dir))).status).toBe('fail');
  });
  it('does not confuse regular expressions, templates, dynamic imports, or worker URLs with static imports', async () => {
    await writeAsset('main.js', `const pattern=/import["']missing.js/;const text=\`import "./missing.js";\`;import.meta.url;import("./dynamic.js");new Worker(new URL("./worker.js",import.meta.url));`);
    await writeIndex('main.js');
    const result = await checkBundleSize(fsFileSource(dir));
    expect(result.status).toBe('pass');
    expect(result.detail).toContain('1 files:');
  });
});
