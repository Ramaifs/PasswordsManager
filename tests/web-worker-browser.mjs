import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { createHash, X509Certificate } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const output = new URL(process.env.PM_TEST_OUTPUT || '../output/', import.meta.url);
const launcherUrl = process.env.PM_LOCAL_TEST_URL;
// Ensure a crashed browser cannot leave the test process waiting indefinitely.
const watchdog = setTimeout(() => { console.error('Browser check timed out'); process.exit(2); }, 90000);
watchdog.unref();
const local = process.argv.includes('--local');
const html = await readFile(new URL(local ? 'web/weblocal/WebMainLocal.html' : 'web/website/WebMain.html', output));
const externalPort = process.env.PM_TEST_CDP_PORT;
const profile = externalPort ? null : await mkdtemp(fileURLToPath(new URL('../AISource/build/browser-check-', import.meta.url)));
const passphrase = 'local-browser-test';
const pairing = process.env.PM_TEST_CERT_PAIR ? JSON.parse(await readFile(process.env.PM_TEST_CERT_PAIR, 'utf8')) : execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
  $rsa = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    'CN=127.0.0.1', $rsa, [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $now = [DateTimeOffset]::UtcNow
  $cert = $request.CreateSelfSigned($now.AddMinutes(-1), $now.AddHours(1))
  [Convert]::ToBase64String($cert.Export('Cert'))
  [Convert]::ToBase64String($cert.Export('Pfx', '${passphrase}'))
`], { encoding: 'utf8' }).trim().split(/\r?\n/);
const cert = new X509Certificate(Buffer.from(pairing[0], 'base64'));
const fingerprint = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
const server = createServer({ pfx: Buffer.from(pairing[1], 'base64'), passphrase }, (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(html);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = launcherUrl || `https://127.0.0.1:${server.address().port}/`;
const edge = externalPort ? null : spawn(process.argv[2], [
  '--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run',
  '--remote-debugging-port=0', `--ignore-certificate-errors-spki-list=${fingerprint}`, `--user-data-dir=${profile}`, url,
], { stdio: 'ignore' });
let socket;
async function awaitValue(read, description) {
  for (let n = 0; n < 350; n++) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error('Timed out: ' + description);
}

try {
  const port = externalPort || await awaitValue(async () => {
    try { return (await readFile(profile + '/DevToolsActivePort', 'utf8')).split('\n')[0]; }
    catch (error) { if (!['ENOENT', 'EBUSY'].includes(error.code)) throw error; }
  }, 'Edge debugging port');
  if (externalPort) await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {method:'PUT'});
  const target = await awaitValue(async () => {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return pages.find(page => page.type === 'page' && page.url === url);
  }, 'test page');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const errors = [];
  socket.addEventListener('message', ({data}) => {
    const event = JSON.parse(data);
    if (event.method === 'Runtime.exceptionThrown') errors.push(event.params.exceptionDetails);
  });
  function call(method, params) {
    const current = ++id;
    return new Promise((resolve, reject) => {
      function receive({data}) {
        const reply = JSON.parse(data);
        if (reply.id !== current) return;
        socket.removeEventListener('message', receive);
        if (reply.error) reject(new Error(reply.error.message));
        else resolve(reply.result);
      }
      socket.addEventListener('message', receive);
      socket.send(JSON.stringify({ id: current, method, params }));
    });
  }
  async function evaluate(expression) {
    const response = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description);
    return response.result.value;
  }
  await call('Runtime.enable');
  const waitFor = selector => awaitValue(async () => {
    if (errors.length) throw new Error(errors[0].exception?.description || errors[0].text);
    const result = await evaluate(`({ found: !!document.querySelector(${JSON.stringify(selector)}), error: document.querySelector('#form-error[role="alert"]')?.textContent })`);
    if (result.error) throw new Error(result.error);
    return result.found;
  }, selector);
  await waitFor('[data-action="new"]');
  await awaitValue(() => evaluate(`(() => {
    const logo = document.querySelector('.brand img');
    return logo?.complete && logo.naturalWidth > 0;
  })()`), 'embedded brand logo');
  if (launcherUrl) {
    assert.equal(await evaluate('globalThis.pmLocalMode'), true);
    await evaluate(`(() => {
      const fetchNative = fetch;
      window.fetch = async (...args) => {
        const result = await fetchNative(...args);
        if (args[0] === '/file/pick' && result.status === 200) {
          const bytes = await result.clone().arrayBuffer();
          window.picked = { name: result.headers.get('X-PM-Name'), size: bytes.byteLength };
        }
        return result;
      };
      document.querySelector('[data-action="import"]').click();
    })()`);
    console.log('READY: native vault picker');
    await waitFor('#unlock-form');
    assert.equal(await evaluate('window.picked.name'), 'Stage4.pmvault');
    await evaluate(`document.querySelector('#unlock-secret').value = 'Stage5TestOnly2026';
      document.querySelector('#unlock-form').requestSubmit();`);
    await waitFor('.workspace');
    assert.match(await evaluate('document.querySelector("#records").textContent'), /Stage 5 desktop fixture/);
    if (!process.env.PM_LOCAL_TEST_REOPEN) {
      await evaluate(`document.querySelector('[data-action="new-entry"]').click();`);
      await waitFor('#entry-title');
      await evaluate(`document.querySelector('#entry-title').value = 'Stage 4 disk round trip';
        document.querySelector('#entry-form').requestSubmit();`);
      await waitFor('[data-action="edit-entry"]');
    }
    assert.match(await evaluate('document.querySelector("#records").textContent'), /Stage 4 disk round trip/);
    console.log('PASS: native picker, unlock and ' + (process.env.PM_LOCAL_TEST_REOPEN ? 'read the saved file after launcher restart' : 'save to selected file'));
  } else {
    assert.equal(await evaluate('location.protocol'), 'https:');
    const password = 'Synthetic Edge Worker test passphrase';
    await evaluate(`(async () => { document.querySelector('[data-action="new"]').click(); await new Promise(resolve => setTimeout(resolve));
      document.querySelector('#vault-name').value = 'Stage two fixture';
      document.querySelector('#create-location').requestSubmit(); })()`);
    await waitFor('#create-password');
    await evaluate(`for (const id of ['#master-password', '#master-repeat']) {
      document.querySelector(id).value = ${JSON.stringify(password)};
    }
    document.querySelector('#create-password').requestSubmit();`);
    await waitFor('#recovery-confirm');
    await evaluate(`document.querySelector('#recovery-confirm').click();
      document.querySelector('#finish-create').click();`);
    await waitFor('.workspace');
    await evaluate(`document.querySelector('[data-action="new-entry"]').click();`);
    await waitFor('#entry-title');
    await evaluate(`document.querySelector('#entry-title').value = 'Worker round trip';
      document.querySelector('#entry-password').value = 'synthetic-record-password';
      document.querySelector('#entry-form').requestSubmit();`);
    await waitFor('[data-action="edit-entry"]');
    if (!local) {
      await call('Page.reload');
      await waitFor('[data-action="open-recent"]');
      await evaluate(`document.querySelector('[data-action="open-recent"]').click();`);
      await waitFor('#unlock-form');
      await evaluate(`document.querySelector('#unlock-secret').value = ${JSON.stringify(password)};
        document.querySelector('#unlock-form').requestSubmit();`);
      await waitFor('.workspace');
      assert.equal(await evaluate('document.querySelector(".vault-switch strong").textContent'), 'Stage two fixture');
      assert.match(await evaluate('document.querySelector("#records").textContent'), /Worker round trip/);
      async function search(query) {
        return evaluate(`(() => {
          const field = document.querySelector('#search');
          field.value = ${JSON.stringify(query)};
          field.dispatchEvent(new Event('input', { bubbles: true }));
          return document.querySelectorAll('#records [data-action="select-entry"]').length;
        })()`);
      }
      assert.equal(await search('missing record'), 0);
      assert.equal(await search('round trip'), 1);
      await evaluate(`document.querySelector('#records [data-action="select-entry"]').click();`);
      await waitFor('[data-action="edit-entry"]');
      assert.equal(await evaluate('document.querySelector("#entry-title").value'), 'Worker round trip');
      assert.equal(await evaluate('document.querySelector("#entry-password").value'), 'synthetic-record-password');
    }
    if (local) {
      assert.equal(await evaluate('globalThis.pmLocalMode'), true);
      assert.notEqual(await evaluate(`getComputedStyle(document.querySelector('[data-action^="drive-"]')).display`), 'none');
      await evaluate(`document.querySelector('[data-action^="drive-"]').click();`);
      await waitFor('#google-connect:not([disabled])');
    }
    console.log(local ? 'PASS: offline HTML renders the logo, creates a vault and saves an entry' :
      'PASS: HTTPS in Edge, logo, create vault, save entry, reload, unlock, search and open entry');
  }
} finally {
  clearTimeout(watchdog);
  socket?.close();
  server.close();
  if (edge && edge.exitCode === null) {
    const closed = new Promise(resolve => edge.once('close', resolve));
    edge.kill();
    await closed;
  }
  if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
}

