// Tests for the suite_scaffold template tree + generalized scaffold core.
// Mirrors scripts/test-scaffold.mjs: run with `node --test scripts/`.

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { scaffold, SUITE_TEMPLATE_DIR } from '../dist/scaffold.js';
import { suiteMethodologyTool, suiteScaffoldTool } from '../dist/tools/suite.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

const KEY_FILES = [
  'playwright.config.ts',
  'e2e-suite.config.json',
  'README.md',
  path.join('tests', 'auth.setup.ts'),
  path.join('tests', 'fixture.ts'),
  path.join('tests', 'global-setup.ts'),
  path.join('tests', 'global-teardown.ts'),
  path.join('tests', 'example.spec.ts'),
  path.join('tests', 'e2e-slot.mjs'),
  path.join('tests', 'helpers', 'page-integrity.ts'),
  path.join('tests', 'helpers', 'error-capture.ts'),
  path.join('tests', 'helpers', 'session-state.ts'),
  path.join('tests', 'helpers', 'suite-config.ts'),
  path.join('.claude', 'skills', 'test-suite', 'SKILL.md'),
  path.join('.claude', 'skills', 'test-suite', 'references', 'methodology.md'),
  path.join('.claude', 'skills', 'test-suite', 'references', 'web-driver.md'),
  path.join('.claude', 'skills', 'test-suite', 'references', 'authoring-workflow.md'),
  path.join('.claude', 'skills', 'test-suite', 'references', 'audit-workflow.md'),
  // Codex reads project skills only from .agents/skills, so the skill is mirrored there.
  path.join('.agents', 'skills', 'test-suite', 'SKILL.md'),
  path.join('.agents', 'skills', 'test-suite', 'references', 'methodology.md'),
  path.join('.agents', 'skills', 'test-suite', 'references', 'web-driver.md'),
  path.join('.agents', 'skills', 'test-suite', 'references', 'authoring-workflow.md'),
  path.join('.agents', 'skills', 'test-suite', 'references', 'audit-workflow.md'),
];

