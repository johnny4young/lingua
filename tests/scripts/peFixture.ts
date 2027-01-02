const PE_HEADER_OFFSET = 0x40;

const MACHINE_BY_ARCH: Record<'x64' | 'arm64' | 'unknown', number> = {
  x64: 0x8664,
  arm64: 0xaa64,
  unknown: 0x014c,
};

/** Build a minimal valid PE32+ header buffer carrying the requested COFF Machine word. */
export function createPeBinaryFixture(arch: 'x64' | 'arm64' | 'unknown'): Buffer {
  const buffer = Buffer.alloc(PE_HEADER_OFFSET + 6, 0);
  buffer[0] = 0x4d; // 'M'
  buffer[1] = 0x5a; // 'Z'
  buffer.writeUInt32LE(PE_HEADER_OFFSET, 0x3c);
  buffer.write('PE\0\0', PE_HEADER_OFFSET, 'ascii');
  buffer.writeUInt16LE(MACHINE_BY_ARCH[arch], PE_HEADER_OFFSET + 4);
  return buffer;
}
