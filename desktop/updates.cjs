'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash, verify} = require('node:crypto');
const {spawn} = require('node:child_process');

const releases = 'https://github.com/HeGrand/subtitle-review-studio/releases';
const maxZip = 32 * 1024 * 1024;
const versionPattern = /^1\.\d{1,5}\.\d{1,5}$/;

function isNewer(current, next) {
  const installed = current.split('.').map(Number);
  const candidate = next.split('.').map(Number);
  const difference = candidate.findIndex((part, index) => part !== installed[index]);
  return difference !== -1 && candidate[difference] > installed[difference];
}

function signedRelease(data, key) {
  const envelope = JSON.parse(data);
  const payload = Buffer.from(envelope.payload, 'base64');
  if (!verify(null, payload, key, Buffer.from(envelope.signature, 'base64'))) {
    throw Error('更新签名无效，已停止更新。');
  }
  const release = JSON.parse(payload);
  if (release.schema !== 1 || typeof release.version !== 'string' || !versionPattern.test(release.version) ||
      !Array.isArray(release.from) || !release.from.length ||
      !release.from.every(value => typeof value === 'string' && versionPattern.test(value) && isNewer(value, release.version)) ||
      !Number.isSafeInteger(release.bytes) || release.bytes <= 0 || release.bytes > maxZip ||
      typeof release.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(release.sha256)) {
    throw Error('更新清单内容无效，已停止更新。');
  }
  return release;
}

async function responseBytes(fetch, url, limit, auto = false) {
  const response = await fetch(url, {cache:'no-store', credentials:'omit', signal:AbortSignal.timeout(35000)});
  if (auto && response.status === 404) { await response.body?.cancel(); return null; }
  if (!response.ok) throw Error('无法连接发布地址，请检查网络后重试。');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw Error('更新文件尺寸异常，已停止下载。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function createUpdates({root, userData, version, fetch, keyPath = path.join(__dirname, 'update-public.pem')}) {
  const directory = path.join(userData, 'updates');
  const launcher = path.join(root, '字幕工作室.exe');
  const python = path.join(root, '.runtime', 'python', 'pythonw.exe');
  let offered, ready, operation;
  async function available() {
    try {
      const metadata = JSON.parse(await fs.readFile(path.join(root, 'portable.json'), 'utf8'));
      await Promise.all([fs.access(launcher), fs.access(python)]);
      return process.platform === 'win32' && metadata.offline === true && metadata.version === version;
    } catch { return false; }
  }
  function exclusive(callback) {
    if (operation) throw Error('正在检查或下载更新，请稍候。');
    operation = Promise.resolve().then(callback).finally(() => { operation = undefined; });
    return operation;
  }
  return {
    available,
    async lastResult() {
      try {
        const target = path.join(directory, 'last-result.json');
        const result = JSON.parse(await fs.readFile(target, 'utf8'));
        await fs.unlink(target);
        return result.ok ? {message:'已更新到 v' + result.version + '。'} : {error:result.message};
      } catch { return null; }
    },
    check() {
      return exclusive(async () => {
        if (!await available()) return {state:'unavailable'};
        if (ready) return {state:'ready', version:ready.release.version};
        offered = undefined;
        const payload = await responseBytes(fetch, releases + '/latest/download/studio-update.json', 16 * 1024, true);
        if (!payload) return {state:'no-feed'};
        offered = signedRelease(payload, await fs.readFile(keyPath));
        if (!isNewer(version, offered.version)) return {state:'current'};
        if (!offered.from.includes(version)) return {state:'manual', version:offered.version};
        return {state:'available', version:offered.version, bytes:offered.bytes};
      });
    },
    download() {
      return exclusive(async () => {
        if (!offered || !offered.from.includes(version) || !isNewer(version, offered.version)) {
          throw Error('请先检查可用更新。');
        }
        if (ready) return {state:'ready', version:ready.release.version};
        const tag = 'v' + offered.version;
        const url = releases + '/download/' + tag + '/SubtitleReviewStudio-' + tag + '-update.zip';
        const bytes = await responseBytes(fetch, url, offered.bytes);
        if (bytes.length !== offered.bytes || createHash('sha256').update(bytes).digest('hex') !== offered.sha256) {
          throw Error('更新包校验失败，请重新下载。');
        }
        await fs.mkdir(directory, {recursive:true});
        const folder = await fs.mkdtemp(path.join(directory, 'pending-'));
        await fs.writeFile(path.join(folder, 'update.zip'), bytes);
        const helper = path.join(folder, 'apply.py');
        await fs.copyFile(path.join(root, 'app', 'apply_update.py'), helper);
        ready = {folder, helper, release:offered};
        return {state:'ready', version:offered.version};
      });
    },
    get ready() { return Boolean(ready); },
    async install(backendPid) {
      if (!ready || !backendPid) throw Error('请正常重启工作台后，再重试安装。');
      const args = ['-I', '-B', ready.helper, root, ready.folder, version, ready.release.version,
        ready.release.sha256, String(process.pid), String(backendPid)];
      await new Promise((resolve, reject) => {
        const child = spawn(python, args, {cwd:root, detached:true, stdio:'ignore', windowsHide:true});
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      });
    }
  };
}
module.exports = {createUpdates, signedRelease, isNewer};

