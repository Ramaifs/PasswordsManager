import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';

const entry = new URL('../source/web/app.js', import.meta.url);
const bootstrap = new URL('data:text/javascript,' + encodeURIComponent(`
  import { parentPort } from 'node:worker_threads';
  globalThis.self = globalThis;
  self.postMessage = value => parentPort.postMessage(value);
  await import(${JSON.stringify(entry.href)});
  parentPort.on('message', data => self.onmessage({ data }));
`));
const worker = new Worker(bootstrap);
let sequence = 0;

function request(operation, args) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error(operation + ' timed out')), 30000);
    function cleanup() {
      clearTimeout(timer);
      worker.off('message', receive);
      worker.off('error', fail);
    }
    function fail(error) {
      cleanup();
      reject(error);
    }
    function receive(reply) {
      if (reply.id !== id) return;
      cleanup();
      if (reply.error) reject(new Error(reply.error));
      else resolve(reply.result);
    }
    worker.on('message', receive);
    worker.on('error', fail);
    worker.postMessage({ id, operation, args });
  });
}

try {
  const password = 'Synthetic worker compatibility passphrase';
  const { token } = await request('prepare', { password, name: 'Worker test' });
  const { blob, document } = await request('encode', { token });
  const reopened = await request('open', { blob, secret: password });
  assert.notEqual(reopened.token, token);
  assert.deepEqual(reopened.document, document);
  console.log('PASS: Worker prepare, encode and reopen');
} finally {
  await worker.terminate();
}
