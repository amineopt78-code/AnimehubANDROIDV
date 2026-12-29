import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Compiles and runs the exact Java used by the Media3 player (native/MediaFireResolver.java and
// native/MediaFireExtractor.java) against saved MediaFire page shapes. Both classes are plain Java.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function compilerCommand() {
  if (spawnSync('javac', ['-version']).status === 0) return ['javac'];
  const viaModule = ['java', '-m', 'jdk.compiler/com.sun.tools.javac.Main'];
  return spawnSync(viaModule[0], [...viaModule.slice(1), '-version']).status === 0 ? viaModule : null;
}

const compiler = compilerCommand();

test('Media3 MediaFire: المحلّل الأصلي يستخرج الرابط المباشر من كل أشكال الصفحات', { skip: compiler ? false : 'لا يوجد مترجم Java في هذه البيئة' }, () => {
  const out = mkdtempSync(join(tmpdir(), 'mf-java-'));
  try {
    const [command, ...args] = compiler;
    const build = spawnSync(command, [...args, '-encoding', 'UTF-8', '-d', out,
      join(root, 'native/MediaFireExtractor.java'), join(root, 'native/MediaFireResolver.java'), join(root, 'test/java/MediaFireCases.java')], { encoding: 'utf8' });
    assert.equal(build.status, 0, 'فشل ترجمة Java:\n' + build.stderr + build.stdout);
    const run = spawnSync('java', ['-Dfile.encoding=UTF-8', '-cp', out, 'com.animehub.mobile.MediaFireCases', join(root, 'test/fixtures/mediafire')], { encoding: 'utf8' });
    const lines = run.stdout.split('\n').filter(Boolean);
    const failed = lines.filter(line => line.startsWith('FAIL'));
    assert.deepEqual(failed, [], 'حالات فاشلة:\n' + failed.join('\n') + '\n' + run.stderr);
    assert.equal(run.status, 0, run.stderr);
    const passed = lines.filter(line => line.startsWith('PASS'));
    assert.ok(passed.length >= 30, 'عدد الحالات المنفذة أقل من المتوقع: ' + passed.length);
    for (const required of [
      'extract intermediate-button follows the button',
      'resolve: button -> intermediate page -> 302 -> direct (test-app flow)',
      'extract scrambled-standard', 'extract json-escaped-slashes', 'extract percent-encoded',
      'resolve: 403 is reported as protection, never bypassed'
    ]) assert.ok(passed.includes('PASS ' + required), 'الحالة مفقودة: ' + required);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
