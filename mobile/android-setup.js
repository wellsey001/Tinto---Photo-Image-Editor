'use strict';
// Finishes the Android project after `npx cap add android`: adds Tinto's own native code (mobile/native) and
// what it needs in the manifest. Run from mobile/.
const fs = require('fs');
const path = require('path');

const main = path.join(__dirname, 'android', 'app', 'src', 'main');
const must = (cond, what) => { if (!cond) { console.error(`android-setup: couldn't ${what}`); process.exit(1); } };
must(fs.existsSync(main), 'find the Android project (run `npx cap add android` first)');

const javaDir = path.join(main, 'java', 'com', 'tinto', 'photoeditor');
fs.mkdirSync(javaDir, { recursive: true });
for (const f of fs.readdirSync(path.join(__dirname, 'native'))) fs.copyFileSync(path.join(__dirname, 'native', f), path.join(javaDir, f));

const manFile = path.join(main, 'AndroidManifest.xml');
let man = fs.readFileSync(manFile, 'utf8');
// The link with Knock-Off (backups, look, crash reports), and photos shared from other apps.
if (!man.includes('.Suite"')) {
  man = man.replace('</application>', `    <provider android:name="com.tinto.photoeditor.Suite" android:authorities="com.tinto.photoeditor.suite" android:exported="true" android:initOrder="1000" />\n    </application>`);
  man = man.replace(/(\s*)<application/, '$1<queries>\n        <package android:name="com.wellsey.knockoff" />\n    </queries>$1<application');
  const takes = (action) => `
            <intent-filter>
                <action android:name="android.intent.action.${action}" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="image/*" />
            </intent-filter>`;
  must(/<\/intent-filter>/.test(man), 'find the main activity in the manifest');
  man = man.replace('</intent-filter>', '</intent-filter>' + takes('SEND'));
}
fs.writeFileSync(manFile, man);
console.log('Android project set up');
