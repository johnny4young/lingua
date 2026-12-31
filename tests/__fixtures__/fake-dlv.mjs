#!/usr/bin/env node
/* global Buffer, process */
import { readdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

if (process.argv[2] === 'version') {
  process.stdout.write('Delve Debugger\nVersion: 0.0.0-lingua-fixture\n');
  process.exit(0);
}
if (process.argv[2] !== 'dap') process.exit(2);

const server = net.createServer(socket => {
  let buffer = Buffer.alloc(0);
  let sequence = 1;
  let launchRequest = null;
  let sourcePath = '';
  let currentLine = 4;

  const send = message => {
    const payload = JSON.stringify({ seq: sequence++, ...message });
    socket.write(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
  };
  const respond = (request, body = {}) =>
    send({
      type: 'response',
      request_seq: request.seq,
      command: request.command,
      success: true,
      body,
    });
  const refuse = (request, message) =>
    send({
      type: 'response',
      request_seq: request.seq,
      command: request.command,
      success: false,
      message,
    });
  const stopped = reason =>
    send({ type: 'event', event: 'stopped', body: { reason, threadId: 1 } });

  const dispatch = request => {
    switch (request.command) {
      case 'initialize':
        respond(request, { supportsConfigurationDoneRequest: true });
        break;
      case 'launch':
        launchRequest = request;
        // Go leaves test files out of a build, so Delve cannot launch a folder with nothing else.
        if (!readdirSync(request.arguments.program).some(name => /(?<!_test)\.go$/u.test(name))) {
          refuse(request, 'Failed to launch: no non-test Go files');
          break;
        }
        if (!sourcePath && typeof request.arguments?.program === 'string') {
          sourcePath = path.join(request.arguments.program, 'main.go');
        }
        send({ type: 'event', event: 'initialized', body: {} });
        break;
      case 'setBreakpoints': {
        sourcePath = request.arguments?.source?.path ?? sourcePath;
        const requested = request.arguments?.breakpoints ?? [];
        if (Number.isInteger(requested[0]?.line)) currentLine = requested[0].line;
        if (requested.length > 1 && requested.every(item => item.line > 900)) {
          refuse(request, 'Unable to set breakpoints');
          break;
        }
        const lines = readFileSync(sourcePath, 'utf8').split('\n');
        respond(request, {
          breakpoints: requested.map(item => ({
            verified: Boolean(lines[item.line - 1]?.trim()),
            line: item.line,
          })),
        });
        break;
      }
      case 'setFunctionBreakpoints': {
        const requested = request.arguments?.breakpoints ?? [];
        currentLine = 2;
        respond(request, {
          breakpoints: requested.map(() => ({ verified: true })),
        });
        break;
      }
      case 'configurationDone':
        respond(request);
        if (launchRequest) respond(launchRequest);
        stopped('breakpoint');
        break;
      case 'stackTrace':
        // Leaves the second pause waiting for its call stack.
        if (currentLine > 4 && readFileSync(sourcePath, 'utf8').includes('slowInspect')) break;
        respond(request, {
          stackFrames: [
            { id: 7, name: 'main.main', line: currentLine, source: { path: sourcePath } },
          ],
        });
        break;
      case 'scopes':
        respond(request, {
          scopes: [
            { name: 'Locals', presentationHint: 'locals', variablesReference: 10 },
            { name: 'Arguments', presentationHint: 'arguments', variablesReference: 11 },
          ],
        });
        break;
      case 'variables':
        respond(request, {
          variables:
            request.arguments?.variablesReference === 10
              ? [{ name: 'value', value: '2' }]
              : [],
        });
        break;
      case 'evaluate':
        if (request.arguments?.expression === 'slowWatch') break;
        respond(request, { result: '4', variablesReference: 0 });
        break;
      case 'next':
      case 'stepIn':
      case 'stepOut':
        currentLine += 1;
        respond(request);
        if (readFileSync(sourcePath, 'utf8').includes('slowInspect')) {
          send({ type: 'event', event: 'output', body: { category: 'stdout', output: 'step 1\n' } });
        }
        stopped('step');
        break;
      case 'continue':
        respond(request, { allThreadsContinued: true });
        if (readFileSync(sourcePath, 'utf8').includes('select {}')) {
          send({ type: 'event', event: 'output', body: { category: 'stdout', output: 'tick 1\n' } });
          break;
        }
        if (readFileSync(sourcePath, 'utf8').includes('os.Stdin')) {
          process.stdin.on('end', () => send({ type: 'event', event: 'terminated', body: {} }));
          process.stdin.resume();
          break;
        }
        // The program inherits these streams from Delve, which sends no output event for them.
        process.stdout.write('result 2\n');
        process.stderr.write('warning 3\n');
        send({ type: 'event', event: 'terminated', body: {} });
        break;
      case 'terminate':
        respond(request);
        socket.end();
        server.close(() => process.exit(0));
        break;
      default:
        send({
          type: 'response',
          request_seq: request.seq,
          command: request.command,
          success: false,
          message: `Unsupported fixture command: ${request.command}`,
        });
    }
  };

  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = buffer.subarray(0, headerEnd).toString('ascii');
      const match = /Content-Length:\s*(\d+)/iu.exec(header);
      if (!match) process.exit(3);
      const length = Number(match[1]);
      const start = headerEnd + 4;
      if (buffer.length < start + length) return;
      const request = JSON.parse(buffer.subarray(start, start + length).toString('utf8'));
      buffer = buffer.subarray(start + length);
      dispatch(request);
    }
  });
});

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (!address || typeof address === 'string') process.exit(4);
  process.stdout.write(`DAP server listening at: 127.0.0.1:${address.port}\n`);
});
