// iOS closes an app that opens the camera, microphone or photo library without a
// written reason in Info.plist. Capacitor runs this after every `cap sync`.
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const plist = process.argv[2] || path.join(root, 'ios', 'App', 'App', 'Info.plist');
const reasons = {
  NSPhotoLibraryUsageDescription: 'SEEN uses the photos you choose for your profile, chats and reviews.',
  NSCameraUsageDescription: 'SEEN uses the camera when you take a photo or video to share.',
  NSMicrophoneUsageDescription: 'SEEN uses the microphone when you record a voice message or video.',
  NSLocationWhenInUseUsageDescription: 'SEEN uses your approximate area to match you with people near you when you turn on location.'
};

try {
  await access(plist);
} catch {
  console.log('No iOS project yet; skipping permission messages.');
  process.exit(0);
}
let text = await readFile(plist, 'utf8');
const missing = Object.entries(reasons).filter(([key]) => !text.includes(`<key>${key}</key>`));
if (missing.length) {
  const end = text.lastIndexOf('</dict>');
  if (end < 0) throw new Error('Info.plist is not in the expected format.');
  text = text.slice(0, end) + missing.map(([key, reason]) => `\t<key>${key}</key>\n\t<string>${reason}</string>\n`).join('') + text.slice(end);
  await writeFile(plist, text);
}
console.log(`iOS permission messages ready (${missing.length} added).`);
