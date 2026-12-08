import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { FakeTracker, MODELS } from './helpers/fake-tracker.ts';

/**
 * CREW-4436: the crew runs git synchronously between requests, which under load
 * can block its event loop past Node's 5s server keep-alive. The client then
 * sends on a socket the server has already closed and gets `fetch failed`, so
 * the fake must never close an idle connection by itself. A raw socket, because
 * `fetch` would hide whether the first connection survived.
 */
test('the fake tracker keeps an idle connection open past the default keep-alive (CREW-4436)', async (t) => {
  const fake = await new FakeTracker().table(MODELS.issues, []).start();
  const socket = connect(fake.port, '127.0.0.1');
  t.after(async () => { socket.destroy(); await fake.stop(); });
  let closed = false;
  let received = '';
  socket.on('end', () => { closed = true; });
  socket.on('data', (d) => { received += d; });
  const get = () => socket.write(`GET /api/data-models/${MODELS.issues}/records HTTP/1.1\r\nHost: x\r\n\r\n`);

  get();
  await sleep(7_000);
  assert.equal(closed, false, 'the server closed the idle connection');
  get();
  await sleep(200);
  assert.equal(received.match(/HTTP\/1\.1 200/g)?.length, 2);
});
