'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHash, createPublicKey, sign} = require('node:crypto');
const {signedRelease} = require('../desktop/updates.cjs');

const [zipPath, ...from] = process.argv.slice(2);
const match = zipPath && /^SubtitleReviewStudio-v(1\.\d{1,5}\.\d{1,5})-update\.zip$/.exec(path.basename(zipPath));
const privateKey = process.env.STUDIO_UPDATE_PRIVATE_KEY ||
  (process.env.STUDIO_UPDATE_KEY_FILE && fs.readFileSync(process.env.STUDIO_UPDATE_KEY_FILE));
if (!match || !from.length || !privateKey) {
  throw Error('Usage: set STUDIO_UPDATE_KEY_FILE, then run node scripts/sign_update.cjs <update.zip> <compatible-installed-version> [...]');
}
const publicKey = fs.readFileSync(path.join(__dirname, '../desktop/update-public.pem'));
if (createPublicKey(publicKey).export({format:'pem', type:'spki'}) !== createPublicKey(privateKey).export({format:'pem', type:'spki'})) {
  throw Error('This signing key does not match the public key included in the workbench');
}
const bytes = fs.readFileSync(zipPath);
const payload = Buffer.from(JSON.stringify({
  schema:1, version:match[1], from, bytes:bytes.length,
  sha256:createHash('sha256').update(bytes).digest('hex')
}));
const envelope = JSON.stringify({payload:payload.toString('base64'), signature:sign(null, payload, privateKey).toString('base64')});
signedRelease(envelope, publicKey);
const output = path.join(path.dirname(zipPath), 'studio-update.json');
fs.writeFileSync(output, envelope+'\n', {flag:'wx'});
console.log(output);