function withTmp(fn) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-suite-'));
  try {
    fn(out);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

const suiteScaffold = (opts) => scaffold({ templateDir: SUITE_TEMPLATE_DIR, ...opts });

test('suite template writes the full pack with both placeholders substituted', () => {
  withTmp((out) => {
    const written = suiteScaffold({ session: 'acme', project: 'shopfront', out });
    for (const rel of KEY_FILES) {
      assert.ok(written.includes(rel), `not written: ${rel}`);
      assert.ok(fs.existsSync(path.join(out, rel)), `missing on disk: ${rel}`);
    }
    for (const rel of written) {
      const body = fs.readFileSync(path.join(out, rel), 'utf8');
      assert.ok(!body.includes('__SESSION_NAME__'), `session placeholder left in ${rel}`);
      assert.ok(!body.includes('__PROJECT_NAME__'), `project placeholder left in ${rel}`);
      assert.ok(!body.includes('__DRIVER__'), `driver placeholder left in ${rel}`);
    }
    // The substituted config JSON must stay parseable.
    const cfg = JSON.parse(fs.readFileSync(path.join(out, 'e2e-suite.config.json'), 'utf8'));
    assert.equal(cfg.project, 'shopfront');
    assert.equal(cfg.session, 'acme');
    assert.equal(cfg.driver, 'browser');
  });
});

test('names that would break a string literal or JSON are rejected', () => {
  withTmp((out) => {
    assert.throws(() => suiteScaffold({ session: 'a"b', out }), /invalid session name/);
    assert.throws(() => suiteScaffold({ project: 'x\\y', out }), /invalid project name/);
    assert.equal(fs.readdirSync(out).length, 0, 'rejected scaffold must write nothing');
  });
});

test('suite config path precedence stays in lockstep with src/secrets.ts', () => {
  withTmp((out) => {
    suiteScaffold({ out });
    const config = fs.readFileSync(path.join(out, 'playwright.config.ts'), 'utf8');
    const secrets = fs.readFileSync(path.join(REPO, 'src', 'secrets.ts'), 'utf8');
    for (const tok of ['E2E_PROOF_MCP_SESSIONS', 'E2E_PROOF_MCP_SESSIONS', 'XDG_CONFIG_HOME', 'APPDATA', 'STORAGE_STATE']) {
      assert.ok(config.includes(tok), `suite config missing ${tok}`);
    }
    for (const tok of ['E2E_PROOF_MCP_SESSIONS', 'E2E_PROOF_MCP_SESSIONS', 'XDG_CONFIG_HOME', 'APPDATA']) {
      assert.ok(secrets.includes(tok), `precedence drift on ${tok}`);
    }
    assert.ok(!/\/home\/|\/Users\//.test(config), 'suite config hard-codes a home path');
  });
});

test('refuses to overwrite an existing scaffold without force', () => {
  withTmp((out) => {
    suiteScaffold({ out });
    assert.throws(() => suiteScaffold({ out }), /refusing to overwrite/);
  });
});

test('the .agents/skills mirror is byte-identical to .claude/skills', () => {
  withTmp((out) => {
    const written = suiteScaffold({ session: 'acme', project: 'shopfront', out });
    const claude = written.filter((rel) => rel.startsWith(path.join('.claude', 'skills') + path.sep));
    assert.ok(claude.length > 0, 'no .claude/skills files written');
    for (const rel of claude) {
      const mirror = path.join('.agents', 'skills', rel.slice(path.join('.claude', 'skills').length + 1));
      assert.ok(written.includes(mirror), `no mirror written for ${rel}`);
      assert.equal(
        fs.readFileSync(path.join(out, mirror), 'utf8'),
        fs.readFileSync(path.join(out, rel), 'utf8'),
        `mirror differs: ${mirror}`,
      );
    }
  });
});

test('an existing .agents/skills copy alone blocks the scaffold without force', () => {
  withTmp((out) => {
    const lone = path.join(out, '.agents', 'skills', 'test-suite', 'SKILL.md');
    fs.mkdirSync(path.dirname(lone), { recursive: true });
    fs.writeFileSync(lone, 'hand-edited');
    assert.throws(() => suiteScaffold({ out }), /refusing to overwrite[\s\S]*\.agents/);
    assert.equal(fs.readFileSync(lone, 'utf8'), 'hand-edited');
  });
});

test('suite_methodology serves the shipped references (single source, placeholders neutralized)', async () => {
  for (const topic of ['overview', 'methodology', 'web', 'authoring', 'audit', 'all']) {
    const res = await suiteMethodologyTool.handler({ topic });
    assert.ok(!res.isError, `topic ${topic} errored`);
    const text = res.content[0].text;
    assert.ok(text.length > 500, `topic ${topic} suspiciously short`);
    assert.ok(!text.includes('__PROJECT_NAME__'), `placeholder leaked for ${topic}`);
  }
  const audit = await suiteMethodologyTool.handler({ topic: 'audit' });
  assert.ok(/TEST-DEFECT/.test(audit.content[0].text), 'audit topic missing adjudication');
});

// The neutral references are written for every driver, so no browser term may
// sit in them; the browser half lives in web-driver.md and must stay reachable.
const WEB_TERMS = /selector|DOM|storageState|session_login|[Pp]laywright|browser_|pageIntegrity|page-integrity|auth\.setup|\.\.\/fixture/;

test('suite_methodology keeps the neutral topics free of browser terms', async () => {
  for (const topic of ['methodology', 'audit']) {
    const text = (await suiteMethodologyTool.handler({ topic })).content[0].text;
    const hit = text.match(WEB_TERMS);
    assert.equal(hit, null, `${topic} topic carries the browser term ${hit?.[0]}`);
  }
  const web = (await suiteMethodologyTool.handler({ topic: 'web' })).content[0].text;
  for (const tok of ['storageState', 'session_login', 'page-integrity', 'browser_snapshot', 'selector']) {
    assert.ok(web.includes(tok), `web topic missing ${tok}`);
  }
  const all = (await suiteMethodologyTool.handler({ topic: 'all' })).content[0].text;
  assert.ok(all.includes(web), 'all topic does not carry the web-driver text');
  const unknown = await suiteMethodologyTool.handler({ topic: 'nope' });
  assert.ok(unknown.isError && /\|web\|/.test(unknown.content[0].text), 'unknown-topic error must list web');
});

/* ---- driver: browser | terminal | cli ---------------------------------- */

/** Every file under dir, relative to it (the template tree as shipped). */
function listTree(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listTree(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name))],
  );
}

const SKILL = path.join('skills', 'test-suite');
// The whole terminal/cli file set: the neutral skill, its sandbox and shell helper library (both
// copies) and the config.
const NEUTRAL_FILES = ['e2e-suite.config.json'].concat(
  ...['.claude', '.agents'].map((root) =>
    [
      'SKILL.md',
      path.join('references', 'methodology.md'),
      path.join('references', 'audit-workflow.md'),
      path.join('lib', 'sandbox.sh'),
      path.join('lib', 'goldens.sh'),
      path.join('lib', 'cli-goldens.sh'),
      path.join('lib', 'mask.py'),
      path.join('lib', 'box.py'),
    ].map((f) => path.join(root, SKILL, f)),
  ),
);

