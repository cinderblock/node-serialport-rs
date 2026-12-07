// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

'use strict';

// The binding contract, run against a port that echoes everything written to it, like a TX-RX
// jumper. It only uses BindingInterface, so it holds RustBinding to the same behavior as
// MockBinding, and as @serialport/bindings-cpp, whose suite this follows.
//
// The loopback is a pseudo-terminal on Unix (examples/pty.rs in echo mode). On Windows it is a
// connected pair of real ports, SERIALPORT_LOOPBACK_PORT and SERIALPORT_LOOPBACK_PEER, such as a
// com0com pair, with the peer echoing in this process. Without them the hardware tests skip.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { RustBinding, MockBinding } from '..';
import type { BindingInterface, BindingOpenOptions, BindingPortInterface, BindingsError, SetOptions } from '..';

const baudRate = 115200;

const defaultOpenOptions: BindingOpenOptions = {
  path: 'bad path',
  baudRate,
  dataBits: 8,
  hupcl: false,
  lock: true,
  parity: 'none',
  rtscts: false,
  stopBits: 1,
  xany: false,
  xoff: false,
  xon: false,
};

const defaultSetFlags: SetOptions = { brk: false, cts: false, dtr: true, rts: true };

// Features a platform or a virtual loopback can't support. `${platform}-${loopbackType}` sections
// apply on top of the platform's.
const disabledFeatures: Record<string, Record<string, boolean>> = {
  // MockBinding's "Mock port does not exist" doesn't say which port.
  mock: { 'open.error-names-port': false },
  // Windows serial ports are always opened exclusively.
  win32: { 'open.unlock': false },
  // Pseudo-terminals have no modem lines: TIOCMGET and TIOCMBIS fail with ENOTTY.
  'linux-pty': { 'port.set': false, 'port.get': false },
  'darwin-pty': { 'port.set': false, 'port.get': false },
};

interface Loopback {
  path: string;
  type: string;
  close(): Promise<void>;
}

async function ptyLoopback(): Promise<Loopback> {
  const child = spawn(join(__dirname, '../target/debug/examples/pty'), ['echo'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', data => {
    stderr += data;
  });
  const first = await createInterface({ input: child.stdout })[Symbol.asyncIterator]().next();
  if (first.done) throw new Error(`PTY helper failed: ${stderr}`);
  return {
    path: first.value,
    type: 'pty',
    async close() {
      const exited = once(child, 'exit');
      child.stdin.end();
      await exited;
    },
  };
}

async function pairLoopback(path: string, peerPath: string): Promise<Loopback> {
  const peer = await RustBinding.open({ path: peerPath, baudRate });
  // Drop what can't be sent while a write is in flight, as a full UART buffer would.
  let writing = false;
  const echoing = (async () => {
    for (;;) {
      const chunk = await peer.readChunk(4096);
      if (writing || chunk.length === 0) continue;
      writing = true;
      peer.write(chunk).then(
        () => (writing = false),
        () => (writing = false),
      );
    }
  })().catch(error => {
    if (!(error as BindingsError).canceled) throw error;
  });
  return {
    path,
    type: 'pair',
    async close() {
      await peer.close();
      await echoing;
    },
  };
}

function loopback(): Promise<Loopback> | undefined {
  if (process.platform !== 'win32') return ptyLoopback();
  const { SERIALPORT_LOOPBACK_PORT: path, SERIALPORT_LOOPBACK_PEER: peer } = process.env;
  if (path && peer) return pairLoopback(path, peer);
}

const hasLoopback = process.platform !== 'win32' || !!process.env.SERIALPORT_LOOPBACK_PORT;

testBinding('mock', MockBinding, 'mock', async () => {
  MockBinding.createPort('/dev/exists', { echo: true });
  return { path: '/dev/exists', type: 'mock', close: async () => MockBinding.reset() };
});
testBinding(
  process.platform,
  RustBinding,
  process.platform === 'win32' ? 'pair' : 'pty',
  hasLoopback ? loopback : undefined,
);

