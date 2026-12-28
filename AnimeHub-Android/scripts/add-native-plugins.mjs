// Run after `npx cap add android`: copies native/HeaderProxyPlugin.java into the generated project,
// registers it in MainActivity and allows loopback cleartext. Idempotent.
import { readFileSync, writeFileSync, copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REGISTER = 'registerPlugin(HeaderProxyPlugin.class);';

export function patchMainActivity(source) {
  if (source.includes(REGISTER)) return source;
  if (/onCreate\s*\(/.test(source)) {
    return source.replace(/(void\s+onCreate\s*\([^)]*\)\s*\{)/, `$1\n        ${REGISTER}`)
      .replace(/(registerPlugin\(HeaderProxyPlugin\.class\);)(\s*)(super\.onCreate)/, '$1$2$3');
  }
  return source.replace(/public class MainActivity extends BridgeActivity\s*\{\s*\}/,
    `public class MainActivity extends BridgeActivity {\n    @Override\n    public void onCreate(android.os.Bundle savedInstanceState) {\n        ${REGISTER}\n        super.onCreate(savedInstanceState);\n    }\n}`);
}

export function patchManifest(xml) {
  if (/android:usesCleartextTraffic\s*=/.test(xml)) return xml.replace(/android:usesCleartextTraffic\s*=\s*"[^"]*"/, 'android:usesCleartextTraffic="true"');
  return xml.replace(/<application\b/, '<application android:usesCleartextTraffic="true"');
}

export function install(root) {
  const javaDir = join(root, 'android/app/src/main/java/com/animehub/mobile');
  const mainActivity = join(javaDir, 'MainActivity.java');
  if (!existsSync(mainActivity)) throw new Error('MainActivity.java غير موجود: شغّل npx cap add android أولاً');
  mkdirSync(javaDir, { recursive: true });
  copyFileSync(join(root, 'native/HeaderProxyPlugin.java'), join(javaDir, 'HeaderProxyPlugin.java'));
  const patched = patchMainActivity(readFileSync(mainActivity, 'utf8'));
  if (!patched.includes(REGISTER)) throw new Error('تعذر تسجيل HeaderProxyPlugin في MainActivity');
  writeFileSync(mainActivity, patched);
  const manifest = join(root, 'android/app/src/main/AndroidManifest.xml');
  writeFileSync(manifest, patchManifest(readFileSync(manifest, 'utf8')));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  install(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  console.log('HeaderProxy plugin installed');
}