test('driver browser (default and explicit) writes the whole template tree, byte-identical', () => {
  withTmp((a) =>
    withTmp((b) => {
      const byDefault = suiteScaffold({ session: 'acme', project: 'shopfront', out: a });
      const explicit = suiteScaffold({ session: 'acme', project: 'shopfront', out: b, driver: 'browser' });
      const expected = listTree(SUITE_TEMPLATE_DIR).flatMap((rel) =>
        rel.startsWith(path.join('.claude', 'skills') + path.sep)
          ? [rel, path.join('.agents', rel.slice('.claude'.length + 1))]
          : [rel],
      );
      assert.deepEqual([...byDefault].sort(), [...expected].sort());
      assert.deepEqual(explicit, byDefault);
      for (const rel of byDefault) {
        assert.ok(fs.readFileSync(path.join(a, rel)).equals(fs.readFileSync(path.join(b, rel))), `differs: ${rel}`);
      }
    }),
  );
});

for (const driver of ['terminal', 'cli']) {
  test(`driver ${driver} writes only the neutral skill, sandbox + shell library + config, mirrored, with no web terms or npm scripts`, async () => {
    await withTmpAsync(async (out) => {
      const pkg = '{\n  "name": "x",\n  "version": "1.0.0"\n}\n';
      fs.writeFileSync(path.join(out, 'package.json'), pkg);
      const res = await suiteScaffoldTool.handler({ outDir: out, project: 'shopfront', session: 'acme', driver });
      assert.ok(!res.isError, res.content[0].text);
      const text = res.content[0].text;
      for (const tok of ['@playwright/test', 'session_login', 'test:e2e', 'playwright install']) {
        assert.ok(!text.includes(tok), `${driver} next steps mention ${tok}`);
      }
      assert.equal(fs.readFileSync(path.join(out, 'package.json'), 'utf8'), pkg, 'package.json must be untouched');
      const onDisk = listTree(out).filter((rel) => rel !== 'package.json');
      assert.deepEqual(onDisk.sort(), [...NEUTRAL_FILES].sort());
      for (const rel of onDisk) {
        const body = fs.readFileSync(path.join(out, rel), 'utf8');
        for (const ph of ['__SESSION_NAME__', '__PROJECT_NAME__', '__DRIVER__']) {
          assert.ok(!body.includes(ph), `${ph} left in ${rel}`);
        }
        if (rel.endsWith('.md')) {
          const hit = body.match(WEB_TERMS);
          assert.equal(hit, null, `${rel} carries the browser term ${hit?.[0]}`);
        }
      }
      for (const rel of onDisk.filter((r) => r.startsWith('.claude' + path.sep))) {
        const mirror = path.join('.agents', rel.slice('.claude'.length + 1));
        assert.equal(fs.readFileSync(path.join(out, mirror), 'utf8'), fs.readFileSync(path.join(out, rel), 'utf8'));
      }
      assert.ok(fs.readFileSync(path.join(out, '.claude', SKILL, 'SKILL.md'), 'utf8').includes(`${driver} driver`));
      const cfg = JSON.parse(fs.readFileSync(path.join(out, 'e2e-suite.config.json'), 'utf8'));
      assert.equal(cfg.driver, driver);
      assert.equal(cfg.project, 'shopfront');
    });
  });
}

test('an unknown driver is rejected before anything is written', async () => {
  for (const driver of ['firefox', '__proto__', 'constructor', '../terminal', '', 'Browser', 0, null]) {
    await withTmpAsync(async (out) => {
      assert.throws(() => suiteScaffold({ out, driver }), /invalid driver \(allowed: browser, terminal, cli\)/);
      const res = await suiteScaffoldTool.handler({ outDir: out, driver });
      assert.ok(res.isError && /invalid driver/.test(res.content[0].text), `handler accepted ${String(driver)}`);
      assert.equal(fs.readdirSync(out).length, 0, `rejected driver ${String(driver)} wrote files`);
    });
  }
  assert.deepEqual(suiteScaffoldTool.definition.inputSchema.properties.driver.enum, ['browser', 'terminal', 'cli']);
});

test('terminal/cli need the suite template', () => {
  withTmp((out) => {
    assert.throws(() => scaffold({ out, driver: 'cli' }), /only for the suite template/);
    assert.equal(fs.readdirSync(out).length, 0);
  });
});

async function withTmpAsync(fn) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-suite-'));
  try {
    await fn(out);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}