function testBinding(
  name: string,
  Binding: BindingInterface,
  loopbackType: string,
  makeLoopback?: () => Promise<Loopback> | undefined,
) {
  describe(`bindings/${name}`, { timeout: 60_000 }, () => {
    let port: Loopback | undefined;
    const features = { ...disabledFeatures[name], ...disabledFeatures[`${name}-${loopbackType}`] };
    before(async () => {
      port = await makeLoopback?.();
    });
    after(() => port?.close());

    const hardware = { skip: !makeLoopback && 'No loopback port available', timeout: 10_000 };
    const supported = (name: string) => ({ skip: features[name] === false && `${name} is unsupported here` });
    const feature = (name: string) => ({ ...hardware, skip: hardware.skip || supported(name).skip });
    const options = () => ({ ...defaultOpenOptions, path: port!.path });
    const open = () => Binding.open(options());

    describe('.list', () => {
      it('returns ports with undefined, not empty, missing values', async () => {
        const ports = await Binding.list();
        assert(Array.isArray(ports));
        for (const info of ports) {
          for (const key of ['path', 'manufacturer', 'serialNumber', 'pnpId', 'locationId', 'vendorId', 'productId'])
            assert(key in info, `list() is missing ${key}`);
          for (const [key, value] of Object.entries(info)) assert(value !== '' && value !== null, `${key} is ${value}`);
        }
      });
    });

    describe('.open', () => {
      it('errors when providing a bad port', supported('open.error-names-port'), async () => {
        await assert.rejects(Binding.open({ path: 'COMBAD', baudRate }), (error: Error & { path?: string }) => {
          assert(error.path === 'COMBAD' || error.message.includes('COMBAD'), `${error} doesn't name the port`);
          return true;
        });
      });

      it('throws when not given a path', async () => {
        await assert.rejects(Binding.open({ path: '', baudRate }), TypeError);
      });

      it('throws when not given a baudRate', async () => {
        // @ts-expect-error The binding checks this at runtime too.
        await assert.rejects(Binding.open({ path: 'COMBAD', baudRate: undefined }), /baudRate/);
      });

      it('throws when not given options', async () => {
        // @ts-expect-error The binding checks this at runtime too.
        await assert.rejects(Binding.open(undefined), /options/i);
      });

      it('keeps open state', hardware, async () => {
        const binding = await open();
        assert.equal(binding.isOpen, true);
        await binding.close();
        assert.equal(binding.isOpen, false);
      });

      for (const rate of [25000, 1000000, 250000]) {
        it(`opens at ${rate} baud`, feature(`baudrate.${rate}`), async () => {
          const binding = await Binding.open({ ...options(), baudRate: rate });
          assert.equal(binding.isOpen, true);
          await binding.close();
        });

        it(`sets ${rate} baud`, feature(`baudrate.${rate}_check`), async () => {
          const binding = await Binding.open({ ...options(), baudRate: rate });
          try {
            assert.deepEqual(await binding.getBaudRate(), { baudRate: rate });
          } finally {
            await binding.close();
          }
        });
      }

      it('locks the port by default', hardware, async () => {
        const binding = await open();
        try {
          await assert.rejects(open());
        } finally {
          await binding.close();
        }
      });

      it('can unlock the port', feature('open.unlock'), async () => {
        const first = await Binding.open({ ...options(), lock: false });
        const second = await Binding.open({ ...options(), lock: false }).finally(() => first.close());
        await second.close();
      });
    });

    describe('port', () => {
      // Every test closes its port even when it fails, so one failure can't lock out the rest.
      const withPort = (test: (binding: BindingPortInterface) => Promise<void>) => async () => {
        const binding = await open();
        try {
          await test(binding);
        } finally {
          if (binding.isOpen) await binding.close();
        }
      };
      const closed = async () => {
        const binding = await open();
        await binding.close();
        return binding;
      };

      it(
        '#isOpen is true after open and false after close',
        hardware,
        withPort(async binding => {
          assert.equal(binding.isOpen, true);
          await binding.close();
          assert.equal(binding.isOpen, false);
        }),
      );

      it('#close errors when already closed', hardware, async () => {
        await assert.rejects((await closed()).close());
      });

      it(
        '#update errors when not given an object',
        hardware,
        withPort(async binding => {
          // @ts-expect-error The binding checks this at runtime too.
          await assert.rejects(binding.update(undefined), TypeError);
        }),
      );

      it(
        '#update errors when updating nothing',
        hardware,
        withPort(async binding => {
          // @ts-expect-error The binding checks this at runtime too.
          await assert.rejects(binding.update({}));
        }),
      );

      it('#update errors when closed', hardware, async () => {
        await assert.rejects((await closed()).update({ baudRate: 57600 }));
      });

      it(
        '#update changes baudRate',
        feature('getBaudRate'),
        withPort(async binding => {
          await binding.update({ baudRate: 57600 });
          assert.deepEqual(await binding.getBaudRate(), { baudRate: 57600 });
        }),
      );

      it('#read errors when closed', hardware, async () => {
        await assert.rejects((await closed()).read(Buffer.alloc(5), 0, 5));
      });

      it(
        '#read reads the requested number of bytes',
        hardware,
        withPort(async binding => {
          const data = Buffer.from('12345');
          const buffer = Buffer.alloc(data.length);
          await binding.write(data);
          let received = 0;
          while (received < data.length)
            received += (await binding.read(buffer, received, data.length - received)).bytesRead;
          assert.deepEqual(buffer, data);
        }),
      );

      it(
        '#read returns at most the requested number of bytes, in the given buffer',
        hardware,
        withPort(async binding => {
          const data = Buffer.from('12345');
          const buffer = Buffer.alloc(data.length);
          await binding.write(data);
          const { bytesRead, buffer: returned } = await binding.read(buffer, 0, 1);
          assert.equal(bytesRead, 1);
          assert.strictEqual(returned, buffer);
          assert.deepEqual(buffer, Buffer.from([data[0], 0, 0, 0, 0]));
        }),
      );

      it('#read is canceled when the port closes', hardware, async () => {
        const binding = await open();
        // Earlier tests leave echoed bytes behind, which a read would return at once.
        await binding.flush();
        const reading = binding.read(Buffer.alloc(100), 0, 100);
        await binding.close();
        await assert.rejects(reading, (error: BindingsError) => error.canceled === true);
      });

      it(
        '#write errors when not given a buffer',
        hardware,
        withPort(async binding => {
          // @ts-expect-error The binding checks this at runtime too.
          await assert.rejects(binding.write(null), TypeError);
        }),
      );

      it('#write errors when closed', hardware, async () => {
        await assert.rejects((await closed()).write(Buffer.from('data!')));
      });

      for (const [label, size] of [
        ['small', 24],
        ['large (2k)', 2048],
        ['empty', 0],
      ] as const) {
        it(
          `#write resolves after a ${label} write`,
          hardware,
          withPort(async binding => {
            await binding.write(Buffer.alloc(size, 'a'));
          }),
        );
      }

      it('#drain errors when closed', hardware, async () => {
        await assert.rejects((await closed()).drain());
      });

      it(
        '#drain drains the port',
        hardware,
        withPort(binding => binding.drain()),
      );

      it(
        '#drain waits for in-progress writes to finish',
        hardware,
        withPort(async binding => {
          let finished = false;
          const writing = binding.write(Buffer.alloc(2048)).then(() => {
            finished = true;
          });
          await binding.drain();
          assert.equal(finished, true);
          await writing;
        }),
      );

      it('#flush errors when closed', hardware, async () => {
        await assert.rejects((await closed()).flush());
      });

      it(
        '#flush flushes the port',
        hardware,
        withPort(binding => binding.flush()),
      );

      it('#set errors when closed', hardware, async () => {
        await assert.rejects((await closed()).set(defaultSetFlags));
      });

      it(
        '#set throws when not given options',
        hardware,
        withPort(async binding => {
          // @ts-expect-error The binding checks this at runtime too.
          await assert.rejects(binding.set(null), TypeError);
        }),
      );

      it(
        '#set sets flags on the port',
        feature('port.set'),
        withPort(binding => binding.set(defaultSetFlags)),
      );

      it('#get errors when closed', hardware, async () => {
        await assert.rejects((await closed()).get());
      });

      it(
        '#get gets modem line status',
        feature('port.get'),
        withPort(async binding => {
          const status = await binding.get();
          for (const line of ['cts', 'dsr', 'dcd'] as const) assert.equal(typeof status[line], 'boolean', line);
        }),
      );
    });
  });
}
