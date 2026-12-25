import { spawn } from 'node:child_process';
import { once } from 'node:events';

// Chrome's debugging pipe is private to this child. No debugging port is opened.
async function runWithChromePageOnce(chrome, profile, url, callback) {
  const child = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-background-networking',
    '--no-first-run', '--disable-sync', '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-pipe', '--window-size=1440,1050', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore','ignore','ignore','pipe','pipe'] });
  let id = 0, buffer = '';
  const pending = new Map();
  const closed = once(child, 'exit');
  closed.then(([code, signal]) => {
    for (const [key, cb] of pending.entries()) {
      pending.delete(key);
      cb({ error: { message: `Chrome 进程提前退出 (${code ?? signal})` } });
    }
  });
  child.stdio[4].setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) >= 0) {
      const packet = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const cb = pending.get(packet.id);
      if (cb) { pending.delete(packet.id); cb(packet); }
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => { pending.delete(key); reject(Error('Chrome 超时 ' + method)); }, 18000);
    pending.set(key, packet => {
      clearTimeout(timer);
      if (packet.error) reject(Error(packet.error.message));
      else resolve(packet.result);
    });
    try {
      child.stdio[3].write(JSON.stringify({ id: key, method, params, sessionId }) + '\0');
    } catch (err) {
      clearTimeout(timer);
      pending.delete(key);
      reject(err);
    }
  });
  let started = false;
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    started = true;
    await send('Page.navigate', { url }, sessionId);
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    await callback(evaluate);
  } catch (err) {
    err._chromeStartupFailure = !started;
    throw err;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try { await send('Browser.close'); } catch { child.kill('SIGKILL'); }
    }
    await closed;
  }
}

export async function withChromePage(chrome, profile, url, callback) {
  try {
    return await runWithChromePageOnce(chrome, profile, url, callback);
  } catch (err) {
    if (err?._chromeStartupFailure) {
      return await runWithChromePageOnce(chrome, profile + '-retry', url, callback);
    }
    throw err;
  }
}
