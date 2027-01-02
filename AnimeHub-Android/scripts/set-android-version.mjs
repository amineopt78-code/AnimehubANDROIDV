import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const gradlePath = join(root, 'android', 'app', 'build.gradle');
let gradle = readFileSync(gradlePath, 'utf8');
const versionCode = Number(process.env.ANDROID_VERSION_CODE || '2');
if (!Number.isInteger(versionCode) || versionCode < 2) {
  throw new Error('ANDROID_VERSION_CODE must be an integer >= 2');
}
if (!/versionCode\s+\d+/.test(gradle) || !/versionName\s+['"][^'"]+['"]/.test(gradle)) {
  throw new Error('Could not find Android versionCode/versionName in generated build.gradle');
}
gradle = gradle.replace(/versionCode\s+\d+/, \`versionCode \${versionCode}\`);
gradle = gradle.replace(/versionName\s+['"][^'"]+['"]/, \`versionName '\${version}'\`);
writeFileSync(gradlePath, gradle);
console.log(\`Configured Android versionName=\${version}, versionCode=\${versionCode}\`);
