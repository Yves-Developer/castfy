/**
 * Builds the native macOS screen recorder (native/mac-recorder/main.swift)
 * into build/native/castfy-screen-recorder, one binary for Apple Silicon and
 * Intel. after-pack.cjs copies it into the app, where it is signed with the
 * rest. On other systems this does nothing: Castfy records with Chromium there.
 *
 * Needs Xcode's command line tools (swiftc, lipo), as on GitHub's macOS runners.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') {
  console.log('build-mac-recorder: not macOS, skipped.');
  process.exit(0);
}

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = path.join(root, 'native', 'mac-recorder', 'main.swift');
const outDir = path.join(root, 'build', 'native');
const out = path.join(outDir, 'castfy-screen-recorder');
fs.mkdirSync(outDir, { recursive: true });

// ScreenCaptureKit's display capture with app exclusion starts at macOS 12.3.
const parts = ['arm64', 'x86_64'].map((arch) => {
  const part = path.join(outDir, `castfy-screen-recorder-${arch}`);
  execFileSync(
    'xcrun',
    [
      'swiftc', '-O',
      '-target', `${arch}-apple-macos12.3`,
      '-framework', 'ScreenCaptureKit',
      '-framework', 'AVFoundation',
      '-framework', 'CoreMedia',
      '-o', part,
      source,
    ],
    { stdio: 'inherit' }
  );
  return part;
});
execFileSync('lipo', ['-create', '-output', out, ...parts], { stdio: 'inherit' });
for (const part of parts) fs.rmSync(part, { force: true });
fs.chmodSync(out, 0o755);
console.log(`build-mac-recorder: built ${path.relative(root, out)}`);
